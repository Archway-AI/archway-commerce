import { createHash, createHmac, randomUUID } from "node:crypto";
import { fromMinor, subtractMinor, sumMinor, toMinor } from "../money/money.ts";
import type { FinanceGateway } from "./braintree-finance.ts";
import {
  acceptedThreeDSecure, authenticationId, evidenceFilename, type BraintreeEvidence, type ChallengeProof, type PaymentMethodNonce, type ThreeDSecureInfo,
  isVenmoProfileId, validDeviceData, validDomains, type BraintreeGateway, type ClientTokenRequest, type Sale, type Transaction, type TransactionResult,
} from "./braintree-sdk.ts";

// Match the SDK's Digest.Sha1hexdigest, including the binary SHA-1 key derivation.
export function signBraintreeWebhook(publicKey: string, privateKey: string, xml: string) {
  const bt_payload = Buffer.from(xml).toString("base64");
  const key = createHash("sha1").update(privateKey, "binary").digest();
  const digest = createHmac("sha1", key).update(bt_payload, "binary").digest("hex");
  return { bt_signature: `${publicKey}|${digest}`, bt_payload };
}

type Method = "card" | "paypal" | "venmo";
const nonceType = { card: "CreditCard", paypal: "PayPalAccount", venmo: "VenmoAccount" };
type FakeNonce = PaymentMethodNonce & { method: Method };
type FakeTransaction = Transaction & { method: Method; settlementDate?: string };
const tokenField = { card: "creditCard", paypal: "paypalAccount", venmo: "venmoAccount" } as const;

/** One isolated sandbox merchant. No global fixtures or network calls. */
export class FakeBraintree implements BraintreeGateway, FinanceGateway {
  readonly environment = "sandbox";
  readonly threeDSecureLinkageProven = true;
  readonly merchantAccountId: string;
  readonly currency: string;
  readonly transactions = new Map<string, FakeTransaction>();
  readonly sales: Sale[] = [];
  readonly clientTokenRequests: ClientTokenRequest[] = [];
  readonly reports = new Map<string, Record<string, unknown>[]>();
  readonly nonceLookups: string[] = [];
  private readonly nonces = new Map<string, FakeNonce>();
  private readonly proofs = new Map<string, ChallengeProof>();
  nextSaleThreeDSecureInfo?: ThreeDSecureInfo | null;
  private readonly vault = new Map<string, { customerId: string; method: Method }>();
  now?: Date;
  timeoutNext = false;
  loseNextResponse = false;
  declineNext = false;
  hideSearchResults = false;
  gatewayRejectNext: { reason?: string } | null = null;
  requireVenmoProfileId?: string;

  constructor(merchantAccountId = "merchant_usd", currency = "USD") {
    this.merchantAccountId = merchantAccountId;
    this.currency = currency;
  }

  readonly disputes = new Map<string, {
    id: string; status: string; merchantAccountId: string;
    evidence: (BraintreeEvidence & { category?: string })[];
  }>();
  readonly documents = new Map<string, string>();
  readonly disputeCalls: string[] = [];
  finalizeError?: number;
  private readonly reviewed = new Set<string>();

  seedDispute(id: string, status = "open") {
    this.disputes.set(id, { id, status, merchantAccountId: this.merchantAccountId, evidence: [] });
  }

  private openDispute(id: string) {
    const row = this.disputes.get(id);
    return this.reviewed.has(id) && row?.status === "open" ? row : undefined;
  }

  readonly documentUpload: BraintreeGateway["documentUpload"] = {
    create: ({ kind, file }) => this.request(() => {
      this.disputeCalls.push("create");
      if (kind !== "evidence_document" || !file.bytes.length || ![...this.reviewed].some(id => this.openDispute(id)))
        return { success: false };
      const id = randomUUID();
      this.documents.set(id, evidenceFilename(file));
      return { success: true, documentUpload: { id } };
    }),
  };

