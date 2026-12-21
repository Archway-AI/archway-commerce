import { createHash, createHmac } from "node:crypto";
import { fromMinor, sumMinor, toMinor } from "../money/money.ts";

type Tx = {
  transId: string; invoiceNumber?: string; transactionType: string; transactionStatus: string;
  networkTransId: string; submitTimeUTC: string; authAmount: string; settleAmount: string;
  batchId?: string; refunded: bigint; stored: boolean;
};
const ok = { messages: { resultCode: "Ok" } };
const noRecords = { messages: { resultCode: "Ok", message: [{ code: "I00004", text: "No records found" }] } };
const error = { messages: { resultCode: "Error" } };
const ordered = (obj: object, keys: string) => Object.keys(obj).join(" ") === keys;
const ref = (s: unknown) => typeof s === "string" && /^[!-~]{1,20}$/.test(s);
const pending = (type: string) => type === "authOnlyTransaction" ? "authorizedPendingCapture" : "capturedPendingSettlement";
const held = "FDSPendingReview";

export class FakeAuthorizeNet {
  #login: string;
  #key: string;
  #signature: string;
  #next = 100;
  #profiles = new Map<string, Set<string>>();
  #used = new Set<string>();
  #batches = new Map<string, { settlementTimeUTC: string; settlementState: string }>();
  #txs = new Map<string, Tx>();
  calls: string[] = [];
  timeoutNext = false;
  holdNext = false;
  declineNext = false;
  omitInvoice = false;
  now = () => new Date();

  constructor({ apiLoginId = "test-login", transactionKey = "test-key", signatureKey = "ab".repeat(64) } = {}) {
    this.#login = apiLoginId;
    this.#key = transactionKey;
    this.#signature = signatureKey;
  }

