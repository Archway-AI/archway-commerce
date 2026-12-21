// NoFraud Direct API through FraudProviderPort (payments Wave 2 ADR §3.4). Native fetch, an AbortSignal deadline on every call, writes never
// retried, sandbox and production hosts kept apart, and production only behind the live-payments opt-in. Decisions normalize as
// `pass → approve`, `review → review`, `fail`/`fraud → decline`; any other value is `review`, never `approve`. The case id is the invoice
// number Commerce sends (the checkout id), which is what the status-by-invoice lookup takes. NoFraud has no lifecycle events for fulfilment
// or returns, so those calls succeed without a request.
//
// Vendor facts still open (V-F1, V-F2): the transaction and status schemas, the cancellation path, and the webhook authentication. This
// adapter verifies an HMAC-SHA256 (hex) of the raw body under a shared webhook secret, which FakeNoFraud encodes; a recorded sandbox
// delivery must pin it, or the shop runs poll-only (every 15 minutes for up to 72 hours).
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { CallOptions } from "../checkout/stripe.ts";
import { currency } from "../money/currencies.ts";
import { fromMinor } from "../money/money.ts";
import type { MailingAddress } from "../orders/address.ts";
import type { Result } from "../payments/port.ts";
import { header, invalid, jsonCall, malformed, object, type Json, type Transport } from "./http.ts";
import { closedReasonCodes, type FraudDecision, type FraudProviderPort, type FraudResult, type FraudSubject, type FraudWebhookFact } from "./port.ts";

export const NOFRAUD_HOSTS = { sandbox: "https://apitest.nofraud.com", production: "https://api.nofraud.com" } as const;
export const NOFRAUD_SIGNATURE_HEADER = "X-NoFraud-Signature";
export const NOFRAUD_PATHS = {
  transactions: "/api/v1/transactions",
  cancel: "/api/v1/transactions/cancel",
  status: (token: string, invoice: string) => `/api/v1/status_by_url/${encodeURIComponent(token)}/${encodeURIComponent(invoice)}`,
} as const;

export type NoFraudOptions = {
  apiKey: string; environment: "sandbox" | "production";
  /** Shared secret for webhook verification (V-F2). Without one the shop is poll-only. */
  webhookSecret?: string;
  transport?: Transport; env?: NodeJS.ProcessEnv;
};

const DECISIONS: Record<string, FraudDecision> = { pass: "approve", review: "review", fail: "decline", fraud: "decline" };
export const noFraudDecision = (value: unknown): FraudDecision => (typeof value === "string" && DECISIONS[value.toLowerCase()]) || "review";

export function noFraudAccountRef(apiKey: string): string {
  return "nofraud-key-sha256:" + createHash("sha256").update("archway:nofraud:account-ref:v1:").update(apiKey).digest("hex").slice(0, 24);
}

export function noFraudSignature(secret: string, rawBody: string | Uint8Array): string {
  return createHmac("sha256", secret).update(rawBody).digest("hex");
}

export type NoFraudWebhookVerification =
  | { ok: true; fact: FraudWebhookFact }
  | { ok: false; reason: "missing_signature" | "bad_signature" | "malformed" | "not_configured" };

/** Verifies the webhook signature over the exact raw body, then keeps only the invoice (case), decision and revision. */
export function verifyNoFraudWebhook(
  secret: string | undefined, rawBody: string | Uint8Array, headers: Headers | Record<string, string | string[] | undefined>,
): NoFraudWebhookVerification {
  if (!secret) return { ok: false, reason: "not_configured" };
  const signature = header(headers, NOFRAUD_SIGNATURE_HEADER)?.trim().toLowerCase();
  if (!signature) return { ok: false, reason: "missing_signature" };
  if (!/^[0-9a-f]{64}$/.test(signature)) return { ok: false, reason: "bad_signature" };
  const given = Buffer.from(signature, "hex");
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: "bad_signature" };
  try {
    const body = object(JSON.parse(typeof rawBody === "string" ? rawBody : Buffer.from(rawBody).toString("utf8")));
    const caseId = body.invoice_number, decision = body.decision, updated = body.updated_at;
    if (typeof caseId !== "string" || !caseId || typeof decision !== "string" || typeof updated !== "string" || !Number.isFinite(Date.parse(updated))) {
      return { ok: false, reason: "malformed" };
    }
    const eventId = typeof body.event_id === "string" && body.event_id
      ? body.event_id
      : "nf:" + createHash("sha256").update(JSON.stringify([caseId, decision, updated])).digest("hex");
    return { ok: true, fact: {
      provider: "nofraud", eventId, caseId, decision: noFraudDecision(decision), guarantee: null, claimId: null,
      providerRevision: updated, score: null, reasonCodes: closedReasonCodes([body.reason_code]),
    } };
  } catch { return { ok: false, reason: "malformed" }; }
}

