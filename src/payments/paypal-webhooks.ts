import type { CallOptions } from "../checkout/stripe.ts";
import { fromMoney, invalidWebhook, type Money, type PayPalClient } from "./paypal-client.ts";
import type { Result } from "./port.ts";

const events = {
  "CHECKOUT.ORDER.APPROVED": ["order", "approved"],
  "PAYMENT.CAPTURE.COMPLETED": ["capture", "paid"],
  "PAYMENT.CAPTURE.PENDING": ["capture", "processing"],
  "PAYMENT.CAPTURE.DENIED": ["capture", "declined"],
  "PAYMENT.CAPTURE.REFUNDED": ["refund", "refunded"],
  "PAYMENT.CAPTURE.REVERSED": ["capture", "reversed"],
  "PAYMENT.REFUND.PENDING": ["refund", "pending"],
  "PAYMENT.REFUND.FAILED": ["refund", "failed"],
  "PAYMENT.AUTHORIZATION.CREATED": ["authorization", "authorized"],
  "PAYMENT.AUTHORIZATION.EXPIRED": ["authorization", "expired"],
  "PAYMENT.AUTHORIZATION.VOIDED": ["authorization", "voided"],
  "CUSTOMER.DISPUTE.CREATED": ["dispute", "open"],
  "CUSTOMER.DISPUTE.UPDATED": ["dispute", "updated"],
  "CUSTOMER.DISPUTE.RESOLVED": ["dispute", "resolved"],
  "MERCHANT.ONBOARDING.COMPLETED": ["merchant", "onboarded"],
  "MERCHANT.PARTNER-CONSENT.REVOKED": ["merchant", "revoked"],
} as const;

export type PayPalEvent = {
  livemode?: boolean; id: string; event_type: string; create_time?: string;
  resource: {
    id?: string; dispute_id?: string; merchant_id?: string; payer_id?: string;
    custom_id?: string; amount?: Money; dispute_amount?: Money;
    expiration_time?: string; seller_response_due_date?: string; dispute_outcome?: { outcome_code?: string };
    payer?: { merchant_id?: string }; payee?: { merchant_id?: string }; seller?: { merchant_id?: string };
    purchase_units?: { payee?: { merchant_id?: string } }[];
    disputed_transactions?: { seller_transaction_id?: string; seller?: { merchant_id?: string } }[];
    supplementary_data?: { related_ids?: { order_id?: string; capture_id?: string; authorization_id?: string } };
    links?: { rel: string; href: string }[];
  };
};

export type PayPalParentCaptureResource = {
  supplementary_data?: { related_ids?: { capture_id?: string } };
  links?: { rel: string; href: string }[];
};

export type PayPalParentCaptureEvidence =
  | { kind: "resolved"; captureId: string }
  | { kind: "missing" }
  | { kind: "conflict"; captureIds: string[] };

export function extractPayPalParentCaptureId(resource: PayPalParentCaptureResource): PayPalParentCaptureEvidence {
  const refs = new Set<string>();
  const related = resource.supplementary_data?.related_ids?.capture_id;
  if (typeof related === "string" && related.trim()) {
    refs.add(related.trim());
  }
  for (const link of resource.links ?? []) {
    if (link.rel !== "up" || typeof link.href !== "string") continue;
    const path = link.href.split(/[?#]/, 1)[0];
    const match = path.match(/(?:^|\/)captures\/([^/]+)\/?$/);
    if (!match) continue;
    try {
      const decoded = decodeURIComponent(match[1]).trim();
      if (!decoded || decoded.includes("/")) return { kind: "conflict", captureIds: [...refs] };
      refs.add(decoded);
    } catch {
      return { kind: "conflict", captureIds: [...refs] };
    }
  }
  if (refs.size === 0) return { kind: "missing" };
  if (refs.size === 1) return { kind: "resolved", captureId: [...refs][0] };
  return { kind: "conflict", captureIds: [...refs] };
}

export function verifyPayPalRefundParentCapture(
  resource: PayPalParentCaptureResource,
  expectedCaptureId: string,
): { ok: true; captureId: string } | { ok: false; reason: "missing" | "mismatch" | "conflict" } {
  const expected = expectedCaptureId.trim();
  if (!expected) return { ok: false, reason: "mismatch" };
  const evidence = extractPayPalParentCaptureId(resource);
  if (evidence.kind === "missing") return { ok: false, reason: "missing" };
  if (evidence.kind === "conflict") return { ok: false, reason: "conflict" };
  if (evidence.captureId !== expected) return { ok: false, reason: "mismatch" };
  return { ok: true, captureId: evidence.captureId };
}

export function normalizePayPalEvent(event: PayPalEvent) {
  if (!Object.hasOwn(events, event.event_type)) return null;
  const [kind, state] = events[event.event_type as keyof typeof events];
  const r = event.resource;
  const related = r.supplementary_data?.related_ids;
  const id = kind === "merchant" ? r.merchant_id ?? r.payer_id ?? r.id :
    kind === "dispute" ? r.dispute_id ?? r.id : r.id;
  if (!event.id || !id) throw new TypeError("Missing PayPal reference");
  const amount = r.amount ?? r.dispute_amount;
  const parentCapture = extractPayPalParentCaptureId(r);
  if (parentCapture.kind === "conflict") throw new TypeError("Conflicting PayPal parent capture reference");
  const parentCaptureId = parentCapture.kind === "resolved" ? parentCapture.captureId : null;
  return {
    eventId: event.id, occurredAt: event.create_time ?? null, kind, state, id,
    checkoutId: r.custom_id ?? null, amount: amount ? fromMoney(amount) : null,
    orderId: kind === "order" ? id : related?.order_id ?? null,
    authorizationId: kind === "authorization" ? id : related?.authorization_id ?? null,
    captureId: state === "reversed"
      ? parentCaptureId ?? id
      : kind === "capture"
        ? id
        : parentCaptureId ?? r.disputed_transactions?.[0]?.seller_transaction_id ?? null,
  };
}

export async function verifyPayPalWebhook(client: PayPalClient, headers: Headers, webhookId: string,
  rawBody: string, options: CallOptions): Result<boolean> {
  const response = await client.verifyWebhookSignature(headers, webhookId, rawBody, undefined, options);
  if (response === invalidWebhook) return { ok: true, value: false };
  return response.ok ? { ok: true, value: response.value.verification_status === "SUCCESS" } : response;
}
