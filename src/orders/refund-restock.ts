// Restock execution for line-item refunds (CANCEL committed release and RETURN on-hand restock).
// Shared between src/orders/refund.ts (synchronous gift-card/Stripe refunds) and src/checkout/orders.ts
// (when an async pending Stripe refund settles to succeeded via webhook).
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { lockVariantUnderProduct, touchProduct } from "../admin/variants.ts";
import type { Queryable, Tx } from "../db/client.ts";
import {
  inventoryLevels, locations, orderLines, orders, refundPlans, refunds, variants,
} from "../db/schema.ts";
import type { RefundRestockEntry } from "../db/schema.ts";
import { heldRanked, orderedOf, readSnapshot, unitsReleasedAt } from "../fulfillment/orders.ts";
import type { Snapshot } from "../fulfillment/orders.ts";
import { logger } from "../ops/log.ts";
import type { PaymentProviderId } from "../payments/port.ts";
import { refreshFulfillmentState } from "./state.ts";
import { move, perVariant, refundStockMovementId, stockLocation } from "./stock.ts";

type OrderRow = typeof orders.$inferSelect;

export async function activeDefaultLocationId(db: Queryable, orgId: string): Promise<string | null> {
  const [loc] = await db.select({ id: locations.id }).from(locations)
    .where(and(eq(locations.orgId, orgId), eq(locations.active, true)))
    .orderBy(sql`${locations.isDefault} desc`, asc(locations.id)).limit(1);
  return loc?.id ?? null;
}

function neededAfterRefund(s: Snapshot): Map<string, Map<string, number>> {
  const locOf = new Map(s.fos.map((fo) => [fo.id, fo.locationId]));
  const assignedByLine = new Map<string, Map<string, number>>();
  const shippedByLine = new Map<string, Map<string, number>>();
  const bump = (map: Map<string, Map<string, number>>, key: string, loc: string, qty: number) => {
    const byLoc = map.get(key) ?? new Map<string, number>();
    byLoc.set(loc, (byLoc.get(loc) ?? 0) + qty);
    map.set(key, byLoc);
  };
  for (const [foId, lines] of s.assigned) {
    const loc = locOf.get(foId);
    if (!loc) continue;
    for (const [lineId, qty] of lines) bump(assignedByLine, lineId, loc, qty);
  }
  for (const [foId, lines] of s.shipped) {
    const loc = locOf.get(foId);
    if (!loc) continue;
    for (const [lineId, qty] of lines) bump(shippedByLine, lineId, loc, qty);
  }
  const needed = new Map<string, Map<string, number>>();
  const orphan = s.shipped.get("");
  for (const line of s.lines) {
    const byLoc = assignedByLine.get(line.id);
    if (!byLoc) continue;
    const have = [...byLoc.values()].reduce((a, b) => a + b, 0);
    const target = Math.max(0, orderedOf(line) - (orphan?.get(line.id) ?? 0));
    const cuts = have > target ? unitsReleasedAt(s, line.id, have - target) : new Map<string, number>();
    for (const [loc, qty] of byLoc) {
      const rem = Math.max(0, qty - (shippedByLine.get(line.id)?.get(loc) ?? 0) - (cuts.get(loc) ?? 0));
      if (rem <= 0) continue;
      for (const [variantId, units] of perVariant([{ variantId: line.variantId, quantity: rem, components: line.components }])) {
        bump(needed, variantId, loc, units);
      }
    }
  }
  return needed;
}

/**
 * Executes CANCEL and RETURN stock restocks inside the caller's transaction (caller holds the order row lock).
 * Bundle lines expand to their tracked component variants only; untracked and custom items skip stock movement cleanly.
 */