  readonly dispute: BraintreeGateway["dispute"] = {
    find: id => this.request(() => {
      this.disputeCalls.push("find");
      const dispute = this.disputes.get(id);
      if (!dispute) throw Object.assign(new Error(), { name: "notFoundError" });
      this.reviewed.add(id);
      return { success: true, dispute };
    }),
    addTextEvidence: (id, { content, category }) => this.request(() => {
      this.disputeCalls.push("addTextEvidence");
      const row = this.openDispute(id);
      if (!row || !content.trim() || content.length > 20_000 || (category !== undefined && !["CARRIER_NAME", "TRACKING_NUMBER"].includes(category)))
        return { success: false };
      row.evidence.push({ comment: content, category });
      return { success: true };
    }),
    addFileEvidence: (id, { documentId, category }) => this.request(() => {
      this.disputeCalls.push("addFileEvidence");
      const row = this.openDispute(id);
      if (!row || !this.documents.has(documentId) || (category !== undefined && category !== "PROOF_OF_DELIVERY"))
        return { success: false };
      row.evidence.push({ documentId, category, url: `https://example.test/${documentId}/${this.documents.get(documentId)}` });
      return { success: true };
    }),
    finalize: id => this.request(() => {
      this.disputeCalls.push("finalize");
      const row = this.openDispute(id);
      if (!row?.evidence.length) return { success: false };
      if (this.finalizeError) throw Object.assign(new Error(), { statusCode: this.finalizeError });
      row.status = "disputed";
      if (this.loseNextResponse) {
        this.loseNextResponse = false;
        throw Object.assign(new Error(), { code: "ETIMEDOUT" });
      }
      return { success: true };
    }),
  };

  nonce(
    method: Method = "card",
    details: PaymentMethodNonce["details"] = { bin: "411111", lastTwo: "11" },
    binData?: PaymentMethodNonce["binData"],
  ) {
    const nonce = randomUUID();
    this.nonces.set(nonce, {
      method, type: nonceType[method], details: method === "card" ? { ...details } : {},
      binData: method === "card" && binData ? { ...binData } : undefined,
    });
    return nonce;
  }

  authenticate(
    originalNonce: string,
    challenge: Pick<ChallengeProof, "jti" | "amountMinor" | "currency">,
    overrides: PaymentMethodNonce["details"] & { threeDSecureInfo?: ThreeDSecureInfo | null } = {},
  ) {
    const original = this.nonces.get(originalNonce);
    if (original?.method !== "card" || !this.nonceLookups.includes(originalNonce)) throw new Error("Expected a looked-up card nonce");
    const { threeDSecureInfo = {
      status: "authenticate_successful", liabilityShifted: true, liabilityShiftPossible: true, threeDSecureAuthenticationId: randomUUID(),
    }, ...details } = overrides;
    this.nonces.delete(originalNonce);
    const verifiedNonce = this.nonce("card", { ...original.details, ...details }, original.binData);
    this.nonces.get(verifiedNonce)!.threeDSecureInfo = structuredClone(threeDSecureInfo ?? undefined);
    const id = authenticationId(threeDSecureInfo ?? undefined);
    if (id && acceptedThreeDSecure(threeDSecureInfo ?? undefined)) {
      this.proofs.set(verifiedNonce, { ...challenge, originalNonce, verifiedNonce, authenticationId: id });
    }
    return verifiedNonce;
  }

  readonly paymentMethodNonce = {
    find: (nonce: string) => this.request(() => {
      this.nonceLookups.push(nonce);
      const row = this.nonces.get(nonce);
      if (!row) throw new Error("Missing nonce");
      const { type, details, binData, threeDSecureInfo } = row;
      return { type, details, binData, threeDSecureInfo };
    }),
  };

  findNonce(nonce: string) {
    return this.paymentMethodNonce.find(nonce);
  }

  verifyChallenge(proof: ChallengeProof) {
    return this.request(() => {
      const row = this.proofs.get(proof.verifiedNonce);
      return !!row && row.jti === proof.jti && row.originalNonce === proof.originalNonce &&
        row.amountMinor === proof.amountMinor && row.currency === proof.currency &&
        row.authenticationId.field === proof.authenticationId.field && row.authenticationId.value === proof.authenticationId.value;
    });
  }

  seedMethod(methodId: string, customerId: string, method: Method = "card") {
    this.vault.set(methodId, { customerId, method });
  }

