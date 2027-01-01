// The open order flag "tax split not verified at Stripe" (FENCE1; FABLE-XRSYN section 3): set when a partial refund by item is made on a taxed order
// whose tax Stripe cannot be shown to split the same way (mixed rates, or tax no line carries). The flag is one segment of attention_reason.
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { checkouts, orderLines, orders, paymentTransactions, refundLines, refunds } from "../db/schema.ts";
import { hasCommittedSaleTransaction, NOT_RECORDED } from "../checkout/refund-tax-plan.ts";
import { sumMinor } from "../money/money.ts";
import { assessTaxSplit, lineNetMinor, TAX_SPLIT_FLAG, type TaxSplitAssessment } from "../money/tax-split.ts";
import { withSegment } from "./attention.ts";
import type { OrderRow } from "./common.ts";

/**
 * Verifies whether committed provider per-line tax reversals exist and match every item refund on the order.
 * Local calculation references or pending sale transactions alone are never sufficient to claim provider verification.
 */
async function hasVerifiedProviderPerLineReversals(
  tx: Tx,
  order: OrderRow,
  saleTransactionId: string | null | undefined,
  activeLines: readonly (typeof orderLines.$inferSelect)[],
): Promise<boolean> {
  if (!hasCommittedSaleTransaction(saleTransactionId)) return false;
  if (!activeLines.length || !activeLines.every((l) => Boolean(l.taxReference))) return false;

  const liveRefunds = await tx.select().from(refunds).where(and(
    eq(refunds.orgId, order.orgId),
    eq(refunds.orderId, order.id),
    ne(refunds.status, "failed"),
  ));
  if (!liveRefunds.length) return false;

  const liveIds = liveRefunds.map((r) => r.id);
  const itemRows = await tx.select({
    refundId: refundLines.refundId,
    netMinor: refundLines.amountMinor,
    taxMinor: refundLines.taxMinor,
    taxReference: orderLines.taxReference,
  }).from(refundLines)
    .innerJoin(orderLines, and(eq(orderLines.orgId, refundLines.orgId), eq(orderLines.id, refundLines.orderLineId)))
    .where(and(eq(refundLines.orgId, order.orgId), eq(refundLines.orderId, order.id), inArray(refundLines.refundId, liveIds)));
  if (!itemRows.length || itemRows.some((r) => !r.taxReference)) return false;

  const itemRefundIds = new Set(itemRows.map((r) => r.refundId));
  const groupTxs = await tx.select({ id: paymentTransactions.id, eventId: paymentTransactions.providerEventId })
    .from(paymentTransactions)
    .where(and(
      eq(paymentTransactions.orgId, order.orgId),
      eq(paymentTransactions.orderId, order.id),
      inArray(paymentTransactions.providerEventId, [...itemRefundIds]),
    ));
  const siblingGiftTxIds = new Set(groupTxs.map((t) => t.id));
  const coveredRefunds = liveRefunds.filter((r) =>
    r.amountMinor > 0n && (itemRefundIds.has(r.id) || (r.giftTransactionId !== null && siblingGiftTxIds.has(r.giftTransactionId))),
  );
  if (!coveredRefunds.length) return false;

  const expectedByRef = new Map<string, { net: bigint; tax: bigint }>();
  for (const row of itemRows) {
    const ref = row.taxReference!;
    const prev = expectedByRef.get(ref);
    expectedByRef.set(ref, prev
      ? { net: sumMinor([prev.net, row.netMinor]), tax: sumMinor([prev.tax, row.taxMinor]) }
      : { net: row.netMinor, tax: row.taxMinor });
  }

  const actualByRef = new Map<string, { net: bigint; tax: bigint }>();
  for (const refund of coveredRefunds) {
    if (refund.status !== "succeeded") return false;
    if (!refund.taxReversalId || refund.taxReversalId === NOT_RECORDED) return false;
    const legs = refund.taxReversalLegs;
    if (!legs?.length) return false;
    if (sumMinor(legs.map((leg) => BigInt(leg.amountMinor))) !== refund.amountMinor) return false;
    for (const leg of legs) {
      if (!leg.transaction || leg.transaction === NOT_RECORDED) return false;
      if (!leg.reversalId || leg.reversalId === NOT_RECORDED) return false;
      if (leg.needsReconciliation) return false;
      if ((leg as { providerBreakdownVerified?: boolean }).providerBreakdownVerified !== true) return false;
      if (!leg.lines?.length) return false;
      const legTotal = sumMinor(leg.lines.flatMap((line) => [BigInt(line.amountMinor), BigInt(line.taxMinor)]));
      if (legTotal !== BigInt(leg.amountMinor)) return false;
      for (const line of leg.lines) {
        const net = BigInt(line.amountMinor);
        const tax = BigInt(line.taxMinor);
        const prev = actualByRef.get(line.reference);
        actualByRef.set(line.reference, prev
          ? { net: sumMinor([prev.net, net]), tax: sumMinor([prev.tax, tax]) }
          : { net, tax });
      }
    }
  }

  if (actualByRef.size !== expectedByRef.size) return false;
  for (const [ref, expected] of expectedByRef) {
    const actual = actualByRef.get(ref);
    if (!actual || actual.net !== expected.net || actual.tax !== expected.tax) return false;
  }
  return true;
}