  signWebhook(body: string | Buffer) {
    if (!/^[a-fA-F0-9]{128}$/.test(this.#signature)) throw new Error("Invalid signature key");
    return "sha512=" + createHmac("sha512", Buffer.from(this.#signature, "hex")).update(body).digest("hex").toUpperCase();
  }

  review(id: string, approved: boolean) {
    const tx = this.#txs.get(id);
    if (!tx || tx.transactionStatus !== held) throw new Error("No pending review");
    tx.transactionStatus = approved ? pending(tx.transactionType) : "declined";
  }

  settle(settlementState: "settledSuccessfully" | "settlementError" | "pendingSettlement" = "settledSuccessfully") {
    const batchId = String(this.#next++);
    this.#batches.set(batchId, { settlementTimeUTC: this.now().toISOString(), settlementState });
    if (settlementState !== "settledSuccessfully") return batchId;
    for (const tx of this.#txs.values()) {
      if (tx.transactionStatus === "capturedPendingSettlement") tx.transactionStatus = "settledSuccessfully";
      else if (tx.transactionStatus === "refundPendingSettlement") tx.transactionStatus = "refundSettledSuccessfully";
      else continue;
      tx.batchId = batchId;
    }
    return batchId;
  }

  fetch: typeof fetch = async (url, init) => {
    const reply = (value: unknown) => new Response("\uFEFF" + JSON.stringify(value));
    if (url !== "https://apitest.authorize.net/xml/v1/request.api" || init?.method !== "POST" ||
        new Headers(init.headers).get("content-type") !== "application/json") return reply(error);
    let result: unknown;
    try {
      const body = JSON.parse(String(init.body));
      const [name] = Object.keys(body);
      if (!ordered(body, name)) return reply(error);
      this.calls.push(name);
      result = this.#dispatch(name, body[name]);
    } catch { return reply(error); }
    if (this.timeoutNext && this.calls.at(-1)?.startsWith("create")) {
      this.timeoutNext = false;
      throw new DOMException("Lost response", "TimeoutError");
    }
    return reply(result);
  };

  #consume(payment: { opaqueData: { dataDescriptor: string; dataValue: string } }) {
    const data = payment.opaqueData;
    const digest = createHash("sha256").update(data.dataValue).digest("hex");
    if (!ordered(payment, "opaqueData") || !ordered(data, "dataDescriptor dataValue") ||
        !data.dataDescriptor || !data.dataValue || this.#used.has(digest)) throw new Error("Invalid token");
    this.#used.add(digest);
  }

  // Accept arbitrary wire input to exercise schema-order failures independently of client types.
  #dispatch(name: string, p: Record<string, any>) {
    const auth = p.merchantAuthentication;
    if (!ordered(auth, "name transactionKey") || auth.name !== this.#login || auth.transactionKey !== this.#key ||
        (name.startsWith("create") && !ref(p.refId))) return error;
    const valid = (keys: string) => ordered(p, "merchantAuthentication " + keys);
    const all = [...this.#txs.values()];
    if (name === "getSettledBatchListRequest" && valid("includeStatistics firstSettlementDate lastSettlementDate") && p.includeStatistics === true) {
      const span = Date.parse(p.lastSettlementDate) - Date.parse(p.firstSettlementDate);
      if (!Number.isFinite(span) || span < 0 || span > 31 * 86400000) return error;
      const batchList = [...this.#batches].filter(([, { settlementTimeUTC }]) =>
        settlementTimeUTC >= p.firstSettlementDate && settlementTimeUTC <= p.lastSettlementDate)
        .map(([batchId, batch]) => {
          if (batch.settlementState !== "settledSuccessfully") return { batchId, ...batch };
          const total = (status: string) => fromMinor(sumMinor(all.filter(t => t.batchId === batchId &&
            t.transactionStatus === status).map(t => toMinor(t.settleAmount, "USD"))), "USD");
          return { batchId, ...batch,
            statistics: [{ chargeAmount: total("settledSuccessfully"), refundAmount: total("refundSettledSuccessfully") }] };
        });
      return batchList.length ? { ...ok, batchList } : noRecords;
    }
    if ((name === "getUnsettledTransactionListRequest" && valid("sorting paging")) ||
        (name === "getTransactionListRequest" && valid("batchId sorting paging") && this.#batches.has(p.batchId))) {
      const selected = all.filter(t => t.batchId === p.batchId);
      const { offset, limit } = p.paging;
      const transactions = selected.slice((offset - 1) * limit, offset * limit).map(t => ({
        transId: t.transId, invoiceNumber: this.omitInvoice ? undefined : t.invoiceNumber,
        submitTimeUTC: t.submitTimeUTC, transactionStatus: t.transactionStatus, settleAmount: t.settleAmount,
      }));
      return transactions.length ? { ...ok, transactions, totalNumInResultSet: selected.length } : noRecords;
    }
    if (name === "getTransactionDetailsRequest" && valid("transId")) {
      const tx = this.#txs.get(p.transId);
      if (!tx) return error;
      const { refunded, stored, invoiceNumber, ...transaction } = tx;
      return { ...ok, transaction: { ...transaction, payment: { creditCard: { cardNumber: "XXXX4242" } }, order: { invoiceNumber } } };
    }
    if (name === "createCustomerProfileRequest" || name === "createCustomerProfileFromTransactionRequest") {
      if (name === "createCustomerProfileRequest") {
        if (!valid("refId profile") || !ordered(p.profile, "merchantCustomerId paymentProfiles") || !p.profile.merchantCustomerId) return error;
        this.#consume(p.profile.paymentProfiles[0].payment);
      } else {
        const tx = this.#txs.get(p.transId);
        if (!valid("refId transId") || !tx?.stored ||
            !["settledSuccessfully", "capturedPendingSettlement", "authorizedPendingCapture"].includes(tx.transactionStatus)) return error;
      }
      const customerProfileId = String(this.#next++);
      const paymentId = String(this.#next++);
      this.#profiles.set(customerProfileId, new Set([paymentId]));
      return { ...ok, customerProfileId, customerPaymentProfileIdList: [paymentId] };
    }
    if (name === "createCustomerPaymentProfileRequest" && valid("refId customerProfileId paymentProfile")) {
      const methods = this.#profiles.get(p.customerProfileId);
      if (!methods) return error;
      this.#consume(p.paymentProfile.payment);
      const customerPaymentProfileId = String(this.#next++);
      methods.add(customerPaymentProfileId);
      return { ...ok, customerPaymentProfileId };
    }
    if (name !== "createTransactionRequest" || !valid("refId transactionRequest")) return error;
    const t = p.transactionRequest;
    const type = t.transactionType;
    const original = this.#txs.get(t.refTransId);
    const value = type === "voidTransaction" ? 0n : toMinor(t.amount, "USD");
    if (type !== "voidTransaction" && value <= 0n) return error;
    let tx: Tx;
    if (type === "authOnlyTransaction" || type === "authCaptureTransaction") {
      const invoice = t.order.invoiceNumber;
      const setting = t.transactionSettings.setting[0];
      const fields = "transactionType amount " + (t.profile ? "profile" : "payment") + " order transactionSettings" +
        (t.processingOptions ? " processingOptions" : "") + (t.profile ? " subsequentAuthInformation" : "");
      if (!ordered(t, fields) || !ref(invoice) || setting.settingName !== "duplicateWindow" || setting.settingValue !== "120" ||
          all.some(old => old.invoiceNumber === invoice && this.now().getTime() - Date.parse(old.submitTimeUTC) < 120000)) return error;
      if (t.profile) {
        const info = t.subsequentAuthInformation;
        const cit = all.find(old => old.networkTransId === info.originalNetworkTransId);
        if (!this.#profiles.get(t.profile.customerProfileId)?.has(t.profile.paymentProfile.paymentProfileId) ||
            !ordered(t.profile, "customerProfileId paymentProfile") || !ordered(info, "originalNetworkTransId originalAuthAmount reason") ||
            !ordered(t.processingOptions, "isSubsequentAuth") || t.processingOptions.isSubsequentAuth !== true ||
            !["recurring", "installment", "resubmission", "delayedCharge", "reauthorization", "noShow"].includes(info.reason) ||
            !cit?.stored || cit.authAmount !== info.originalAuthAmount ||
            !["settledSuccessfully", "capturedPendingSettlement", "authorizedPendingCapture"].includes(cit.transactionStatus)) return error;
      } else {
        if (t.processingOptions && (!ordered(t.processingOptions, "isFirstSubsequentAuth") ||
            t.processingOptions.isFirstSubsequentAuth !== true)) return error;
        this.#consume(t.payment);
      }
      if (this.declineNext) {
        this.declineNext = false;
        return { ...error, transactionResponse: { responseCode: "2" } };
      }
      tx = this.#create(type, t.amount, this.holdNext ? held : pending(type), invoice, !!t.processingOptions && !t.profile);
      this.holdNext = false;
    } else if (!original) return error;
    else if (type === "priorAuthCaptureTransaction" && ordered(t, "transactionType amount refTransId") &&
        original.transactionStatus === "authorizedPendingCapture" && value <= toMinor(original.authAmount, "USD")) {
      tx = original;
      tx.settleAmount = t.amount;
      tx.transactionStatus = "capturedPendingSettlement";
    } else if (type === "voidTransaction" && ordered(t, "transactionType refTransId") &&
        [held, "authorizedPendingCapture", "capturedPendingSettlement"].includes(original.transactionStatus)) {
      tx = original;
      tx.transactionStatus = "voided";
    } else if (type === "refundTransaction" && ordered(t, "transactionType amount payment refTransId") &&
        original.transactionStatus === "settledSuccessfully" && t.payment.creditCard.cardNumber === "4242" &&
        t.payment.creditCard.expirationDate === "XXXX") {
      const refunded = sumMinor([original.refunded, value]);
      if (refunded > toMinor(original.settleAmount, "USD")) return error;
      original.refunded = refunded;
      tx = this.#create(type, t.amount, "refundPendingSettlement");
    } else return error;
    return { ...ok, transactionResponse: { responseCode: tx.transactionStatus === held ? "4" : "1",
      transId: tx.transId, networkTransId: tx.networkTransId } };
  }

  #create(type: string, amount: string, status: string, invoiceNumber?: string, stored = false) {
    const transId = String(this.#next++);
    const tx = { transId, networkTransId: "network" + transId, submitTimeUTC: this.now().toISOString(),
      transactionType: type, authAmount: amount, settleAmount: amount, invoiceNumber, stored, refunded: 0n, transactionStatus: status };
    this.#txs.set(transId, tx);
    return tx;
  }
}