  signWebhook(xml: string, publicKey = "fake_public", privateKey = "fake_private") {
    return signBraintreeWebhook(publicKey, privateKey, xml);
  }

  private request<T>(run: () => T): Promise<T> {
    if (this.timeoutNext) {
      this.timeoutNext = false;
      return new Promise<T>(() => {});
    }
    return Promise.resolve().then(run).then((result) => structuredClone(result));
  }

  private write(tx: FakeTransaction): TransactionResult {
    this.transactions.set(tx.id, tx);
    if (tx.refundedTransactionId) {
      const parent = this.transactions.get(tx.refundedTransactionId);
      if (parent && !(parent.refundIds ?? []).includes(tx.id)) {
        parent.refundIds = [...(parent.refundIds ?? []), tx.id];
      }
    }
    if (this.loseNextResponse) {
      this.loseNextResponse = false;
      throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
    }
    return { success: tx.status !== "processor_declined" && tx.status !== "gateway_rejected", transaction: tx };
  }

  private find(id: string) {
    const tx = this.transactions.get(id);
    if (!tx) throw new Error("Missing transaction");
    const children = [...this.transactions.values()].filter(t => t.refundedTransactionId === id).map(t => t.id);
    if (children.length) {
      const merged = [...new Set([...(tx.refundIds ?? []), ...children])];
      tx.refundIds = merged;
    }
    return tx;
  }

  private amount(value: string) {
    const minor = toMinor(value, this.currency);
    if (minor <= 0n || fromMinor(minor, this.currency) !== value) throw new Error("Invalid decimal");
    return minor;
  }

  private sale(p: Sale): TransactionResult {
    this.sales.push(structuredClone(p));
    this.amount(p.amount);
    const { paymentMethodNonce: nonce, paymentMethodToken: token, options } = p;
    if (p.merchantAccountId !== this.merchantAccountId || !p.orderId || !!token === !!nonce ||
        (p.deviceData !== undefined && !validDeviceData(p.deviceData)) || typeof options.submitForSettlement !== "boolean") return { success: false };

    const saved = token ? this.vault.get(token) : undefined;
    const instrument = nonce ? this.nonces.get(nonce) : undefined;
    const method = nonce ? instrument?.method : saved?.method;
    if (options.threeDSecure !== undefined && (options.threeDSecure.required !== true || options.submitForSettlement ||
        method !== "card" || !nonce || !this.nonceLookups.includes(nonce) || !acceptedThreeDSecure(instrument?.threeDSecureInfo))) {
      return { success: false };
    }
    if (!method) return { success: false };
    if (options.venmo !== undefined && (method !== "venmo" || !isVenmoProfileId(options.venmo.profileId))) return { success: false };
    if (method === "venmo" && this.requireVenmoProfileId !== undefined && options.venmo?.profileId !== this.requireVenmoProfileId) return { success: false };
    if (nonce) {
      this.nonces.delete(nonce);
      this.proofs.delete(nonce);
      if (p.transactionSource !== (options.storeInVaultOnSuccess ? "recurring_first" : undefined)) return { success: false };
    } else if (p.transactionSource !== "recurring" || !options.submitForSettlement || options.storeInVaultOnSuccess) {
      return { success: false };
    }

    const rejected = this.gatewayRejectNext;
    this.gatewayRejectNext = null;
    const status = rejected ? "gateway_rejected"
      : this.declineNext ? "processor_declined" : options.submitForSettlement ? "submitted_for_settlement" : "authorized";
    this.declineNext = false;
    const tx: FakeTransaction = {
      id: randomUUID(), createdAt: this.now ?? new Date(), merchantAccountId: p.merchantAccountId,
      amount: p.amount, currencyIsoCode: this.currency, orderId: p.orderId, method, status,
      ...(rejected?.reason ? { gatewayRejectionReason: rejected.reason } : {}),
    };
    if (options.threeDSecure) {
      tx.threeDSecureInfo = this.nextSaleThreeDSecureInfo === undefined ? instrument?.threeDSecureInfo : this.nextSaleThreeDSecureInfo ?? undefined;
      this.nextSaleThreeDSecureInfo = undefined;
    }
    if (status !== "processor_declined" && status !== "gateway_rejected") {
      tx.networkTransactionId = randomUUID();
      if (saved || options.storeInVaultOnSuccess) {
        const methodId = token ?? randomUUID();
        const customerId = saved?.customerId ?? randomUUID();
        this.seedMethod(methodId, customerId, method);
        tx.customer = { id: customerId };
        tx[tokenField[method]] = { token: methodId };
      }
    }
    return this.write(tx);
  }

