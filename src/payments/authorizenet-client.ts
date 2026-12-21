import type { CallOptions } from "../checkout/stripe.ts";
import { CURRENCIES } from "../money/currencies.ts";
import { negateMinor, sumMinor } from "../money/money.ts";
import { isLivePaymentsAllowed } from "./port.ts";
import { configuration, decimal, invalid, malformed, parseAmount, parseWireJson, post } from "./gateway-wire.ts";
import type { Amount, Page, PaymentState, Payout, Result } from "./port.ts";

type Config = {
  apiLoginId: string; transactionKey: string; environment: "sandbox" | "production";
  currency: string; fetch?: typeof fetch; env?: NodeJS.ProcessEnv; pageSize?: number;
};
type OpaqueData = { dataDescriptor: string; dataValue: string };
type Charge = { refId: string; invoiceNumber: string; amount: Amount } & (
  | { opaqueData: OpaqueData; store?: "recurring" | "unscheduled" }
  | { customerProfileId: string; customerPaymentProfileId: string;
      subsequentAuthInformation: { originalNetworkTransId: string; originalAuthAmount: Amount; reason: string } }
);
type Reference = { refId: string; refTransId: string };
type Receipt = { transId: string; state: PaymentState; heldForReview: boolean; networkTransId?: string };
type Detail = Receipt & { last4?: string; settledAmount?: Amount; status: string; invoiceNumber?: string; amount: Amount; transactionType: string };
type Summary = { transId: string; status: string; invoiceNumber?: string; amount: Amount; created: string };
type Row = Record<string, unknown>;
const subsequentReasons = new Set(["recurring", "installment", "resubmission", "delayedCharge", "reauthorization", "noShow"]);
const ref = (v: string) => typeof v === "string" && /^[!-~]{1,20}$/.test(v);
const numeric = (v: unknown): v is string => typeof v === "string" && /^[1-9]\d{0,19}$/.test(v);
function id(v: unknown) {
  if (!numeric(v)) throw new Error("Bad provider ID");
  return v;
}
function row(v: unknown): Row {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Bad object");
  return v as Row;
}
function text(v: unknown) {
  if (typeof v !== "string" || !v) throw new Error("Missing field");
  return v;
}
function date(v: unknown) { return new Date(text(v)).toISOString(); }
function payment(data: OpaqueData) {
  return { opaqueData: { dataDescriptor: text(data.dataDescriptor), dataValue: text(data.dataValue) } };
}
function receipt(obj: Row, state: PaymentState, heldForReview: boolean): Receipt {
  const result: Receipt = { transId: id(obj.transId), state, heldForReview };
  if (obj.networkTransId != null) {
    const network = text(obj.networkTransId);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(network)) throw new Error("Bad network reference");
    result.networkTransId = network;
  }
  return result;
}
function statusState(status: string): PaymentState {
  switch (status) {
    case "FDSAuthorizedPendingReview": case "FDSPendingReview": return "processing";
    case "authorizedPendingCapture": return "authorized";
    case "capturedPendingSettlement": case "settledSuccessfully": case "refundSettledSuccessfully": return "paid";
    case "refundPendingSettlement": return "processing";
    case "voided": return "voided";
    case "declined": return "declined";
    case "expired": return "expired";
    default: throw new Error("Unrecognized transaction status");
  }
}

