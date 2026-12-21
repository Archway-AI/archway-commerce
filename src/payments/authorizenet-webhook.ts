import { createHmac } from "node:crypto";
import { matchesDigest, verifyDelivery, webhookAmount, webhookId, webhookObject, webhookTime } from "./gateway-webhook.ts";
import type { PaymentState } from "./port.ts";

const payments = new Map<string, PaymentState>([
  ["net.authorize.payment.authcapture.created", "paid"],
  ["net.authorize.payment.authorization.created", "authorized"],
  ["net.authorize.payment.priorAuthCapture.created", "paid"],
  ["net.authorize.payment.capture.created", "paid"],
  ["net.authorize.payment.void.created", "voided"],
]);

export function verifyAuthorizeNetWebhook(raw: Buffer | string, header: string | null | undefined,
  signatureKey: string, currency: string, now = Date.now()) {
  return verifyDelivery(raw, bytes => {
    const fields = /^sha512=([0-9a-fA-F]{128})$/.exec(header ?? "");
    if (!fields || !/^[0-9a-fA-F]{128}$/.test(signatureKey)) return false;
    const digest = createHmac("sha512", Buffer.from(signatureKey, "hex")).update(bytes).digest();
    return matchesDigest(digest, fields[1]);
  }, body => {
    const eventId = webhookId(body.notificationId);
    const requiresReread = webhookTime(body.eventDate, now, true);
    const base = { eventId, requiresReread };
    const type = body.eventType;
    if (typeof type !== "string" || !type) throw new Error("Invalid event type");
    const state = payments.get(type);
    const review = type === "net.authorize.payment.fraud.held" ? "held"
      : type === "net.authorize.payment.fraud.declined" ? "declined"
      : type === "net.authorize.payment.fraud.approved" ? "approved" : undefined;
    if (!state && !review && type !== "net.authorize.payment.refund.created") {
      return { ...base, kind: "ignored", reason: "unsupported" };
    }
    const data = webhookObject(body.payload);
    const id = webhookId(data.id);
    const amount = webhookAmount(data.authAmount, data.currencyCode, currency);
    if (review) {
      // Approval can release an auth-only hold. Read the transaction before recording a sale.
      return { ...base, kind: "payment", providerPaymentId: id, amount, review,
        requiresReread: requiresReread || review === "approved", state: review === "declined" ? "declined" : "processing" };
    }
    if (state && data.responseCode === "4") {
      return { ...base, kind: "payment", providerPaymentId: id, amount, state: "processing", review: "held" };
    }
    if (data.responseCode !== undefined && data.responseCode !== "1") throw new Error("Unexpected transaction response");
    if (state) return { ...base, kind: "payment", providerPaymentId: id, amount, state };
    return { ...base, kind: "refund", providerRefundId: id,
      providerPaymentId: data.refTransId == null ? null : webhookId(data.refTransId), amount };
  });
}
