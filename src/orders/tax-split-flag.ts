// The open order flag "tax split not verified at Stripe" (FENCE1; FABLE-XRSYN section 3): set when a partial refund by item is made on a taxed order
// whose tax Stripe cannot be shown to split the same way (mixed rates, or tax no line carries). The flag is one segment of attention_reason.
import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { checkouts, orderLines, orders } from "../db/schema.ts";
import { saleKeptByStripe } from "../checkout/refund-tax-plan.ts";
import { assessTaxSplit, lineNetMinor, TAX_SPLIT_FLAG } from "../money/tax-split.ts";
import type { OrderRow } from "./common.ts";

/** Flags the order when the refund is partial and the order's tax split is not verifiable. Idempotent; leaves a flag that is already there. Runs under the order lock. */
export async function flagUnverifiedTaxSplit(tx: Tx, order: OrderRow, partial: boolean): Promise<void> {
  if (!partial || order.taxMinor <= 0n) return;
  if (order.attentionReason?.split("; ").includes(TAX_SPLIT_FLAG)) return;
  const lines = await tx.select().from(orderLines).where(and(eq(orderLines.orgId, order.orgId), eq(orderLines.orderId, order.id)));
  const [checkout] = order.checkoutId
    ? await tx.select({ sale: checkouts.taxTransactionId, calc: checkouts.taxCalculationId }).from(checkouts)
      .where(and(eq(checkouts.orgId, order.orgId), eq(checkouts.id, order.checkoutId)))
    : [];
  const activeLines = lines.filter((l) => l.quantity > 0);
  const keptByStripe = saleKeptByStripe(checkout?.sale ?? order.taxTransactionId, checkout?.calc ?? order.taxCalculationId);
  const providerPerLineReversals = !keptByStripe && activeLines.length > 0 && activeLines.every((l) => Boolean(l.taxReference));
  const assessment = assessTaxSplit({
    orderTaxMinor: order.taxMinor,
    lines: activeLines.map((l) => ({ netMinor: lineNetMinor(l.unitPriceMinor, l.quantity, l.discountMinor), taxMinor: l.taxMinor })),
    shipping: { netMinor: order.shippingMinor, taxMinor: order.shippingTaxMinor },
    providerPerLineReversals,
  });
  if (assessment.verified) return;
  await tx.update(orders).set({ attentionReason: order.attentionReason ? `${order.attentionReason}; ${TAX_SPLIT_FLAG}` : TAX_SPLIT_FLAG, updatedAt: sql`now()` })
    .where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id)));
}
