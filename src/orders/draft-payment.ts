// The payment of an order that came from a draft: the Stripe Checkout session its link opens. Such a session names the draft and the order in
// its metadata (not a checkout), so the webhook hands it here before it looks for a checkout.
//
//   checkout.session.completed / async_payment_succeeded, paid   the order's payment is recorded (settlePayment) and the order is `paid`
//   checkout.session.async_payment_failed                        the order is cancelled and its stock goes back on sale
//   anything else (an unpaid completed session, an expired one)  nothing: the order stays pending for a person to settle or cancel
//
// An amount that is not the order's total is recorded as paid but puts the order on hold, as a checkout order does.
import { and, eq, sql } from "drizzle-orm";
import { paymentIntentOf, sessionSettlement, settlePayment } from "../checkout/orders.ts";
import type { EventCtx, SessionLike } from "../checkout/orders.ts";
import type { Tx } from "../db/client.ts";
import { draftOrders, orders } from "../db/schema.ts";
import { assertStripeRoute, routeColumns } from "../payments/events.ts";
import { routeMatches } from "./payment-intents.ts";
import { cancelOrderNow } from "./cancel.ts";
import { assessOrder, lockChargeAssessment } from "./risk.ts";

/** The draft order a session pays for, from its metadata and only when it names this org. */
export const draftOrderIdOf = (orgId: string, session: Pick<SessionLike, "metadata">): string | null => {
  const m = session.metadata as Record<string, string | undefined> | null | undefined;
  return m?.org_id === orgId && m.draft_order_id ? m.draft_order_id : null;
};

/** True when the session belongs to a draft order (and was handled here); false when it is a checkout's. */
export async function settleDraftPayment(tx: Tx, ctx: EventCtx, type: string, session: SessionLike): Promise<boolean> {
  const { orgId } = ctx;
  const draftId = draftOrderIdOf(orgId, session);
  if (!draftId) return false;
  const paid = type === "checkout.session.async_payment_succeeded" || (type === "checkout.session.completed" && session.payment_status === "paid");
  const intent = paid ? paymentIntentOf(session.payment_intent) : undefined;
  await lockChargeAssessment(tx, orgId, intent);
  const [order] = await tx.select().from(orders).where(and(
    eq(orders.orgId, orgId), eq(orders.draftOrderId, draftId),
    sql`coalesce(${orders.providerSessionId}, ${orders.stripeCheckoutSessionId}) = ${session.id}`,
  )).for("update");
  if (!order) throw new Error(`Stripe session ${session.id} pays draft order ${draftId}, which has no order here`);
  // Draft links have no checkout. Bind both sides of the recorded session to
  // the authenticated receipt when processing a link made by a legacy writer.
  const draftKey = and(eq(draftOrders.orgId, orgId), eq(draftOrders.id, draftId));
  const [draft] = await tx.select().from(draftOrders).where(draftKey).for("update");
  if (!draft || (draft.providerSessionId ?? draft.stripeCheckoutSessionId) !== session.id) throw new Error("Draft payment session mismatch");
  const source = order.paymentProvider ? order : draft;
  const route = source.paymentProvider || !ctx.route ? routeColumns(source) : {
    paymentProvider: ctx.route.paymentProvider, providerAccountId: ctx.route.accountId, merchantAccountId: ctx.route.merchantAccountId,
  };
  await assertStripeRoute(tx, orgId, route, ctx.route);
  if (!routeMatches(route, order) || !routeMatches(route, draft)) throw new Error("Draft payment route mismatch");
  await tx.update(draftOrders).set({ ...route, providerSessionId: session.id }).where(draftKey);
  await tx.update(orders).set({
    ...route, providerSessionId: session.id, providerAmountTotalMinor: order.providerAmountTotalMinor ?? order.stripeAmountTotalMinor,
  }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
  if (type === "checkout.session.async_payment_failed") {
    if (order.status !== "cancelled" && order.capturedMinor === 0n) await cancelOrderNow(tx, orgId, order.id, { reason: "declined", note: "The payment failed.", restock: true, by: null, cancelSubscription: false }, "stripe", ctx.now, { asyncPaymentFailed: true });
    return true;
  }
  if (!paid) return true;
  const payment = sessionSettlement(session);
  const amount = BigInt(session.amount_total ?? 0);
  const riskAssessed = await settlePayment(tx, ctx, order.id, payment, amount, "succeeded", session.currency ?? null, type === "checkout.session.async_payment_succeeded");
  if (!riskAssessed) await assessOrder(tx, orgId, order.id, ctx.now);
  return true;
}
