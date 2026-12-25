// Stock movements an order's life causes after it was placed (an edit, a fulfilment, a cancellation). Each one updates the level and writes
// the ledger entry in the same transaction, so on_hand and committed always equal the ledger (scripts/check-invariants.sql checks it).
// An entry is unique per (reason, ref_type, ref_id, variant, location): the caller aggregates a variant's quantity before moving it.
import { createHash, randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, notExists, or, sql } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { prepared } from "../db/prepared.ts";
import { fulfillmentOrderMoves, fulfillments, inventoryAdjustments, inventoryLevels, inventoryReservations, locations, orderEdits, refundPlans, returnExchangeLines, variants } from "../db/schema.ts";
import type { OrderLineComponent } from "../db/schema.ts";
import { pgError } from "../checkout/db-errors.ts";
import { locationRank } from "../fulfillment/allocation.ts";
import { notifyBackInStock } from "../inventory/waitlist-notify.ts";

type Reason = (typeof inventoryAdjustments.$inferInsert)["reason"];
const CHECK_VIOLATION = "23514";

/** The per-line references used by RETURN restocks and CANCEL restocks recorded before split allocation. */
export function refundStockMovementId(requestId: string, orderLineId: string): string {
  const hex = createHash("sha256").update(`refund_restock:${requestId}:${orderLineId}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function hasUncommittedCheckoutStock(db: Queryable, orgId: string, orderId: string, checkoutId: string): Promise<boolean> {
  const [missing] = await db.select({ id: inventoryReservations.id }).from(inventoryReservations).where(and(
    eq(inventoryReservations.orgId, orgId), eq(inventoryReservations.checkoutId, checkoutId), eq(inventoryReservations.status, "released"),
    notExists(db.select({ id: inventoryAdjustments.id }).from(inventoryAdjustments).where(and(
      eq(inventoryAdjustments.orgId, orgId), eq(inventoryAdjustments.refType, "order"), eq(inventoryAdjustments.refId, orderId),
      eq(inventoryAdjustments.reason, "order_placed"), eq(inventoryAdjustments.variantId, inventoryReservations.variantId),
      eq(inventoryAdjustments.locationId, inventoryReservations.locationId), eq(inventoryAdjustments.committedDelta, inventoryReservations.quantity),
    ))),
  )).limit(1);
  return missing !== undefined;
}

/**
 * Where an order's stock sits for a variant: the location its placement (or an edit of it) committed it at. When nothing was committed for the
 * variant yet and `forNew` is set, the first location with a level for a variant whose stock is tracked, the default location first. Null
 * when the order holds no stock of the variant: nothing to move.
 */
export async function stockLocation(db: Queryable, orgId: string, orderId: string, variantId: string, forNew = false): Promise<string | null> {
  const [placed] = await db.select({ locationId: inventoryAdjustments.locationId }).from(inventoryAdjustments)
    .where(and(
      eq(inventoryAdjustments.orgId, orgId), eq(inventoryAdjustments.variantId, variantId), eq(inventoryAdjustments.reason, "order_placed"),
      or(
        eq(inventoryAdjustments.refId, orderId),
        inArray(inventoryAdjustments.refId, db.select({ id: orderEdits.id }).from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.orderId, orderId)))),
        inArray(inventoryAdjustments.refId, db.select({ id: returnExchangeLines.id }).from(returnExchangeLines).where(and(eq(returnExchangeLines.orgId, orgId), eq(returnExchangeLines.orderId, orderId)))),
      ),
    )).orderBy(asc(inventoryAdjustments.createdAt)).limit(1);
  if (placed) return placed.locationId;
  if (!forNew) return null;
  const [level] = await db.select({ locationId: inventoryLevels.locationId }).from(inventoryLevels)
    .innerJoin(variants, and(eq(variants.orgId, inventoryLevels.orgId), eq(variants.id, inventoryLevels.variantId)))
    .innerJoin(locations, and(eq(locations.orgId, inventoryLevels.orgId), eq(locations.id, inventoryLevels.locationId)))
    .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(variants.inventoryTracked, true), eq(locations.active, true)))
    .orderBy(sql`${locations.isDefault} desc`, asc(inventoryLevels.locationId)).limit(1);
  return level?.locationId ?? null;
}

/**
 * Where an order's stock sits when checkout filled it from more than one location (REV-02): what the order still holds committed, from the
 * ledger, per location. Placement, edits, shipments and refund releases add up to what is left.
 */
/** The `refund_line` references of the CANCEL refunds that already let go of units the order held: what they released leaves its commitments. */
const restockedPlans = prepared<[orgId: string, orderId: string], Pick<typeof refundPlans.$inferSelect, "requestId" | "restockPlan">>("order_restocked_refund_plans", sql`
  select request_id as "requestId", restock_plan as "restockPlan" from base.cm__refund_plans where org_id = $1 and order_id = $2 and restocked = true`);

export async function cancelReleaseIds(db: Queryable, orgId: string, orderId: string): Promise<string[]> {
  const plans = await restockedPlans(db, orgId, orderId);
  return plans.flatMap(({ requestId, restockPlan }) => restockPlan.some((line) => line.restockType === "CANCEL")
    ? [requestId, ...restockPlan.filter((line) => line.restockType === "CANCEL").map((line) => refundStockMovementId(requestId, line.orderLineId))]
    : []);
}

async function openCommitments(db: Queryable, orgId: string, orderId: string, variantId: string): Promise<{ locationId: string; quantity: number }[]> {
  const releases = await cancelReleaseIds(db, orgId, orderId);
  const sum = sql<string>`sum(${inventoryAdjustments.committedDelta})`;
  const rows = await db.select({ locationId: inventoryAdjustments.locationId, quantity: sum }).from(inventoryAdjustments)
    .innerJoin(locations, and(eq(locations.orgId, inventoryAdjustments.orgId), eq(locations.id, inventoryAdjustments.locationId)))
    .where(and(
      eq(inventoryAdjustments.orgId, orgId), eq(inventoryAdjustments.variantId, variantId),
      or(
        eq(inventoryAdjustments.refId, orderId),
        inArray(inventoryAdjustments.refId, db.select({ id: orderEdits.id }).from(orderEdits).where(and(eq(orderEdits.orgId, orgId), eq(orderEdits.orderId, orderId)))),
        inArray(inventoryAdjustments.refId, db.select({ id: fulfillments.id }).from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.orderId, orderId)))),
        inArray(inventoryAdjustments.refId, db.select({ id: fulfillmentOrderMoves.id }).from(fulfillmentOrderMoves).where(and(eq(fulfillmentOrderMoves.orgId, orgId), eq(fulfillmentOrderMoves.orderId, orderId)))),
        inArray(inventoryAdjustments.refId, db.select({ id: returnExchangeLines.id }).from(returnExchangeLines).where(and(eq(returnExchangeLines.orgId, orgId), eq(returnExchangeLines.orderId, orderId)))),
        releases.length ? and(eq(inventoryAdjustments.refType, "refund_line"), inArray(inventoryAdjustments.refId, releases)) : undefined,
      ),
    )).groupBy(inventoryAdjustments.locationId, locations.id, locations.fulfillmentPriority, locations.isDefault)
    .having(sql`${sum} > 0`)
    .orderBy(sql`min(${inventoryAdjustments.createdAt})`, ...locationRank);
  return rows.map((r) => ({ locationId: r.locationId, quantity: Number(r.quantity) }));
}

/** Splits `quantity` over the places an order holds stock at, in the order given. `left` is what those commitments do not cover. */
function splitOver(open: { locationId: string; quantity: number }[], quantity: number): { covered: { locationId: string; quantity: number }[]; left: number } {
  const covered: { locationId: string; quantity: number }[] = [];
  let left = quantity;
  for (const place of open) {
    const take = Math.min(left, place.quantity);
    if (take > 0) covered.push({ locationId: place.locationId, quantity: take });
    left -= take;
  }
  return { covered, left };
}

/**
 * Splits `quantity` of a variant over the locations the order still holds it at, oldest placement first. What the order's commitments do not
 * cover goes to the first place (or, with nothing committed, the placement location): the level then refuses it in words, as before. Empty when
 * the order holds no stock of the variant. This releases commitments (a cancellation, an edit); a fulfilment ships with takeForFulfillment.
 */
export async function takeFromOrder(db: Queryable, orgId: string, orderId: string, variantId: string, quantity: number, requireCommitted = false): Promise<{ locationId: string; quantity: number }[]> {
  const open = await openCommitments(db, orgId, orderId, variantId);
  const { covered: out, left } = splitOver(open, quantity);
  if (left > 0) {
    const first = out[0]?.locationId ?? open[0]?.locationId ?? await stockLocation(db, orgId, orderId, variantId);
    if (!first) return out;
    if (requireCommitted) throw new WriteError(409, `not enough stock committed to this order for variant ${variantId}`);
    const at = out.find((o) => o.locationId === first);
    if (at) at.quantity += left; else out.push({ locationId: first, quantity: left });
  }
  return out;
}

export type Move = { variantId: string; locationId: string; onHand?: number; committed?: number; reason: Reason; refType: string; refId: string };

/** Applies one movement. A level that cannot take it (no stock to commit) is a 409 in words, not the database's. */
export async function move(tx: Tx, orgId: string, m: Move): Promise<void> {
  const onHand = m.onHand ?? 0;
  const committed = m.committed ?? 0;
  if (!onHand && !committed) return;
  try {
    await tx.transaction(async (sp) => {
      const updated = await sp.update(inventoryLevels).set({
        onHand: sql`${inventoryLevels.onHand} + ${onHand}`, committed: sql`${inventoryLevels.committed} + ${committed}`, version: sql`${inventoryLevels.version} + 1`,
      }).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, m.variantId), eq(inventoryLevels.locationId, m.locationId))).returning({ variantId: inventoryLevels.variantId });
      if (!updated.length) throw new WriteError(409, `there is no stock record for variant ${m.variantId} at that location`);
      await sp.insert(inventoryAdjustments).values({ orgId, id: randomUUIDv7(), variantId: m.variantId, locationId: m.locationId, onHandDelta: onHand, committedDelta: committed, reason: m.reason, refType: m.refType, refId: m.refId });
    });
    // Only a movement that raises the sellable quantity (less committed, or more on hand) can end a stock-out; fulfilment lowers both and changes nothing.
    if (onHand - committed > 0) await notifyBackInStock(tx, orgId, [{ variantId: m.variantId, locationId: m.locationId, delta: onHand - committed }]);
  } catch (error) {
    if (pgError(error)?.code === CHECK_VIOLATION) throw new WriteError(409, `not enough stock for variant ${m.variantId}`);
    throw error;
  }
}

export type ShipmentTake = {
  fulfillmentId: string; /** Where the fulfilment ships from. */ locationId: string; variantId: string; quantity: number;
  /** What the order still holds committed of the variant, per place, in the order to take it (src/fulfillment/orders.ts heldRanked, moves included). */
  open: { locationId: string; quantity: number }[];
  /** The line's name, for the refusal. */ title: string;
};

/**
 * Takes a fulfilment's units of one variant out of stock, whatever the route that made the fulfilment. What the order still holds committed leaves
 * `committed` and `on_hand` together, at the place it was committed. What no commitment covers (a late payment found the stock sold, a renewal could
 * not commit it) leaves `on_hand` only, at the fulfilment's location: the level refuses it in words unless it allows overselling, where on hand goes
 * negative. A variant whose stock is not tracked holds none (the answer says whether it was tracked, for the fulfilment's record of it). One ledger entry per place: the ledger allows one per (reason, fulfilment, variant, location).
 */
export async function takeForFulfillment(tx: Tx, orgId: string, s: ShipmentTake): Promise<{ tracked: boolean }> {
  const { covered, left } = splitOver(s.open, s.quantity);
  const places = new Map(covered.map((c) => [c.locationId, { onHand: -c.quantity, committed: -c.quantity }]));
  const [variant] = await tx.select({ tracked: variants.inventoryTracked }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, s.variantId)));
  const tracked = Boolean(variant?.tracked);
  const uncovered = tracked ? left : 0;
  if (uncovered > 0) {
    const at = places.get(s.locationId) ?? { onHand: 0, committed: 0 };
    at.onHand -= uncovered;
    places.set(s.locationId, at);
  }
  for (const [locationId, delta] of places) {
    try {
      await move(tx, orgId, { variantId: s.variantId, locationId, ...delta, reason: "order_fulfilled", refType: "fulfillment", refId: s.fulfillmentId });
    } catch (error) {
      if (!(error instanceof WriteError) || error.status !== 409 || uncovered === 0 || locationId !== s.locationId) throw error;
      const [level] = await tx.select({ onHand: inventoryLevels.onHand, committed: inventoryLevels.committed, reserved: inventoryLevels.reserved }).from(inventoryLevels)
        .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, s.variantId), eq(inventoryLevels.locationId, locationId)));
      const [place] = await tx.select({ name: locations.name }).from(locations).where(and(eq(locations.orgId, orgId), eq(locations.id, locationId)));
      const have = level ? `${Math.max(0, level.onHand - level.committed - level.reserved)} available` : "no stock record";
      throw new WriteError(409, `Not enough stock to ship "${s.title}": ${uncovered} not reserved for this order are needed from ${place?.name ?? "that location"}, which has ${have}. Restock it, or ship from another location.`);
    }
  }
  return { tracked };
}

/**
 * Adds up the stock quantities per variant, so the ledger gets one entry each. Lines without a variant (custom items) hold no stock. A bundle line
 * (`components` set, db/0023) holds its parts' stock, never its own: quantity times each tracked part's quantity.
 */
export function perVariant(items: { variantId: string | null; quantity: number; components?: OrderLineComponent[] }[]): Map<string, number> {
  const out = new Map<string, number>();
  const add = (variantId: string, quantity: number) => { if (quantity !== 0) out.set(variantId, (out.get(variantId) ?? 0) + quantity); };
  for (const i of items) {
    if (i.components?.length) for (const part of i.components) { if (part.tracked) add(part.variantId, i.quantity * part.quantity); }
    else if (i.variantId) add(i.variantId, i.quantity);
  }
  for (const [variantId, quantity] of out) if (quantity === 0) out.delete(variantId);
  return out;
}