/** Evaluates whether the order's tax split is verified by uniform rates or persisted, matching provider per-line reversal transactions. */
export async function assessOrderTaxSplit(tx: Tx, order: OrderRow): Promise<TaxSplitAssessment> {
  const lines = await tx.select().from(orderLines).where(and(eq(orderLines.orgId, order.orgId), eq(orderLines.orderId, order.id)));
  const [checkout] = order.checkoutId
    ? await tx.select({ sale: checkouts.taxTransactionId }).from(checkouts)
      .where(and(eq(checkouts.orgId, order.orgId), eq(checkouts.id, order.checkoutId)))
    : [];
  const activeLines = lines.filter((l) => l.quantity > 0);
  const saleTransactionId = checkout?.sale ?? order.taxTransactionId;
  const providerPerLineReversals = await hasVerifiedProviderPerLineReversals(tx, order, saleTransactionId, activeLines);
  return assessTaxSplit({
    orderTaxMinor: order.taxMinor,
    lines: activeLines.map((l) => ({ netMinor: lineNetMinor(l.unitPriceMinor, l.quantity, l.discountMinor), taxMinor: l.taxMinor })),
    shipping: { netMinor: order.shippingMinor, taxMinor: order.shippingTaxMinor },
    providerPerLineReversals,
  });
}

/** Flags the order when the refund is partial and the order's tax split is not verifiable. Idempotent; leaves a flag that is already there. Runs under the order lock. */
export async function flagUnverifiedTaxSplit(tx: Tx, order: OrderRow, partial: boolean): Promise<void> {
  if (!partial || order.taxMinor <= 0n) return;
  if (order.attentionReason?.split("; ").includes(TAX_SPLIT_FLAG)) return;
  const assessment = await assessOrderTaxSplit(tx, order);
  if (assessment.verified) return;
  await tx.update(orders).set({ attentionReason: order.attentionReason ? `${order.attentionReason}; ${TAX_SPLIT_FLAG}` : TAX_SPLIT_FLAG, updatedAt: sql`now()` })
    .where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id)));
}

/** Re-evaluates the order's tax split flag under the order lock, clearing TAX_SPLIT_FLAG only when verified by committed provider per-line reversals or uniform rates. */
export async function reconcileTaxSplitFlag(tx: Tx, order: OrderRow): Promise<TaxSplitAssessment> {
  const assessment = await assessOrderTaxSplit(tx, order);
  const next = withSegment(order.attentionReason, TAX_SPLIT_FLAG, assessment.verified ? null : TAX_SPLIT_FLAG);
  if (next !== order.attentionReason) {
    await tx.update(orders).set({ attentionReason: next, updatedAt: sql`now()` })
      .where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id)));
  }
  return assessment;
}