function party(a: MailingAddress | null) {
  return a && { firstName: a.firstName, lastName: a.lastName, company: a.company, address: [a.address1, a.address2].filter(Boolean).join(" "),
    city: a.city, state: a.provinceCode, zip: a.zip, country: a.countryCode, phoneNumber: a.phone };
}

export function noFraudFraudProvider(options: NoFraudOptions): FraudProviderPort {
  const { apiKey, environment } = options;
  if (!apiKey.trim() || /[\r\n/]/.test(apiKey)) throw new Error("Invalid NoFraud configuration");
  if (environment !== "sandbox" && environment !== "production") throw new Error("Invalid NoFraud configuration");
  const allowed = () => environment === "sandbox" || (options.env ?? process.env).ARCHWAY_ALLOW_LIVE_PAYMENTS === "1";
  if (!allowed()) throw new Error("NoFraud environment unavailable");
  const transport: Transport = options.transport ?? ((url, init) => fetch(url, init));
  const base = NOFRAUD_HOSTS[environment];

  function transactionBody(p: FraudSubject): Json | null {
    let code: string;
    try { code = currency(p.amount.currency).code; } catch { return null; }
    if (!p.key || !p.checkoutId || p.amount.minor < 0n || !p.lines.length) return null;
    if (p.lines.some(l => !Number.isSafeInteger(l.quantity) || l.quantity <= 0 || l.unitMinor < 0n)) return null;
    return {
      "nf-token": apiKey, amount: fromMinor(p.amount.minor, code), currency_code: code,
      customer: { email: p.buyer.email }, customerIP: p.buyerIp, deviceSession: p.deviceSessionId,
      billTo: party(p.billing), shipTo: party(p.shipping),
      payment: { creditCard: { last4: p.paymentSignals.last4, bin: p.paymentSignals.bin } },
      avsResultCode: p.paymentSignals.avs, cvvResultCode: p.paymentSignals.cvv, gatewayName: p.paymentSignals.gateway,
      order: { invoiceNumber: p.checkoutId },
      lineItems: p.lines.map(l => ({ sku: l.sku, name: l.title, price: fromMinor(l.unitMinor, code), quantity: l.quantity })),
    };
  }

  function parse(value: Json, caseId: string): FraudResult {
    if (typeof value.decision !== "string") throw new Error("Invalid decision");
    return { caseId, decision: noFraudDecision(value.decision), score: null, guarantee: null, reasonCodes: closedReasonCodes([value.reason_code]) };
  }

  async function submit(p: FraudSubject, o: CallOptions): Result<FraudResult> {
    const body = transactionBody(p);
    if (!body) return invalid;
    const result = await jsonCall(transport, allowed, base + NOFRAUD_PATHS.transactions, { method: "POST", headers: {}, body, write: true }, o);
    if (!result.ok) return result;
    try {
      if (typeof result.value.id !== "string" || !result.value.id) return malformed;
      return { ok: true, value: parse(result.value, p.checkoutId) };
    } catch { return malformed; }
  }

  return {
    id: "nofraud", accountRef: noFraudAccountRef(apiKey), live: environment === "production",
    evaluatePreAuth: submit,
    submitSale: submit,
    async recordFulfillment(p) { return p.key && p.caseId && p.fulfillmentId ? { ok: true, value: undefined } : invalid; },
    async recordReturn(p) { return p.key && p.caseId && p.refundId ? { ok: true, value: undefined } : invalid; },
    async recordCancellation(p, o) {
      if (!p.key || !p.caseId) return invalid;
      const result = await jsonCall(transport, allowed, base + NOFRAUD_PATHS.cancel,
        { method: "POST", headers: {}, body: { "nf-token": apiKey, invoice_number: p.caseId }, write: true }, o);
      return result.ok ? { ok: true, value: undefined } : result;
    },
    async retrieve(p, o) {
      if (!p.caseId) return invalid;
      const result = await jsonCall(transport, allowed, base + NOFRAUD_PATHS.status(apiKey, p.caseId), { method: "GET", headers: {}, write: false }, o);
      if (!result.ok) return result;
      try { return { ok: true, value: parse(result.value, p.caseId) }; } catch { return malformed; }
    },
  };
}
