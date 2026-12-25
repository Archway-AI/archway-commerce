// Signifyd API v3 through FraudProviderPort (payments Wave 2 ADR §3.4), aligned to Signifyd API 3.0 OpenAPI. Native fetch, HTTP Basic with
// the team API key, an AbortSignal deadline on every call, writes never retried. The webhook verifier checks `X-SIGNIFYD-SEC-HMAC-SHA256`
// (Base64 HMAC-SHA256 of the raw body keyed by the team API key) with timingSafeEqual on equal-length buffers, then keeps only the case id,
// decision, guarantee, claim, score, closed reason codes and revision. The case id is the checkout id Commerce sent as Signifyd's `orderId`,
// stable across the pre-auth checkout event and the post-auth sale.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { CallOptions } from "../checkout/stripe.ts";
import { currency } from "../money/currencies.ts";
import { fromMinor } from "../money/money.ts";
import type { MailingAddress } from "../orders/address.ts";
import type { Result } from "../payments/port.ts";
import { finiteScore, header, invalid, jsonCall, malformed, object, type Json, type Transport } from "./http.ts";
import {
  closedReasonCodes, type FraudDecision, type FraudProviderPort, type FraudResult, type FraudSubject, type FraudWebhookFact, type GuaranteeDisposition,
} from "./port.ts";

export const SIGNIFYD_BASE = "https://api.signifyd.com/v3";
export const SIGNIFYD_SIGNATURE_HEADER = "X-SIGNIFYD-SEC-HMAC-SHA256";
export const SIGNIFYD_PATHS = {
  checkout: "/orders/events/checkouts",
  sale: "/orders/events/sales",
  fulfillment: "/orders/events/fulfillments",
  return: "/orders/events/returns/records",
  cancellation: "/orders/events/fulfillments",
  claim: "/orders/events/chargebacks",
  decision: (orderId: string) => `/orders/${encodeURIComponent(orderId)}/decision`,
} as const;

export type SignifydOptions = { apiKey: string; environment: "sandbox" | "production"; transport?: Transport; env?: NodeJS.ProcessEnv };

const ACTIONS: Record<string, FraudDecision> = {
  ACCEPT: "approve", ALLOW: "approve",
  HOLD: "review", PENDING: "review", CHALLENGE: "review", STEP_UP: "review", ALERT: "review", FLAG: "review", CREDIT: "review",
  REJECT: "decline", DENY: "decline",
};
const GUARANTEES: Record<string, GuaranteeDisposition> = {
  APPROVED: "approved", DECLINED: "declined", PENDING: "pending", SUBMITTED: "submitted", WON: "won", LOST: "lost",
};

/** Maps Signifyd v3 CheckpointAction to FraudDecision. Anything unknown is `review`, never `approve`. */
export const signifydDecision = (action: unknown): FraudDecision => (typeof action === "string" && ACTIONS[action.toUpperCase()]) || "review";
export const signifydGuarantee = (value: unknown): GuaranteeDisposition | null => (typeof value === "string" && GUARANTEES[value.toUpperCase()]) || null;

function hasCoverageAmount(slot: unknown): boolean {
  if (!slot || typeof slot !== "object" || Array.isArray(slot)) return false;
  const amount = (slot as Record<string, unknown>).amount;
  return typeof amount === "number" && Number.isFinite(amount) && amount > 0;
}

/** Extracts guarantee disposition from Signifyd v3 `coverage` or legacy `guarantee`. */
export function signifydCoverage(coverage: unknown, legacyGuarantee: unknown, decision?: FraudDecision | null): GuaranteeDisposition | null {
  const direct = signifydGuarantee(legacyGuarantee);
  if (direct) return direct;
  if (!coverage || typeof coverage !== "object" || Array.isArray(coverage)) return null;
  const c = coverage as Record<string, unknown>;
  if (hasCoverageAmount(c.allChargebacks) || hasCoverageAmount(c.fraudChargebacks) || hasCoverageAmount(c.inrChargebacks)) return "approved";
  if (decision === "decline") return "declined";
  if (decision === "review") return "pending";
  return null;
}