export async function executeRestockInTx(
  tx: Tx,
  orgId: string,
  order: OrderRow,
  requestId: string,
  planEntries: RefundRestockEntry[],
  now: Date = new Date(),
): Promise<OrderRow> {
  if (!planEntries.length) return order;
  const lineIds = [...new Set(planEntries.map((e) => e.orderLineId))];
  const orderLineRows = await tx.select().from(orderLines).where(and(
    eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id), inArray(orderLines.id, lineIds),
  ));
  const lineById = new Map(orderLineRows.map((l) => [l.id, l]));

  const cancelByVariant = new Map<string, number>();
  const returnRawMoves: { orderLineId: string; variantId: string; units: number; locationId: string | null }[] = [];
  let hasCancel = false;

  for (const entry of planEntries) {
    const line = lineById.get(entry.orderLineId);
    if (!line) continue;
    const parts = line.components.length > 0
      ? line.components.filter((c) => c.tracked).map((c) => ({ variantId: c.variantId, units: entry.quantity * c.quantity }))
      : line.variantId ? [{ variantId: line.variantId, units: entry.quantity }] : [];
    if (entry.restockType === "CANCEL") {
      hasCancel = true;
      for (const p of parts) cancelByVariant.set(p.variantId, (cancelByVariant.get(p.variantId) ?? 0) + p.units);
    } else if (entry.restockType === "RETURN") {
      for (const p of parts) returnRawMoves.push({ orderLineId: entry.orderLineId, variantId: p.variantId, units: p.units, locationId: entry.locationId });
    }
  }

  // One lock order for both kinds of movement, the one setStock and returns use: products, then variants, then stock levels, each sorted. Two
  // refunds that cancel and return the same variants the other way round then queue behind each other instead of deadlocking.
  // Release CANCEL commitments from the locations cut by syncFulfillmentOrders (lowest-ranked first), matching edit-stock.ts.
  const cancels: { variantId: string; locationId: string; quantity: number }[] = [];
  if (cancelByVariant.size) {
    const snapshot = await readSnapshot(tx, order);
    const held = await heldRanked(tx, orgId, order.id);
    const needed = neededAfterRefund(snapshot);
    for (const [variantId, units] of [...cancelByVariant].sort(([a], [b]) => a.localeCompare(b))) {
      const entries = (held.get(variantId) ?? []).map((e) => ({ ...e })).reverse();
      const taken = new Map<string, number>();
      let remaining = units;
      const take = (entry: { locationId: string; quantity: number }, limit: number) => {
        const qty = Math.min(remaining, entry.quantity, limit);
        if (qty <= 0) return;
        entry.quantity -= qty;
        remaining -= qty;
        taken.set(entry.locationId, (taken.get(entry.locationId) ?? 0) + qty);
      };
      for (const entry of entries) {
        const surplus = Math.max(0, entry.quantity - (needed.get(variantId)?.get(entry.locationId) ?? 0));
        take(entry, surplus);
      }
      for (const entry of entries) take(entry, entry.quantity);
      if (remaining > 0) {
        const hasStock = entries.length > 0 || (await stockLocation(tx, orgId, order.id, variantId)) !== null;
        if (hasStock) throw new WriteError(409, `not enough stock committed to this order for variant ${variantId}`);
      }
      for (const [locationId, quantity] of [...taken].sort(([a], [b]) => a.localeCompare(b))) {
        cancels.push({ variantId, locationId, quantity });
      }
    }
  }
  const touchedIds = [...new Set([...cancels.map((m) => m.variantId), ...returnRawMoves.map((m) => m.variantId)])];
  const variantMeta = touchedIds.length
    ? await tx.select({ id: variants.id, productId: variants.productId, inventoryTracked: variants.inventoryTracked })
      .from(variants).where(and(eq(variants.orgId, orgId), inArray(variants.id, touchedIds)))
    : [];
  const metaById = new Map(variantMeta.map((v) => [v.id, v]));
  const fallbackLoc = returnRawMoves.some((m) => m.locationId === null) ? await activeDefaultLocationId(tx, orgId) : null;
  const returns = returnRawMoves
    .filter((m) => metaById.get(m.variantId)?.inventoryTracked && (m.locationId ?? fallbackLoc))
    .map((m) => ({ ...m, locationId: (m.locationId ?? fallbackLoc)!, productId: metaById.get(m.variantId)!.productId }));

  const lockedVariants = new Map<string, Awaited<ReturnType<typeof lockVariantUnderProduct>>>();
  for (const v of [...variantMeta].sort((a, b) => a.productId.localeCompare(b.productId) || a.id.localeCompare(b.id))) {
    if (cancels.some((m) => m.variantId === v.id) || returns.some((m) => m.variantId === v.id)) lockedVariants.set(v.id, await lockVariantUnderProduct(tx, orgId, v.id));
  }
  for (const m of returns) {
    const variant = lockedVariants.get(m.variantId)!;
    await tx.insert(inventoryLevels).values({ orgId, variantId: m.variantId, locationId: m.locationId, allowOversell: variant.inventoryPolicy === "continue" }).onConflictDoNothing();
  }
  const levelKeys = [...new Set([...cancels, ...returns].map((m) => `${m.variantId}|${m.locationId}`))].sort();
  for (const key of levelKeys) {
    const [variantId, locationId] = key.split("|");
    await tx.select({ variantId: inventoryLevels.variantId }).from(inventoryLevels)
      .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, locationId))).for("no key update");
  }

  // Each warehouse releases the units that this order still holds there.
  for (const m of cancels) {
    await move(tx, orgId, {
      variantId: m.variantId, locationId: m.locationId, committed: -m.quantity,
      reason: "order_cancelled", refType: "refund_line", refId: requestId,
    });
  }

  // RETURN restock: add fulfilled units back onto on_hand at the target location.
  returns.sort((a, b) => a.productId.localeCompare(b.productId) || a.variantId.localeCompare(b.variantId) || a.orderLineId.localeCompare(b.orderLineId));
  const touched = new Set<string>();
  for (const m of returns) {
    const variant = lockedVariants.get(m.variantId)!;
    // The shared stock ledger (stock.ts move), as LOOP1's restock used: the level and its adjustment row change together.
    await move(tx, orgId, {
      variantId: m.variantId, locationId: m.locationId, onHand: m.units,
      reason: "restock", refType: "refund_line", refId: refundStockMovementId(requestId, m.orderLineId),
    });
    await tx.update(variants).set({ version: sql`${variants.version} + 1` }).where(and(eq(variants.orgId, orgId), eq(variants.id, m.variantId)));
    touched.add(variant.productId);
  }
  for (const productId of [...touched].sort()) await touchProduct(tx, orgId, productId);

  if (hasCancel) {
    const [freshOrder] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
    if (freshOrder) return refreshFulfillmentState(tx, freshOrder, now);
  }
  return order;
}

