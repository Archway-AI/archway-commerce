import { randomUUIDv7 } from "node:crypto";
import { and, eq, or, sql } from "drizzle-orm";
import { settleBraintreeCheckout } from "../checkout/braintree.ts";
import type { Tx } from "../db/client.ts";
import {
  checkouts,
  orders,
  paymentSnapshots as snapshots,
  paymentTransactions,
  providerOperations as ops,
  refundLines,
  refunds,
} from "../db/schema.ts";
import { disableRefundedProductCards } from "../giftcards/refunded-products.ts";
import { subtractMinor, sumMinor } from "../money/money.ts";
import { logger } from "../ops/log.ts";
import { editFlag, withSegment } from "../orders/attention.ts";
import { applyPendingRestockInTx } from "../orders/refund-restock.ts";
import { queueRefundCreated } from "../orders/refund-webhook.ts";
import { refreshFulfillmentState } from "../orders/state.ts";
import { taxColumns } from "../tax/operations.ts";
import { digest } from "./braintree-operations.ts";
import type { NormalizedPaymentEvent } from "./events.ts";
import type { Route } from "./port.ts";

export const LATE_CREDIT_AFTER_FAILED_REFUND_ERROR = "late_credit_after_failed_refund";

export const lateCreditFindingSnapshotId = (
  route: Pick<Route, "orgId" | "paymentProvider" | "accountId" | "merchantAccountId">,
  providerRefundId: string,
) => digest([
  LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
  route.orgId,
  route.paymentProvider,
  route.accountId,
  route.merchantAccountId,
  providerRefundId,
]).slice(0, 32);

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
  if (event.kind === "refund") {
    await settleDirectRefund(tx, event, now);
    return;
  }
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

export async function settleDirectRefund(tx: Tx, event: NormalizedPaymentEvent & { kind: "refund" }, now: Date): Promise<"late_credit" | void> {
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
  if (prior?.status === status) return;
  if (prior?.status === "failed" && status === "succeeded") {
    const findingDigest = digest([
      LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
      orgId,
      route.paymentProvider,
      providerAccountId,
      merchantAccountId,
      id,
    ]);
    await tx.insert(snapshots).values({
      orgId,
      id: findingDigest.slice(0, 32),
      money: {
        kind: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
        code: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
        provider: route.paymentProvider,
        orderId: order.id,
        refundId: prior.id,
        parentId: paymentId,
        providerPaymentId: paymentId,
        providerRefundId: id,
        eventId,
        amount: { currency: amount.currency, minor: String(amount.minor) },
        minor: String(amount.minor),
        currency: amount.currency,
        priorStatus: prior.status,
        observedStatus: status,
        observedAt: now.toISOString(),
      },
      currency: amount.currency,
      lines: [],
      tax: {},
      createdAt: now,
    }).onConflictDoNothing();

    const opRoute = and(
      eq(ops.orgId, orgId),
      eq(ops.paymentProvider, route.paymentProvider),
      eq(ops.providerAccountId, providerAccountId),
      eq(ops.merchantAccountId, merchantAccountId),
    );
    const [existingOp] = await tx.select().from(ops).where(and(
      opRoute,
      or(
        eq(ops.operationKey, prior.id),
        and(eq(ops.operation, "refund"), eq(ops.remoteId, id)),
      ),
    )).for("update").limit(1);
    if (existingOp) {
      await tx.update(ops).set({
        state: "unknown",
        remoteId: id,
        lastErrorCode: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
        leaseUntil: null,
        nextDueAt: null,
        updatedAt: now,
      }).where(and(opRoute, eq(ops.operationKey, existingOp.operationKey)));
    } else {
      await tx.insert(ops).values({
        orgId,
        paymentProvider: route.paymentProvider,
        providerAccountId,
        merchantAccountId,
        operationKey: `late_credit_${prior.id}`,
        operation: "refund",
        requestDigest: findingDigest,
        state: "unknown",
        remoteId: id,
        lastErrorCode: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
        leaseUntil: null,
        nextDueAt: null,
        createdAt: now,
        updatedAt: now,
      }).onConflictDoUpdate({
        target: [ops.orgId, ops.paymentProvider, ops.providerAccountId, ops.merchantAccountId, ops.operationKey],
        set: {
          state: "unknown",
          remoteId: id,
          lastErrorCode: LATE_CREDIT_AFTER_FAILED_REFUND_ERROR,
          leaseUntil: null,
          nextDueAt: null,
          updatedAt: now,
        },
      });
    }

    const latePrefix = `${route.paymentProvider === "braintree" ? "Braintree" : route.paymentProvider} refund ${id} `;
    await editFlag(
      tx,
      order,
      current => withSegment(
        current,
        latePrefix,
        `${latePrefix}settled credit arrived after failed refund (${LATE_CREDIT_AFTER_FAILED_REFUND_ERROR}). Investigate manually.`,
      ),
      now,
    );
    logger.warn("payment.late_credit_after_failed_refund", {
      orgId,
      provider: route.paymentProvider,
      orderId: order.id,
      refundId: prior.id,
      providerPaymentId: paymentId,
      providerRefundId: id,
      amountMinor: String(amount.minor),
      currency: amount.currency,
    });
    return "late_credit";
  }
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