function claimDisposition(status: unknown, disposition: unknown): GuaranteeDisposition | null {
  const s = typeof status === "string" ? status.toUpperCase() : "";
  const d = typeof disposition === "string" ? disposition.toUpperCase() : "";
  if (s === "CLOSED") {
    if (d === "APPROVED") return "won";
    if (d === "DECLINED") return "lost";
    return null;
  }
  if (s === "PENDING" || s === "NEED_MORE_INFO") return "submitted";
  if (s === "CANCELLED") return "declined";
  return signifydGuarantee(status);
}

function claimIdOf(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return String(value);
  return null;
}

function priceNumber(minor: bigint, code: string): number {
  const n = Number(fromMinor(minor, code));
  if (!Number.isFinite(n)) throw new Error("Invalid price");
  return n;
}

export function signifydAccountRef(apiKey: string): string {
  return "signifyd-key-sha256:" + createHash("sha256").update("archway:signifyd:account-ref:v1:").update(apiKey).digest("hex").slice(0, 24);
}

export function signifydSignature(apiKey: string, rawBody: string | Uint8Array): string {
  return createHmac("sha256", apiKey).update(rawBody).digest("base64");
}

export type WebhookVerification =
  | { ok: true; fact: FraudWebhookFact }
  | { ok: false; reason: "missing_signature" | "bad_signature" | "malformed" };

const ISO = (value: unknown): string => {
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) throw new Error("Invalid timestamp");
  return value;
};

/**
 * Verifies and normalizes a Signifyd v3 webhook. The signature is checked over the exact raw body bytes before the body is parsed. Only
 * non-PII fields reach the returned fact; the raw body is the caller's to discard.
 */
export function verifySignifydWebhook(
  apiKey: string, rawBody: string | Uint8Array, headers: Headers | Record<string, string | string[] | undefined>,
): WebhookVerification {
  const signature = header(headers, SIGNIFYD_SIGNATURE_HEADER);
  if (!signature) return { ok: false, reason: "missing_signature" };
  if (!/^[A-Za-z0-9+/]{43}=$/.test(signature.trim())) return { ok: false, reason: "bad_signature" };
  const given = Buffer.from(signature.trim(), "base64");
  const expected = createHmac("sha256", apiKey).update(rawBody).digest();
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "bad_signature" };
  try {
    const body = object(JSON.parse(typeof rawBody === "string" ? rawBody : Buffer.from(rawBody).toString("utf8")));
    const caseId = body.orderId;
    if (typeof caseId !== "string" || !caseId) return { ok: false, reason: "malformed" };
    const decision = body.decision === undefined || body.decision === null ? null : object(body.decision);
    const caseSummary = body.chargebackCaseSummary === undefined || body.chargebackCaseSummary === null ? null : object(body.chargebackCaseSummary);
    const claimSummary = caseSummary?.claimSummary !== undefined && caseSummary.claimSummary !== null ? object(caseSummary.claimSummary) : null;
    const legacyClaim = body.claim === undefined || body.claim === null ? null : object(body.claim);
    const claim = claimSummary ?? legacyClaim;
    if (!decision && !claim) return { ok: false, reason: "malformed" };
    const revision = claim ? ISO(claim.updatedAt ?? body.updatedAt ?? body.createdAt) : ISO(decision!.createdAt);
    const action = decision ? String(decision.checkpointAction ?? "") : "";
    const claimId = claim ? claimIdOf(claim.signifydClaimId ?? claim.claimId) : null;
    if (claim && !claimId) return { ok: false, reason: "malformed" };
    const normalizedDecision = decision ? signifydDecision(decision.checkpointAction) : null;
    const guarantee = claim
      ? claimDisposition(claim.status, claim.disposition)
      : signifydCoverage(body.coverage, body.guarantee, normalizedDecision);
    const eventId = typeof body.eventId === "string" && body.eventId
      ? body.eventId
      : "sig:" + createHash("sha256").update(JSON.stringify([caseId, action, claimId, claim?.status ?? null, claim?.disposition ?? null, revision])).digest("hex");
    return { ok: true, fact: {
      provider: "signifyd", eventId, caseId,
      decision: normalizedDecision,
      guarantee, claimId, providerRevision: revision,
      score: decision ? finiteScore(decision.score) : null,
      reasonCodes: decision ? closedReasonCodes([decision.checkpointActionReason]) : [],
    } };
  } catch { return { ok: false, reason: "malformed" }; }
}

