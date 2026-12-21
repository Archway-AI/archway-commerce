// What a failed payment attempt does. Stripe sends `payment_intent.payment_failed` for a declined card, a failed bank debit, an authentication
// the shopper did not finish. On a Checkout Session none of these ends the checkout: the shopper retries on the same open session (as on Shopify),
// so the stock, discount use and gift card hold stay until the session completes or expires (`checkout.session.expired`).
//
// So the event is recorded, never acted on, unless the payment intent says it can no longer be retried (status `canceled`). Then the checkout is
// released here, once, the same release the expiry event runs. Each attempt is one row and one `checkouts/payment_failed` outbox event.
import { randomUUIDv7 } from "node:crypto";
import { and, count, eq } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { checkouts, orders, outbox, paymentAttempts } from "../db/schema.ts";
import { assertStripeRoute, routeColumns } from "../payments/events.ts";
import { lockCartOf } from "./orders.ts";
import type { EventCtx } from "./orders.ts";
import { releaseCheckout } from "./release.ts";

/** The parts of a Stripe PaymentIntent this reads. */
export type PaymentIntentLike = {
  id: string;
  status?: string | null;
  amount?: number | null;
  currency?: string | null;
  metadata?: Record<string, string> | null;
  last_payment_error?: { code?: string | null; decline_code?: string | null; message?: string | null } | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A payment intent no new attempt can be made on: Stripe has cancelled it. Any other state is the shopper's to retry. */
export const isTerminal = (intent: PaymentIntentLike): boolean => intent.status === "canceled";

export async function applyPaymentFailed(tx: Tx, ctx: EventCtx, intent: PaymentIntentLike): Promise<void> {
  const { orgId } = ctx;
  const checkoutId = intent.metadata?.org_id === orgId ? intent.metadata.checkout_id : undefined;
  if (!checkoutId || !UUID.test(checkoutId) || !(await lockCartOf(tx, orgId, checkoutId))) return; // another app's payment, or one this database never made

  const [checkout] = await tx.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkoutId))).for("update");
  await assertStripeRoute(tx, orgId, checkout, ctx.route);
  const [order] = await tx.select({ id: orders.id, number: orders.number }).from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, checkoutId)));
  const terminal = isTerminal(intent);
  const error = intent.last_payment_error;
  const [recorded] = await tx.insert(paymentAttempts).values({
    ...routeColumns(checkout), providerPaymentId: intent.id,
    orgId, id: randomUUIDv7(), checkoutId, orderId: order?.id ?? null, eventId: ctx.eventId, stripePaymentIntentId: intent.id, status: "failed",
    errorCode: error?.code ?? null, declineCode: error?.decline_code ?? null, errorMessage: error?.message ?? null,
    amountMinor: BigInt(intent.amount ?? 0), currency: (intent.currency ?? checkout.currency).toUpperCase(), terminal, attemptedAt: ctx.now,
  }).onConflictDoNothing().returning({ id: paymentAttempts.id });
  if (!recorded) return; // this event was already recorded: a redelivery or a replay

  // Only a payment that cannot be retried and has no order gives its holds back. An order's own failure path is async_payment_failed.
  const released = terminal && !order && (!checkout.providerPaymentId || checkout.providerPaymentId === intent.id) && (await releaseCheckout(tx, orgId, checkoutId));
  const [{ n }] = await tx.select({ n: count() }).from(paymentAttempts).where(and(eq(paymentAttempts.orgId, orgId), eq(paymentAttempts.checkoutId, checkoutId)));
  await tx.insert(outbox).values({
    orgId, id: randomUUIDv7(), topic: "checkouts/payment_failed",
    payload: {
      checkoutId, orderId: order?.id ?? null, orderNumber: order?.number ?? null, paymentIntent: intent.id, attempt: n,
      errorCode: error?.code ?? null, declineCode: error?.decline_code ?? null, message: error?.message ?? null,
      amountMinor: String(intent.amount ?? 0), currency: (intent.currency ?? checkout.currency).toUpperCase(), terminal, released, occurredAt: ctx.now.toISOString(),
    },
  });
}

export async function recordCheckoutDecline(tx: Tx, route: import("../payments/port.ts").Route, attempt: {
  checkoutId: string; orderId?: string; paymentId: string; code: string; amount: import("../payments/port.ts").Amount; now: Date;
}) {
  const { orgId, paymentProvider, accountId: providerAccountId, merchantAccountId } = route;
  await tx.insert(paymentAttempts).values({
    orgId, paymentProvider, providerAccountId, merchantAccountId, id: randomUUIDv7(),
    checkoutId: attempt.checkoutId, orderId: attempt.orderId, providerPaymentId: attempt.paymentId,
    eventId: `${paymentProvider}:${merchantAccountId}:declined:${attempt.paymentId}`,
    status: "failed", errorCode: "decline", declineCode: attempt.code, attemptedAt: attempt.now,
    amountMinor: attempt.amount.minor, currency: attempt.amount.currency,
  }).onConflictDoNothing({ target: [paymentAttempts.orgId, paymentAttempts.eventId] });
}
