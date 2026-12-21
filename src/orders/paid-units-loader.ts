// The reads behind orders/paid-units.ts: an order's edits, the refunds that paid a cut's credit out, and the units refunded by line. Thin on purpose: the facts go to the pure
// functions, which hold every rule. The order money ledger (wave3/design/LEDGER-DESIGN.md) replaces this file.
import { and, eq, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { govRequests, orderEdits, refundLines, refundPlans, refunds } from "../db/schema.ts";
import type { OrderRow } from "./common.ts";
import { absorbCuts, absorbedByRefund, absorbedOf, absorbRoomMinor, derivePaidLine, liveEdits, owedUnitsOf } from "./paid-units.ts";
import type { CutAbsorption } from "./paid-units.ts";
import type { EditFact, PaidLine } from "./paid-units.ts";
import { liveDirectRefundLines } from "./return-refund-balance.ts";
import type { OrderLineRow } from "./state.ts";

async function editsOf(db: Queryable, orgId: string, orderId: string): Promise<EditFact[]> {
  return db.select({ id: orderEdits.id, priceDifferenceMinor: orderEdits.priceDifferenceMinor, paidMinor: orderEdits.paidMinor, changes: orderEdits.changes, createdAt: orderEdits.createdAt })
    .from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.orderId, orderId)));
}

/**
 * What the order's refunds of an amount (no lines, not a return's) paid back, less their shipping and tax: the refunds that pay a cut's credit out. A refund by line or
 * by return is the customer's units going back, which a cut can absorb, not a credit.
 */
async function plainRefundedMinor(db: Queryable, orgId: string, orderId: string): Promise<bigint> {
  const [row] = await db.select({ n: sql<string>`coalesce(sum(${refunds.amountMinor} - ${refunds.shippingMinor} - ${refunds.taxMinor}), 0)::text` }).from(refunds)
    .where(and(eq(refunds.orgId, orgId), eq(refunds.orderId, orderId), sql`${refunds.status} in ('succeeded', 'pending')`,
      sql`not exists (select 1 from ${refundLines} l where l.org_id = ${refunds.orgId} and l.refund_id = ${refunds.id})`,
      sql`not exists (select 1 from ${govRequests} g where g.org_id = ${refunds.orgId} and g.id = ${refunds.id} and g.params ? 'returnId')`,
      sql`not exists (select 1 from ${refundPlans} p, jsonb_array_elements(coalesce(p.result -> 'allocation', '[]'::jsonb)) a
        where p.org_id = ${refunds.orgId} and p.order_id = ${refunds.orderId} and a ->> 'refundId' = ${refunds.id}::text)`));
  return BigInt(row.n);
}

export type PaidUnits = {
  /** Units of each line in a raise that is not paid for: the line is not refundable, by line or by return, until it is paid. */
  owed: Map<string, number>;
  /** Units a cut took off each line that live refunds by line had already paid back. */
  absorbed: Map<string, number>;
};

/** What the order's edits say about each line's paid units, with the refunds that are live now. Reads only; the caller holds the order's lock when it writes. */
export async function paidUnits(db: Queryable, order: Pick<OrderRow, "orgId" | "id" | "manualPaidEditMinor" | "refundedMinor">): Promise<PaidUnits> {
  const edits = liveEdits(await editsOf(db, order.orgId, order.id), await liveDirectRefundLines(db, order.orgId, order.id));
  const hasCut = order.refundedMinor > 0n && edits.some((e) => e.priceDifferenceMinor < 0n);
  return { owed: owedUnitsOf(order.manualPaidEditMinor, edits, hasCut ? await plainRefundedMinor(db, order.orgId, order.id) : 0n), absorbed: absorbedOf(edits) };
}

/** The refunds by line each cut of an edit takes units off (paid-units.ts absorbCuts). Called under the order's lock, before the edit is written. */
export async function absorbedByCuts(db: Queryable, order: OrderRow, cuts: { lineId: string; cutUnits: number; cutMinor: bigint }[]): Promise<Map<string, CutAbsorption[]>> {
  if (!cuts.length) return new Map();
  const live = await liveDirectRefundLines(db, order.orgId, order.id);
  const edits = liveEdits(await editsOf(db, order.orgId, order.id), live);
  return absorbCuts(cuts, live, absorbedByRefund(edits), absorbRoomMinor(order, edits.map((e) => e.priceDifferenceMinor)));
}

/**
 * One order line's paid units, from its row, what the order's edits say (`paidUnits`) and the units and cash already refunded or claimed on it (paid-units.ts derivePaidLine).
 * The tax is what the line holds at its units now: `editedTaxMinor` when an edit or the historical recovery set it (returns/store.ts lineValue), else the tax it was sold with.
 * A line an edit took to 0 units is valued as sold (derivePaidLine), so it keeps the tax it was sold with.
 */
export function paidLineOf(line: OrderLineRow, edits: PaidUnits, counts: { unitsRefunded: number; unitsClaimed?: number; cashRefundedMinor?: bigint }): PaidLine {
  const taxMinor = line.editedQuantity === 0 ? line.taxMinor : line.editedTaxMinor ?? line.taxMinor;
  return derivePaidLine({
    sale: { units: line.quantity, unitPriceMinor: line.unitPriceMinor, discountMinor: line.discountMinor, taxMinor },
    editChanges: { unitsNow: line.editedQuantity, editDiscountMinor: line.editDiscountMinor, absorbedUnits: edits.absorbed.get(line.id) ?? 0 },
    owedUnits: edits.owed.get(line.id) ?? 0,
    unitsRefunded: counts.unitsRefunded, unitsClaimed: counts.unitsClaimed ?? 0, cashRefundedMinor: counts.cashRefundedMinor ?? 0n,
  });
}
