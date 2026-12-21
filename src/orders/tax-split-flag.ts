// The open order flag "tax split not verified at Stripe" (FENCE1; FABLE-XRSYN section 3): set when a partial refund by item is made on a taxed order
// whose tax Stripe cannot be shown to split the same way (mixed rates, or tax no line carries). The flag is one segment of attention_reason.
import { and, eq, sql } from "drizzle-orm";
import type { Tx } from "../db/client.ts";
import { orderLines, orders } from "../db/schema.ts";
import { lineNetMinor, TAX_SPLIT_FLAG, taxSplitVerified } from "../money/tax-split.ts";
import type { OrderRow } from "./common.ts";

/** Flags the order when the refund is partial and the order's tax split is not verifiable. Idempotent; leaves a flag that is already there. Runs under the order lock. */
export async function flagUnverifiedTaxSplit(tx: Tx, order: OrderRow, partial: boolean): Promise<void> {
  if (!partial || order.taxMinor <= 0n) return;
  if (order.attentionReason?.split("; ").includes(TAX_SPLIT_FLAG)) return;
  const lines = await tx.select().from(orderLines).where(and(eq(orderLines.orgId, order.orgId), eq(orderLines.orderId, order.id)));
  const verified = taxSplitVerified({
    orderTaxMinor: order.taxMinor,
    lines: lines.filter((l) => l.quantity > 0).map((l) => ({ netMinor: lineNetMinor(l.unitPriceMinor, l.quantity, l.discountMinor), taxMinor: l.taxMinor })),
    shipping: { netMinor: order.shippingMinor, taxMinor: order.shippingTaxMinor },
  });
  if (verified) return;
  await tx.update(orders).set({ attentionReason: order.attentionReason ? `${order.attentionReason}; ${TAX_SPLIT_FLAG}` : TAX_SPLIT_FLAG, updatedAt: sql`now()` })
    .where(and(eq(orders.orgId, order.orgId), eq(orders.id, order.id)));
}