const GATEWAY_TENDERS: ReadonlySet<string> = new Set<PaymentProviderId>([
  "stripe", "braintree", "paypal", "adyen", "nmi", "authorizenet",
]);

/**
 * Idempotently executes a refund plan's pending restock inside the caller's transaction, once every payment-gateway leg of the plan has succeeded.
 * `refundId` is any leg's cm__refunds id: leg 0 is the request id, a later leg's id is named in the plan's allocation.
 * Caller holds the order row lock; this locks refundPlans next (matching commitPlan's lock order).
 */
export async function applyPendingRestockInTx(
  tx: Tx,
  orgId: string,
  order: OrderRow,
  refundId: string,
  now: Date = new Date(),
): Promise<OrderRow> {
  const [plan] = await tx.select().from(refundPlans).where(and(eq(refundPlans.orgId, orgId), or(
    eq(refundPlans.requestId, refundId), sql`${refundPlans.result}->'allocation' @> ${JSON.stringify([{ refundId }])}::jsonb`,
  ))).for("update");
  if (!plan || plan.restocked) return order;
  const legIds = ((plan.result.allocation ?? []) as { tender: string; refundId?: string }[])
    .filter((a) => GATEWAY_TENDERS.has(a.tender)).map((a) => a.refundId ?? plan.requestId);
  if (legIds.length) {
    const legs = await tx.select({ status: refunds.status }).from(refunds).where(and(eq(refunds.orgId, orgId), inArray(refunds.id, legIds)));
    if (legs.length !== legIds.length || legs.some((l) => l.status !== "succeeded")) return order;
  }
  const reason = `Refund ${plan.requestId} succeeded. Its restock needs attention.`;
  try {
    return await tx.transaction(async (sp) => {
      const after = await executeRestockInTx(sp, orgId, order, plan.requestId, plan.restockPlan, now);
      await sp.update(refundPlans).set({ restocked: true }).where(and(eq(refundPlans.orgId, orgId), eq(refundPlans.requestId, plan.requestId)));
      if (!after.attentionReason?.split("; ").includes(reason)) return after;
      const [cleared] = await sp.update(orders).set({
        attentionReason: after.attentionReason.split("; ").filter((part) => part !== reason).join("; ") || null,
        updatedAt: now, version: sql`${orders.version} + 1`,
      }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).returning();
      return cleared;
    });
  } catch (error) {
    logger.error("refund.restock_failed", error, { orgId, orderId: order.id, requestId: plan.requestId });
    if (order.attentionReason?.split("; ").includes(reason)) return order;
    const [flagged] = await tx.update(orders).set({
      attentionReason: order.attentionReason ? `${order.attentionReason}; ${reason}` : reason,
      updatedAt: now, version: sql`${orders.version} + 1`,
    }).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id))).returning();
    return flagged;
  }
}
