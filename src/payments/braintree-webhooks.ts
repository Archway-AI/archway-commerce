import { createHash } from "node:crypto";
import type braintree from "braintree";
import { MAX_WEBHOOK_BODY_BYTES } from "../http/query-budget.ts";
import { money, toMinor } from "../money/money.ts";
import type { NormalizedPaymentEvent, PaymentWebhookVerifier } from "./events.ts";
import type { Route } from "./port.ts";

type Gateway = Pick<braintree.BraintreeGateway, "webhookNotification"> & {
  route: Route;
  merchantId: string;
  merchantAccountId: string;
};

type Notification = braintree.WebhookNotification & { sourceMerchantId?: string };
export type BraintreeEvent = NormalizedPaymentEvent & { notificationKind: string; quarantined: boolean };

function required(value: string) {
  if (typeof value !== "string" || !value.trim() || value.length > 255) throw new Error("Invalid notification field");
  return value;
}

function amount(decimal: string, currency: string) {
  const minor = toMinor(required(decimal), currency);
  if (minor < 0n || minor > 9223372036854775807n) throw new Error("Invalid notification amount");
  return money(minor, currency);
}

function normalize(route: Route, notification: Notification, payload: string, now: number): BraintreeEvent {
  const occurredAt = new Date(required(notification.timestamp)).toISOString();
  const kind = required(notification.kind);
  const envelope = (objectId: string) => ({
    route, occurredAt, version: 1 as const, notificationKind: kind,
    quarantined: now - Date.parse(occurredAt) > 25 * 60 * 60 * 1000,
    eventId: createHash("sha256").update(JSON.stringify([occurredAt, kind, objectId, payload])).digest("hex"),
  });
  switch (notification.kind) {
    case "dispute_opened":
    case "dispute_under_review":
    case "dispute_won":
    case "dispute_lost":
    case "dispute_expired": {
      const d = notification.dispute;
      const id = required(d.id), paymentId = required(d.transaction.id);
      return { ...envelope(id), kind: "dispute", id, paymentId, providerDisputeId: id, providerPaymentId: paymentId,
        amount: amount(d.amountDisputed, d.currencyIsoCode), dueAt: d.replyByDate ? new Date(d.replyByDate).toISOString() : null,
        state: kind === "dispute_won" ? "won" : kind === "dispute_lost" ? "lost" : kind === "dispute_expired" ? "closed" : "open" };
    }
    case "payment_method_revoked_by_customer": {
      const method = notification.revokedPaymentMethodMetadata;
      const methodId = required(method.token);
      return { ...envelope(methodId), kind: "method", methodId, customerId: required(method.customerId), state: "revoked" };
    }
    case "transaction_settled":
    case "transaction_settlement_declined": {
      const t = notification.transaction;
      const paymentId = required(t.id);
      const total = amount(t.amount, t.currencyIsoCode);
      const settled = kind === "transaction_settled";
      if (t.type === "credit") {
        const parent = required(t.refundedTransactionId ?? "");
        return { ...envelope(paymentId), kind: "refund", providerPaymentId: parent, providerRefundId: paymentId,
          refund: { id: paymentId, paymentId: parent, amount: total, status: settled ? "succeeded" : "failed" } };
      }
      // Braintree orderId is the operation key. Only the stored attempt can identify a checkout.
      return { ...envelope(paymentId), kind: "payment", providerPaymentId: paymentId, providerChargeId: paymentId,
        payment: { paymentId, chargeId: paymentId, sessionId: null, checkoutId: "", amount: total, state: settled ? "paid" : "declined" } };
    }
    default:
      return { ...envelope(""), kind: "ignored", reason: "unsupported" };
  }
}

export function braintreeVerifier(gateway: Gateway): PaymentWebhookVerifier<BraintreeEvent> {
  return {
    provider: "braintree",
    async verify(body, headers) {
      const malformed = { ok: false, status: 400 } as const;
      const unauthorized = { ok: false, status: 401 } as const;
      if (body.length > MAX_WEBHOOK_BODY_BYTES ||
        headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/x-www-form-urlencoded") return malformed;
      const fields = new URLSearchParams(body.toString("utf8"));
      const signatures = fields.getAll("bt_signature"), payloads = fields.getAll("bt_payload");
      if (signatures.length !== 1 || !signatures[0] || payloads.length !== 1 || !payloads[0]) return malformed;
      let event: Notification;
      try {
        event = await gateway.webhookNotification.parse(signatures[0], payloads[0]);
      } catch (error) {
        return error instanceof Error && error.name === "invalidSignatureError" ? unauthorized : malformed;
      }
      try {
        const now = Date.now();
        const merchant = "dispute" in event ? event.dispute.merchantAccountId
          : "transaction" in event ? event.transaction.merchantAccountId : undefined;
        if (gateway.route.paymentProvider !== "braintree" || Date.parse(event.timestamp) - now > 5 * 60 * 1000 ||
          (event.sourceMerchantId !== undefined && event.sourceMerchantId !== gateway.merchantId) ||
          (merchant !== undefined && merchant !== gateway.merchantAccountId)) return unauthorized;
        return { ok: true, events: [normalize(gateway.route, event, payloads[0], now)] };
      } catch { return malformed; }
    },
  };
}