export type AuthorizeNetClient = ReturnType<typeof authorizeNetClient>;
export function authorizeNetClient(config: Config) {
  const { apiLoginId, transactionKey, environment, currency, pageSize = 100, fetch: transport = fetch } = config;
  const live = environment === "production";
  const endpoint = live ? "https://api.authorize.net/xml/v1/request.api" : "https://apitest.authorize.net/xml/v1/request.api";
  const merchantAuthentication = { name: apiLoginId, transactionKey };

  async function request<T>(name: string, params: Row, options: CallOptions, decode: (data: Row) => T, token?: string): Result<T> {
    if ((!live && environment !== "sandbox") || (live && !isLivePaymentsAllowed("authorizenet", config.env ?? process.env)) ||
        !apiLoginId?.trim() || !transactionKey?.trim() || CURRENCIES.get(currency)?.exponent !== 2 ||
        !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000) return configuration();
    const write = name.startsWith("create");
    if (write && (typeof params.refId !== "string" || !ref(params.refId))) return invalid();
    const body = JSON.stringify({ [name]: { merchantAuthentication, ...params } });
    const response = await post(endpoint, body, "application/json", options, transport, write);
    if (!response.ok) return response;
    try {
      const data = row(parseWireJson(response.value));
      const result = row(data.messages).resultCode;
      const code = data.transactionResponse == null ? undefined : row(data.transactionResponse).responseCode;
      if (code === "2") return { ok: false, error: { kind: "decline", code: "other", final: true } };
      if (code === "3" || (result === "Error" && code === undefined)) return invalid();
      if (result !== "Ok" && !(result === "Error" && code === "4")) return malformed(write);
      const value = decode(data);
      const secrets = [transactionKey, token].filter((v): v is string => !!v);
      function check(field: unknown) {
        if (typeof field === "string" && secrets.some(secret => field === secret || (secret.length >= 8 && field.includes(secret)))) {
          throw new Error("Credential in provider response");
        }
        if (field && typeof field === "object") Object.values(field).forEach(check);
      }
      check(value);
      return { ok: true, value };
    } catch { return malformed(write); }
  }

  function amount(a: Amount) {
    if (a.currency !== currency) throw new Error("Account currency mismatch");
    return decimal(a);
  }

  async function transact(refId: string, transactionRequest: Row, state: PaymentState, o: CallOptions, token?: string): Result<Receipt> {
    return request("createTransactionRequest", { refId, transactionRequest }, o, data => {
      const tx = row(data.transactionResponse);
      if (tx.responseCode === "4") return receipt(tx, "processing", true);
      if (tx.responseCode !== "1") throw new Error("Bad response code");
      return receipt(tx, state, false);
    }, token);
  }

  async function charge(transactionType: "authOnlyTransaction" | "authCaptureTransaction", p: Charge, o: CallOptions): Result<Receipt> {
    if (!ref(p.invoiceNumber)) return invalid();
    try {
      const order = { invoiceNumber: p.invoiceNumber };
      const transactionSettings = { setting: [{ settingName: "duplicateWindow", settingValue: "120" }] };
      const base = { transactionType, amount: amount(p.amount) };
      const state = transactionType === "authOnlyTransaction" ? "authorized" : "paid";
      if ("opaqueData" in p) {
        if ("customerProfileId" in p) return invalid();
        if (p.store !== undefined && p.store !== "recurring" && p.store !== "unscheduled") return invalid();
        const processingOptions = p.store ? { isFirstSubsequentAuth: true } : undefined;
        return transact(p.refId, { ...base, payment: payment(p.opaqueData), order, transactionSettings, processingOptions }, state, o, p.opaqueData.dataValue);
      }
      const profile = { customerProfileId: id(p.customerProfileId), paymentProfile: { paymentProfileId: id(p.customerPaymentProfileId) } };
      const info = p.subsequentAuthInformation;
      if (!subsequentReasons.has(info.reason)) return invalid();
      const subsequentAuthInformation = { originalNetworkTransId: text(info.originalNetworkTransId),
        originalAuthAmount: amount(info.originalAuthAmount), reason: info.reason };
      return transact(p.refId, { ...base, profile, order, transactionSettings,
        processingOptions: { isSubsequentAuth: true }, subsequentAuthInformation }, state, o);
    } catch { return invalid(); }
  }

  async function getTransactionDetails(transId: string, o: CallOptions): Result<Detail> {
    if (!numeric(transId)) return invalid();
    return request("getTransactionDetailsRequest", { transId }, o, data => {
      const tx = row(data.transaction);
      if (tx.transId !== transId) throw new Error("Mismatched transaction");
      const status = text(tx.transactionStatus);
      const invoice = tx.order == null ? undefined : row(tx.order).invoiceNumber;
      const card = tx.payment && row(tx.payment).creditCard;
      const masked = card && row(card).cardNumber;
      const last4 = typeof masked === "string" ? /^X+(\d{4})$/.exec(masked)?.[1] : undefined;
      return { ...(last4 && { last4 }), ...receipt(tx, statusState(status), status === "FDSPendingReview" || status === "FDSAuthorizedPendingReview"),
        status, settledAmount: tx.settleAmount == null ? undefined : parseAmount(tx.settleAmount, currency),
        transactionType: text(tx.transactionType), invoiceNumber: invoice == null ? undefined : text(invoice),
        amount: parseAmount(tx.authAmount, currency) };
    });
  }

  async function settledBatches(since: string, until: string, o: CallOptions): Result<Payout[]> {
    const start = Date.parse(since);
    const end = Date.parse(until);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) return invalid();
    if (end - start > 90 * 86400000) return { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unknown" } };
    const batches: Payout[] = [];
    for (let first = start; first <= end; first += 31 * 86400000) {
      const last = Math.min(first + 31 * 86400000 - 1, end);
      const page = await batchWindow(new Date(first).toISOString(), new Date(last).toISOString(), o);
      if (!page.ok) return page;
      batches.push(...page.value);
    }
    return { ok: true, value: batches };
  }

  function batchWindow(firstSettlementDate: string, lastSettlementDate: string, o: CallOptions): Result<Payout[]> {
    return request("getSettledBatchListRequest", { includeStatistics: true, firstSettlementDate, lastSettlementDate }, o, data => {
      const { batchList = [] } = data;
      if (!Array.isArray(batchList)) throw new Error("Bad batch list");
      return batchList.flatMap(raw => {
        const batch = row(raw);
        if (text(batch.settlementState) !== "settledSuccessfully") return [];
        if (!Array.isArray(batch.statistics) || !batch.statistics.length) throw new Error("Bad batch");
        const totals = batch.statistics.flatMap(s => {
          const stat = row(s);
          const charge = parseAmount(stat.chargeAmount, currency);
          const refund = parseAmount(stat.refundAmount, currency);
          if (charge.minor < 0n || refund.minor < 0n) throw new Error("Bad settlement totals");
          return [charge.minor, negateMinor(refund.minor)];
        });
        return { id: id(batch.batchId), created: date(batch.settlementTimeUTC), state: "settled", kind: "batch" as const,
          amount: { currency, minor: sumMinor(totals) } };
      });
    });
  }

  async function transactions(batchId: string | null, offset: number, o: CallOptions): Result<Page<Summary>> {
    if ((batchId !== null && !numeric(batchId)) || !Number.isSafeInteger(offset) || offset < 1) return invalid();
    const name = batchId === null ? "getUnsettledTransactionListRequest" : "getTransactionListRequest";
    return request(name, { batchId: batchId ?? undefined, sorting: { orderBy: "id", orderDescending: false },
      paging: { limit: pageSize, offset } }, o, data => {
      const { transactions = [], totalNumInResultSet = "0" } = data;
      const total = Number(text(totalNumInResultSet));
      if (!Number.isSafeInteger(total) || total < 0 || !Array.isArray(transactions) ||
          transactions.length !== Math.min(pageSize, Math.max(0, total - (offset - 1) * pageSize))) throw new Error("Incomplete list");
      const rows = transactions.map(raw => {
        const tx = row(raw);
        return { transId: id(tx.transId), status: text(tx.transactionStatus), created: date(tx.submitTimeUTC),
          invoiceNumber: tx.invoiceNumber == null ? undefined : text(tx.invoiceNumber), amount: parseAmount(tx.settleAmount, currency) };
      });
      return { rows, next: total > offset * pageSize ? String(offset + 1) : null };
    });
  }

  async function reconcileByInvoiceNumber(p: { invoiceNumber: string; amount: Amount; transactionType: string; since: string }, o: CallOptions): Result<Detail> {
    if (!ref(p.invoiceNumber) || p.amount.currency !== currency || !Number.isFinite(Date.parse(p.since))) return invalid();
    const sources: (string | null)[] = [null];
    const seen = new Set<string>();
    let match: Detail | undefined;
    const unknown = { ok: false, error: { kind: "retryable", code: "unavailable", outcome: "unknown" } } as const;
    let requests = 0;
    for (const batchId of sources) {
      let offset = 1;
      do {
        if (++requests > 1000) return unknown;
        const page = await transactions(batchId, offset, o);
        if (!page.ok) return page;
        for (const summary of page.value.rows) {
          if ((summary.invoiceNumber && summary.invoiceNumber !== p.invoiceNumber) ||
              Date.parse(summary.created) < Date.parse(p.since) || seen.has(summary.transId)) continue;
          seen.add(summary.transId);
          if (++requests > 1000) return unknown;
          const detail = await getTransactionDetails(summary.transId, o);
          if (!detail.ok) return detail;
          const tx = detail.value;
          if (tx.invoiceNumber !== p.invoiceNumber || tx.transactionType !== p.transactionType || tx.amount.minor !== p.amount.minor) continue;
          if (match) return { ok: false, error: { kind: "provider", code: "conflict", unknown: true } };
          match = tx;
        }
        offset = Number(page.value.next);
      } while (offset);
      if (batchId === null) {
        const batches = await settledBatches(p.since, new Date().toISOString(), o);
        if (!batches.ok) return batches;
        sources.push(...batches.value.map(b => b.id));
      }
    }
    return match ? { ok: true, value: match } : unknown;
  }

  return {
    sale: (p: Charge, o: CallOptions) => charge("authCaptureTransaction", p, o),
    auth: (p: Charge, o: CallOptions) => charge("authOnlyTransaction", p, o),
    async capture(p: Reference & { amount: Amount }, o: CallOptions): Result<Receipt> {
      try {
        return transact(p.refId, { transactionType: "priorAuthCaptureTransaction", amount: amount(p.amount), refTransId: id(p.refTransId) }, "paid", o);
      } catch { return invalid(); }
    },
    async void(p: Reference, o: CallOptions): Result<Receipt> {
      if (!numeric(p.refTransId)) return invalid();
      return transact(p.refId, { transactionType: "voidTransaction", refTransId: p.refTransId }, "voided", o);
    },
    async refund(p: Reference & { amount: Amount; last4: string }, o: CallOptions): Result<Receipt> {
      if (!ref(p.refId) || !/^\d{4}$/.test(p.last4)) return invalid();
      let value: string;
      try { value = amount(p.amount); } catch { return invalid(); }
      const detail = await getTransactionDetails(p.refTransId, o);
      if (!detail.ok) return detail;
      if (detail.value.status !== "settledSuccessfully") return { ok: false, error: { kind: "provider", code: "unsupported", unknown: false } };
      return transact(p.refId, { transactionType: "refundTransaction", amount: value,
        payment: { creditCard: { cardNumber: p.last4, expirationDate: "XXXX" } }, refTransId: p.refTransId }, "processing", o);
    },
    // The AcceptUI token is single-use. After a CIT, vault the approved
    // transaction by reference instead of presenting its token a second time.
    async createCustomerProfileFromTransaction(p: { refId: string; transId: string }, o: CallOptions) {
      if (!numeric(p.transId)) return invalid();
      return request("createCustomerProfileFromTransactionRequest", { refId: p.refId, transId: p.transId }, o, data => {
        if (!Array.isArray(data.customerPaymentProfileIdList) || data.customerPaymentProfileIdList.length !== 1)
          throw new Error("Missing payment profile");
        return { customerProfileId: id(data.customerProfileId), customerPaymentProfileId: id(data.customerPaymentProfileIdList[0]) };
      });
    },
    async createCustomerProfile(p: { refId: string; merchantCustomerId: string; opaqueData: OpaqueData }, o: CallOptions) {
      try {
        const profile = { merchantCustomerId: text(p.merchantCustomerId), paymentProfiles: [{ payment: payment(p.opaqueData) }] };
        return request("createCustomerProfileRequest", { refId: p.refId, profile }, o, data => {
          if (!Array.isArray(data.customerPaymentProfileIdList)) throw new Error("Missing payment profile");
          return { customerProfileId: id(data.customerProfileId), customerPaymentProfileId: id(data.customerPaymentProfileIdList[0]) };
        }, p.opaqueData.dataValue);
      } catch { return invalid(); }
    },
    async createCustomerPaymentProfile(p: { refId: string; customerProfileId: string; opaqueData: OpaqueData }, o: CallOptions) {
      try {
        const paymentProfile = { payment: payment(p.opaqueData) };
        return request("createCustomerPaymentProfileRequest", { refId: p.refId, customerProfileId: id(p.customerProfileId), paymentProfile }, o,
          data => ({ customerPaymentProfileId: id(data.customerPaymentProfileId) }), p.opaqueData.dataValue);
      } catch { return invalid(); }
    },
    getTransactionDetails, reconcileByInvoiceNumber, settledBatches, transactions,
  };
}