function address(a: MailingAddress | null) {
  return a && {
    streetAddress: a.address1, unit: a.address2, postalCode: a.zip, city: a.city, provinceCode: a.provinceCode, countryCode: a.countryCode,
  };
}

export function signifydFraudProvider(options: SignifydOptions): FraudProviderPort {
  const { apiKey, environment } = options;
  if (!apiKey.trim() || /[\r\n:]/.test(apiKey)) throw new Error("Invalid Signifyd configuration");
  if (environment !== "sandbox" && environment !== "production") throw new Error("Invalid Signifyd configuration");
  // A production team key reaches Signifyd only with the explicit live-payments opt-in.
  const allowed = () => environment === "sandbox" || (options.env ?? process.env).ARCHWAY_ALLOW_LIVE_PAYMENTS === "1";
  if (!allowed()) throw new Error("Signifyd environment unavailable");
  const transport: Transport = options.transport ?? ((url, init) => fetch(url, init));
  const authorization = "Basic " + Buffer.from(apiKey + ":").toString("base64");

  const post = (path: string, body: Json, o: CallOptions) =>
    jsonCall(transport, allowed, SIGNIFYD_BASE + path, { method: "POST", headers: { Authorization: authorization }, body, write: true }, o);

  function subjectBody(p: FraudSubject, preAuth: boolean): Json | null {
    let code: string;
    try { code = currency(p.amount.currency).code; } catch { return null; }
    if (!p.key || !p.checkoutId || p.amount.minor < 0n || !p.lines.length) return null;
    if (p.lines.some(l => !Number.isSafeInteger(l.quantity) || l.quantity <= 0 || l.unitMinor < 0n)) return null;
    const ship = address(p.shipping);
    const username = p.buyer.email ?? p.buyer.phone;
    const transaction: Json = preAuth
      ? {
          paymentMethod: "CREDIT_CARD",
          gateway: p.paymentSignals.gateway,
          amount: priceNumber(p.amount.minor, code),
          currency: code,
          checkoutPaymentDetails: { cardBin: p.paymentSignals.bin, cardLast4: p.paymentSignals.last4, billingAddress: address(p.billing) },
        }
      : {
          transactionId: p.paymentSignals.providerPaymentId ?? p.checkoutId,
          gateway: p.paymentSignals.gateway,
          paymentMethod: "CREDIT_CARD",
          gatewayStatusCode: "SUCCESS",
          amount: priceNumber(p.amount.minor, code),
          currency: code,
          checkoutPaymentDetails: { cardBin: p.paymentSignals.bin, cardLast4: p.paymentSignals.last4, billingAddress: address(p.billing) },
          verifications: { avsResponseCode: p.paymentSignals.avs, cvvResponseCode: p.paymentSignals.cvv },
        };
    return {
      orderId: p.checkoutId,
      ...(preAuth ? { checkoutId: p.checkoutId } : {}),
      device: { clientIpAddress: p.buyerIp, sessionId: p.deviceSessionId },
      purchase: {
        createdAt: p.createdAt, orderChannel: "WEB", totalPrice: priceNumber(p.amount.minor, code), currency: code,
        confirmationEmail: p.buyer.email, confirmationPhone: p.buyer.phone,
        products: p.lines.map(l => ({ itemName: l.title, itemId: l.sku, itemQuantity: l.quantity, itemPrice: priceNumber(l.unitMinor, code) })),
        shipments: ship ? [{ destination: { fullName: p.shipping?.name ?? null, address: ship } }] : [],
      },
      ...(username ? { userAccount: { username, email: p.buyer.email, phone: p.buyer.phone } } : {}),
      transactions: [transaction],
    };
  }

  function parseDecision(value: Json, caseId: string): FraudResult {
    if (value.orderId !== caseId) throw new Error("Case mismatch");
    const decision = object(value.decision);
    if (typeof decision.checkpointAction !== "string") throw new Error("Invalid decision");
    const normalized = signifydDecision(decision.checkpointAction);
    return {
      caseId, decision: normalized, score: finiteScore(decision.score),
      guarantee: signifydCoverage(value.coverage, value.guarantee, normalized), reasonCodes: closedReasonCodes([decision.checkpointActionReason]),
    };
  }

  async function evaluate(path: string, p: FraudSubject, preAuth: boolean, o: CallOptions): Result<FraudResult> {
    const body = subjectBody(p, preAuth);
    if (!body) return invalid;
    const result = await post(path, body, o);
    if (!result.ok) return result;
    try { return { ok: true, value: parseDecision(result.value, p.checkoutId) }; } catch { return malformed; }
  }

  async function event(path: string, body: Json, o: CallOptions): Result<void> {
    const result = await post(path, body, o);
    return result.ok ? { ok: true, value: undefined } : result;
  }

  return {
    id: "signifyd", accountRef: signifydAccountRef(apiKey), live: environment === "production",
    evaluatePreAuth: (p, o) => evaluate(SIGNIFYD_PATHS.checkout, p, true, o),
    submitSale: (p, o) => evaluate(SIGNIFYD_PATHS.sale, p, false, o),
    async recordFulfillment(p, o) {
      if (!p.key || !p.caseId || !p.fulfillmentId) return invalid;
      return event(SIGNIFYD_PATHS.fulfillment, {
        orderId: p.caseId,
        fulfillmentStatus: "COMPLETE",
        fulfillments: [{
          shipmentId: p.fulfillmentId,
          shipmentStatus: "IN_TRANSIT",
          ...(p.carrier ? { carrier: p.carrier } : {}),
          trackingNumbers: p.tracking ? [p.tracking] : [],
        }],
      }, o);
    },
    async recordReturn(p, o) {
      let code: string;
      try { code = currency(p.amount.currency).code; } catch { return invalid; }
      if (!p.key || !p.caseId || !p.refundId || p.amount.minor <= 0n) return invalid;
      return event(SIGNIFYD_PATHS.return, {
        orderId: p.caseId,
        returnId: p.refundId,
        returnStatus: "REFUNDED",
        refund: { amount: priceNumber(p.amount.minor, code), currency: code, method: "ORIGINAL_PAYMENT_INSTRUMENT" },
      }, o);
    },
    async recordCancellation(p, o) {
      if (!p.key || !p.caseId) return invalid;
      return event(SIGNIFYD_PATHS.cancellation, { orderId: p.caseId, fulfillmentStatus: "CANCELED", fulfillments: [] }, o);
    },
    async submitClaim(p, o) {
      if (!p.key || !p.caseId || !p.disputeId || !p.reason.trim()) return invalid;
      let amountField: { amount: number; currencyCode: string } | undefined;
      if (p.amount) {
        let code: string;
        try { code = currency(p.amount.currency).code; } catch { return invalid; }
        if (p.amount.minor <= 0n) return invalid;
        amountField = { amount: priceNumber(p.amount.minor, code), currencyCode: code };
      }
      const result = await post(SIGNIFYD_PATHS.claim, {
        orderId: p.caseId,
        chargebackId: p.disputeId,
        chargeback: {
          ...(amountField ? { amount: amountField } : {}),
          reason: { processorReasonDescription: p.reason.trim() },
        },
      }, o);
      if (!result.ok) return result;
      const summary = result.value.chargebackCaseSummary && typeof result.value.chargebackCaseSummary === "object"
        ? (result.value.chargebackCaseSummary as Record<string, unknown>).claimSummary as Record<string, unknown> | undefined
        : undefined;
      const claimId = claimIdOf(summary?.signifydClaimId ?? summary?.claimId ?? result.value.claimId);
      if (!claimId || result.value.orderId !== p.caseId) return malformed;
      return { ok: true, value: { claimId } };
    },
    async retrieve(p, o) {
      if (!p.caseId) return invalid;
      const result = await jsonCall(transport, allowed, SIGNIFYD_BASE + SIGNIFYD_PATHS.decision(p.caseId),
        { method: "GET", headers: { Authorization: authorization }, write: false }, o);
      if (!result.ok) return result;
      try { return { ok: true, value: parseDecision(result.value, p.caseId) }; } catch { return malformed; }
    },
  };
}
