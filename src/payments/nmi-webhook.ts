import { createHmac } from "node:crypto";
import { matchesDigest, verifyDelivery, webhookAmount, webhookId, webhookObject, webhookTime } from "./gateway-webhook.ts";
import type { PaymentState } from "./port.ts";

const payments = new Map<string, PaymentState>([
  ["transaction.sale.success", "paid"],
  ["transaction.sale.failure", "declined"],
  ["transaction.auth.success", "authorized"],
  ["transaction.capture.success", "paid"],
  ["transaction.void.success", "voided"],
]);

export function verifyNmiWebhook(raw: Buffer | string, header: string | null | undefined,
  signingKey: string, currency: string, now = Date.now()) {
  return verifyDelivery(raw, bytes => {
    const fields = /^t=([A-Za-z0-9._+\/=-]{1,256}),s=([a-f0-9]{64})$/.exec(header ?? "");
    if (!fields || !signingKey?.trim()) return false;
    // The nonce authenticates this delivery. Redeliveries share the event ID, not the nonce.
    const digest = createHmac("sha256", signingKey).update(fields[1] + ".").update(bytes).digest();
    return matchesDigest(digest, fields[2]);
  }, body => {
    const eventId = webhookId(body.event_id);
    const requiresReread = webhookTime(body.event_date ?? body.timestamp, now, false);
    const base = { eventId, requiresReread };
    const type = body.event_type;
    if (typeof type !== "string" || !type) throw new Error("Invalid event type");
    const state = payments.get(type);
    const dispute = type.startsWith("chargeback.");
    const billing = type.startsWith("recurring.");
    if (!state && type !== "transaction.refund.success" && !dispute && !billing) {
      return { ...base, kind: "ignored", reason: "unsupported" };
    }
    const data = webhookObject(body.event_body);
    const amount = webhookAmount(data.amount, data.currency, currency);
    if (billing) return { ...base, kind: "billing", subscriptionId: webhookId(data.subscription_id), amount };
    const id = webhookId(data.transaction_id);
    if (dispute) return { ...base, kind: "dispute", providerDisputeId: webhookId(data.chargeback_id), providerPaymentId: id, amount };
    if (state) return { ...base, kind: "payment", providerPaymentId: id, amount, state };
    const original = data.original_transaction_id;
    return { ...base, kind: "refund", providerRefundId: id, providerPaymentId: original == null ? null : webhookId(original), amount };
  });
}