  readonly clientToken = {
    generate: (request: ClientTokenRequest) => this.request(() => {
      const { merchantAccountId, domains } = request;
      if (domains !== undefined && !validDomains(domains)) throw new Error("Invalid domains");
      this.clientTokenRequests.push(structuredClone(request));
      if (merchantAccountId !== this.merchantAccountId) throw new Error("Missing merchant");
      return { clientToken: Buffer.from(JSON.stringify({ merchantAccountId, id: randomUUID() })).toString("base64") };
    }),
  };

  readonly transaction: BraintreeGateway["transaction"] = {
    sale: (p) => this.request(() => this.sale(p)),
    submitForSettlement: (id, amount) => this.request(() => {
      const tx = this.find(id);
      if (tx.status !== "authorized" || this.amount(amount) > this.amount(tx.amount)) return { success: false };
      return this.write({ ...tx, amount, status: "submitted_for_settlement" });
    }),
    void: (id) => this.request(() => {
      const tx = this.find(id);
      if (!["authorized", "submitted_for_settlement"].includes(tx.status)) return { success: false };
      return this.write({ ...tx, status: "voided" });
    }),
    refund: (id, request) => this.request(() => {
      const amount = typeof request === "string" ? request : request.amount;
      const orderId = typeof request === "string" ? undefined : request.orderId;
      if (orderId !== undefined && (!orderId.trim() || orderId.length > 255)) return { success: false };
      const tx = this.find(id);
      const credits = [...this.transactions.values()].filter((t) => t.refundedTransactionId === id && t.status !== "voided");
      const available = subtractMinor(this.amount(tx.amount), ...credits.map((t) => this.amount(t.amount)));
      if (tx.refundedTransactionId || !["settled", "settling"].includes(tx.status) || this.amount(amount) > available) {
        return { success: false };
      }
      return this.write({
        id: randomUUID(), createdAt: this.now ?? new Date(), refundedTransactionId: id, status: "submitted_for_settlement",
        amount, currencyIsoCode: this.currency, merchantAccountId: this.merchantAccountId, orderId: orderId ?? tx.orderId, method: tx.method,
      });
    }),
    find: (id) => this.request(() => this.find(id)),
    search: (orderId, merchantAccountId) => this.request(() => this.hideSearchResults ? [] :
      [...this.transactions.values()].filter((t) => !t.refundedTransactionId && t.orderId === orderId && t.merchantAccountId === merchantAccountId)),
  };

  settle(id: string) {
    const tx = this.find(id);
    if (!["submitted_for_settlement", "settling", "settlement_pending"].includes(tx.status)) throw new Error("Not submitted");
    tx.status = "settled";
    tx.settlementDate = (this.now ?? new Date()).toISOString().slice(0, 10);
  }

  readonly settlementBatchSummary = {
    generate: ({ settlementDate }: { settlementDate: string }) => this.request(() => {
      const groups = new Map<string, { merchantAccountId: string; cardType: string; kind: string; amountSettled: string }>();
      for (const tx of this.transactions.values()) {
        if (tx.settlementDate !== settlementDate) continue;
        const kind = tx.refundedTransactionId ? "credit" : "sale";
        const cardType = tx.method === "card" ? "Visa" : tx.method;
        const key = JSON.stringify([kind, cardType]);
        const total = sumMinor([this.amount(tx.amount), toMinor(groups.get(key)?.amountSettled ?? "0", this.currency)]);
        groups.set(key, { merchantAccountId: this.merchantAccountId, cardType, kind, amountSettled: fromMinor(total, this.currency) });
      }
      const records = this.reports.get(settlementDate) ?? [...groups.values()];
      return { success: true, settlementBatchSummary: { records } };
    }),
  };
}
