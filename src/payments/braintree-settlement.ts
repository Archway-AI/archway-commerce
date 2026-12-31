import { randomUUIDv7 } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { settleBraintreeCheckout } from "../checkout/braintree.ts";
import type { Tx } from "../db/client.ts";
import { checkouts, orders, paymentTransactions, refundLines, refunds } from "../db/schema.ts";
import { disableRefundedProductCards } from "../giftcards/refunded-products.ts";
import { subtractMinor, sumMinor } from "../money/money.ts";
import { editFlag, withSegment } from "../orders/attention.ts";
import { applyPendingRestockInTx } from "../orders/refund-restock.ts";
import { queueRefundCreated } from "../orders/refund-webhook.ts";
import { refreshFulfillmentState } from "../orders/state.ts";
import { taxColumns } from "../tax/operations.ts";
import type { NormalizedPaymentEvent } from "./events.ts";
import type { Route } from "./port.ts";

function ownedPayment(table: typeof orders | typeof checkouts | typeof refunds, route: Route, paymentId: string) {
  return and(eq(table.orgId, route.orgId), eq(table.paymentProvider, route.paymentProvider),
    eq(table.providerAccountId, route.accountId), eq(table.merchantAccountId, route.merchantAccountId),
    eq(table.providerPaymentId, paymentId));
}

export async function applyBraintreeSettlement(
  tx: Tx, event: NormalizedPaymentEvent & { kind: "payment" | "refund" }, now: Date,
): Promise<void> {
  const { route } = event;
  if (route.paymentProvider !== "braintree") throw new Error("Braintree route mismatch");
  if (event.kind === "refund") return settleDirectRefund(tx, event, now);
  const { payment } = event;
  const { paymentId, state, amount } = payment;
  if (!paymentId || paymentId !== event.providerPaymentId || payment.chargeId !== paymentId || (state !== "paid" && state !== "declined")) throw new Error("Invalid Braintree settlement");

  // A notification carries the gateway transaction ID, never the local checkout identity.
  const matches = await tx.select({ checkoutId: checkouts.id, sessionId: checkouts.providerSessionId })
    .from(checkouts).where(and(ownedPayment(checkouts, route, paymentId), eq(checkouts.mode, "payment"))).limit(2);
  if (matches.length > 1) throw new Error("Ambiguous Braintree checkout");
  if (matches.length) {
    // Drizzle nests the order placement in a savepoint on the receipt transaction.
    await settleBraintreeCheckout(tx, route, { ...payment, ...matches[0] }, now);
    if (state === "paid") return;
  }
  const [order] = await tx.select().from(orders).where(ownedPayment(orders, route, paymentId)).for("update");
  if (!order) throw new Error("unknown_order");
  if (amount.currency !== order.currency || amount.minor !== (order.providerAmountTotalMinor ?? order.totalMinor))
    throw new Error("Braintree settlement amount mismatch");
  if (state === "paid") {
    if (!order.capturedMinor) throw new Error("Braintree payment awaiting capture");
    return;
  }
  const prefix = "Braintree settlement requires review";
  await editFlag(tx, order, current => withSegment(current, prefix, prefix + " (settlement_declined)"), now);
}

export async function settleDirectRefund(tx: Tx, event: NormalizedPaymentEvent & { kind: "refund" }, now: Date) {
  const { route, refund, eventId } = event;
  const { orgId, accountId: providerAccountId, merchantAccountId } = route;
  const { id, paymentId, amount, status } = refund;
  const [order] = await tx.select().from(orders).where(ownedPayment(orders, route, paymentId)).for("update");
  if (!order) throw new Error("unknown_order");
  const [prior] = await tx.select().from(refunds).where(and(ownedPayment(refunds, route, paymentId),
    eq(refunds.providerRefundId, id))).for("update");
  if (id !== event.providerRefundId || paymentId !== event.providerPaymentId ||
      (status !== "succeeded" && status !== "failed") || order.currency !== amount.currency ||
      (prior && (prior.orderId !== order.id || prior.amountMinor !== amount.minor))) throw new Error("Gateway refund mismatch");
  if (!prior) {
    const [reserved] = await tx.select({ id: refunds.id }).from(refunds).where(and(ownedPayment(refunds, route, paymentId),
      eq(refunds.status, "pending"), sql`${refunds.providerRefundId} is null`)).limit(1);
    if (reserved) throw new Error(`${route.paymentProvider} refund awaiting request binding`);
  }
  // A bank can return a previously successful credit. A delayed success must never revive that credit.
  if (prior?.status === "failed" || prior?.status === status) return;
  const refundedMinor = status === "succeeded" ? sumMinor([order.refundedMinor, amount.minor])
    : prior?.status === "succeeded" ? subtractMinor(order.refundedMinor, amount.minor) : order.refundedMinor;
  if (refundedMinor < 0n || refundedMinor > order.capturedMinor) throw new Error("Gateway refund outside captured amount");

  const identity = { orgId, orderId: order.id, providerAccountId, merchantAccountId, providerPaymentId: paymentId };
  const [row] = prior
    ? await tx.update(refunds).set({ status, version: sql`${refunds.version} + 1` })
      .where(and(eq(refunds.orgId, orgId), eq(refunds.id, prior.id))).returning()
    : await tx.insert(refunds).values({ ...identity, ...taxColumns(order), id: randomUUIDv7(), paymentProvider: route.paymentProvider,
      providerRefundId: id, status, amountMinor: amount.minor, createdAt: now }).returning();
  await tx.insert(paymentTransactions).values({
    ...identity, id: randomUUIDv7(), provider: route.paymentProvider, providerObjectId: id, providerEventId: eventId,
    kind: "refund", status, amountMinor: amount.minor, currency: order.currency, providerCurrency: amount.currency, createdAt: now,
  });
  const prefix = `${route.paymentProvider === "braintree" ? "Braintree" : route.paymentProvider} refund ${id} `;
  const financialStatus = refundedMinor === 0n ? "paid" : refundedMinor === order.capturedMinor ? "refunded" : "partially_refunded";
  const [updatedOrder] = await tx.update(orders).set({
    refundedMinor, updatedAt: now, version: sql`${orders.version} + 1`,
    ...(["paid", "partially_refunded", "refunded"].includes(order.financialStatus) ? { financialStatus } : {}),
    ...(status === "failed" ? { attentionReason: withSegment(order.attentionReason, prefix, prefix + "settlement declined. Reconcile manually.") } : {}),
  }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).returning();
  let currentOrder = updatedOrder;
  if (status === "succeeded") {
    await disableRefundedProductCards(tx, orgId, order.id, financialStatus === "refunded");
    if (currentOrder) currentOrder = await applyPendingRestockInTx(tx, orgId, currentOrder, row.id, now);
    if (!prior) await queueRefundCreated(tx, currentOrder ?? order, { id: row.id, rows: [row] });
  } else if (status === "failed" && currentOrder) {
    const [hadCancel] = await tx.select({ id: refundLines.orderLineId }).from(refundLines).where(and(
      eq(refundLines.orgId, orgId), eq(refundLines.orderId, order.id), eq(refundLines.restockType, "CANCEL"), eq(refundLines.refundId, row.id),
    )).limit(1);
    if (hadCancel) await refreshFulfillmentState(tx, currentOrder, now);
  }
}
