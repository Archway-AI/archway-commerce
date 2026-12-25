// fulfillmentOrderMove: hand a fulfilment order, or some of its lines, to another location.
//
// Shopify's semantics (https://shopify.dev/docs/api/admin-graphql/latest/mutations/fulfillmentOrderMove): lines that have shipped stay where they
// are; the units still to ship go to the new location; the committed stock goes with them (taken off the old location's level, put on the new one's).
// The move is refused when the new location cannot take the stock. Archway's one departure is `force`: the merchant says the stock is there, and the
// new location's on-hand is raised by the shortfall with a `correction` ledger entry (docs/fulfillment-depth.md).
// The other departure: when the order already has a fulfilment order at the new location, the lines are merged into it instead of making a new one,
// because an order has one fulfilment order per location (db/0605).
import { randomUUIDv7 } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { fulfillmentOrderLines, fulfillmentOrderMoves, fulfillmentOrders, inventoryLevels, locations, variants } from "../db/schema.ts";
import { array, bool, int, obj, queueEvent, uuidOf } from "../orders/common.ts";
import { move as moveStock, perVariant } from "../orders/stock.ts";
import { foLineStates, foScope, fulfillmentOrderPayload, heldRanked, insertFulfillmentOrder, readSnapshot, sameScope, syncFulfillmentOrders } from "./orders.ts";
import type { FoRow, Snapshot } from "./orders.ts";
import { lockFulfillmentOrder } from "./holds.ts";

/** Request statuses that pin a fulfilment order where it is: submitted (waiting on the service), accepted (the service is fulfilling it), a cancellation requested (waiting on the service) or rejected (the service keeps it). */
const PINNED_REQUESTS: ReadonlySet<string> = new Set(["submitted", "accepted", "cancellation_requested", "cancellation_rejected"]);

export type MoveInput = { newLocationId: string; lines?: { orderLineId: string; quantity: number }[]; force: boolean };

/** Shopify's arguments: `newLocationId`, `fulfillmentOrderLineItems: [{id, quantity}]` (id is the order line's), plus our `force`. */
export function moveInput(raw: unknown): MoveInput {
  const input = obj(raw, "body");
  const lines = input.fulfillmentOrderLineItems === undefined ? undefined : array(input.fulfillmentOrderLineItems, "fulfillmentOrderLineItems", 100).map((l, i) => {
    const item = obj(l, `fulfillmentOrderLineItems[${i}]`);
    return { orderLineId: uuidOf(item.id, `fulfillmentOrderLineItems[${i}].id`), quantity: int(item.quantity, `fulfillmentOrderLineItems[${i}].quantity`, 1) };
  });
  if (lines && new Set(lines.map((l) => l.orderLineId)).size !== lines.length) {
    throw new UserError(400, "fulfillmentOrderLineItems names a line twice", { field: "fulfillmentOrderLineItems", code: "DUPLICATED_FULFILLMENT_ORDER_LINE_ITEMS" });
  }
  return { newLocationId: uuidOf(input.newLocationId, "newLocationId"), lines, force: bool(input.force, "force") ?? false };
}

export type Moved = { original: FoRow; moved: FoRow; remaining: FoRow | null; snapshot: Snapshot; forced: boolean };

export async function moveFulfillmentOrder(tx: Tx, orgId: string, foId: string, input: MoveInput, by: string, now: Date): Promise<Moved> {
  const { order, fo: at } = await lockFulfillmentOrder(tx, orgId, foId);
  await syncFulfillmentOrders(tx, order, now);
  let s = await readSnapshot(tx, order);
  const fo = s.fos.find((f) => f.id === at.id)!;
  if (fo.status === "closed" || fo.status === "cancelled") throw new UserError(409, `the fulfilment order is ${fo.status}`, { field: "id", code: "INVALID" });
  if (fo.status === "on_hold") throw new UserError(409, "the fulfilment order is on hold: release the hold before moving it", { field: "id", code: "INVALID" });
  // A fulfilment request the service has not answered, or has accepted, keeps the fulfilment order at the service (src/fulfillment/services.ts).
  if (PINNED_REQUESTS.has(fo.requestStatus)) {
    throw new UserError(409, `the fulfilment order's request to its fulfilment service is ${fo.requestStatus}: it must be rejected, or its cancellation accepted, before the fulfilment order moves`, { field: "id", code: "INVALID_REQUEST_STATUS" });
  }
  if (input.newLocationId === fo.locationId) throw new UserError(400, "the fulfilment order is already at that location", { field: "newLocationId", code: "INVALID" });
  const [dest] = await tx.select().from(locations).where(and(eq(locations.orgId, orgId), eq(locations.id, input.newLocationId)));
  if (!dest) throw new UserError(404, "that location does not exist", { field: "newLocationId", code: "NOT_FOUND" });
  if (!dest.active) throw new UserError(409, `${dest.name} is deactivated`, { field: "newLocationId", code: "INVALID" });
  if (!dest.fulfillsOnlineOrders) throw new UserError(409, `${dest.name} does not fulfil online orders`, { field: "newLocationId", code: "INVALID" });

  // The lines join the fulfilment order the order already has at the new location. One that is held or scheduled would silently stop them shipping.
  const joined = s.fos.find((f) => f.locationId === dest.id && sameScope(foScope(f), foScope(fo)) && f.status !== "closed" && f.status !== "cancelled");
  if (joined?.status === "on_hold") throw new UserError(409, `the order's fulfilment order at ${dest.name} is on hold: release the hold before moving more into it`, { field: "newLocationId", code: "INVALID" });
  if (joined && PINNED_REQUESTS.has(joined.requestStatus)) {
    throw new UserError(409, `the order's fulfilment order at ${dest.name} has a ${joined.requestStatus} request to its fulfilment service: nothing more moves into it`, { field: "newLocationId", code: "INVALID_REQUEST_STATUS" });
  }
  if (joined?.status === "scheduled") throw new UserError(409, `the order's fulfilment order at ${dest.name} is scheduled for later: reschedule it to now before moving more into it`, { field: "newLocationId", code: "INVALID" });
  // Scheduled units keep their date wherever they go. Joining a fulfilment order that can ship now would let them ship early.
  const scheduledFor = fo.status === "scheduled" ? fo.fulfillAt : null;
  if (scheduledFor && joined) throw new UserError(409, `the fulfilment order is scheduled for later and the order's fulfilment order at ${dest.name} is not: reschedule one of them first`, { field: "newLocationId", code: "INVALID" });

  const states = foLineStates(s, fo.id).filter((l) => l.remaining > 0);
  const chosen = input.lines
    ? input.lines.map((l, i) => {
      const st = states.find((x) => x.line.id === l.orderLineId);
      if (!st) throw new UserError(400, `order line ${l.orderLineId} has nothing left to ship in this fulfilment order`, { field: `fulfillmentOrderLineItems[${i}].id`, code: "INVALID_LINE_ITEM_QUANTITY" });
      if (l.quantity > st.remaining) throw new UserError(400, `only ${st.remaining} of "${st.line.productTitle}" is left to ship, not ${l.quantity}`, { field: `fulfillmentOrderLineItems[${i}].quantity`, code: "INVALID_LINE_ITEM_QUANTITY" });
      return { st, quantity: l.quantity };
    })
    : states.map((st) => ({ st, quantity: st.remaining }));
  if (!chosen.length) throw new UserError(409, "nothing is left to ship in this fulfilment order", { field: "id", code: "INVALID" });

  // The stock goes with the units: per variant, what this fulfilment order's location holds for the order, up to the units moved.
  // The new location must also be able to cover the units the order holds no stock for anywhere (an order paid after its checkout expired holds none): they will be
  // shipped from the new location, and a shipment takes what the order holds, so without this check nothing would ever ask whether that location has them.
  const id = randomUUIDv7();
  const held = await heldRanked(tx, orgId, order.id);
  const wanted = perVariant(chosen.map((c) => ({ variantId: c.st.line.variantId, quantity: c.quantity, components: c.st.line.components })));
  const untracked = new Set(!wanted.size ? [] : (await tx.select({ id: variants.id }).from(variants).where(and(eq(variants.orgId, orgId), inArray(variants.id, [...wanted.keys()]), eq(variants.inventoryTracked, false)))).map((v) => v.id));
  const transfers: { variantId: string; quantity: number }[] = [];
  const needs = new Map<string, number>();
  const uncoveredBy = new Map<string, number>();
  const commitForced: { variantId: string; quantity: number }[] = [];
  for (const [variantId, quantity] of wanted) {
    if (untracked.has(variantId)) continue;
    const entries = held.get(variantId) ?? [];
    const atFrom = entries.find((e) => e.locationId === fo.locationId)?.quantity ?? 0;
    const q = Math.min(quantity, atFrom);
    if (q > 0) transfers.push({ variantId, quantity: q });
    // Units held at some other location ship from there; the rest are the new location's to cover, with the ones that move with their stock.
    const heldElsewhere = entries.filter((e) => e.locationId !== fo.locationId).reduce((n, e) => n + e.quantity, 0);
    const uncovered = quantity - q - Math.min(quantity - q, heldElsewhere);
    if (q + uncovered > 0) needs.set(variantId, q + uncovered);
    if (uncovered > 0) uncoveredBy.set(variantId, uncovered);
  }
  let forced = false;
  for (const [variantId, need] of [...needs].sort(([a], [b]) => a.localeCompare(b))) {
    const [level] = await tx.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, dest.id))).for("no key update");
    const free = level ? (level.allowOversell ? Number.MAX_SAFE_INTEGER : level.onHand - level.committed - level.reserved) : 0;
    const short = Math.max(0, need - free);
    if (short > 0) {
      if (!input.force) {
        throw new UserError(409, level ? `${dest.name} has ${Math.max(0, free)} of variant ${variantId} to commit, not ${need}` : `${dest.name} does not stock variant ${variantId}`,
          { field: "newLocationId", code: "INVALID" });
      }
      if (!level) {
        await tx.insert(inventoryLevels).values({ orgId, variantId, locationId: dest.id, onHand: 0, committed: 0, reserved: 0 });
      }
      await moveStock(tx, orgId, { variantId, locationId: dest.id, onHand: short, reason: "correction", refType: "fulfillment_order_move", refId: id });
      forced = true;
    }
  }
  // The units the order holds no stock for anywhere are committed to it at the new location, forced or not: the check above found them free (or the correction made them so), and a move that
  // only checked would let a second order take the same units, and a shipment would take nothing from the first. The units that move with their stock are transferred below.
  for (const [variantId, hold] of uncoveredBy) {
    if (!untracked.has(variantId) && hold > 0) commitForced.push({ variantId, quantity: hold });
  }
  // The moved units stay in their fulfilment order's scope: its exchange or its shipment.
  const target = s.fos.find((f) => f.locationId === dest.id && sameScope(foScope(f), foScope(fo))) ?? null;
  const toId = target?.id ?? (await insertFulfillmentOrder(tx, s, dest.id, now, foScope(fo))).id;
  if (scheduledFor) await tx.update(fulfillmentOrders).set({ fulfillAt: scheduledFor, updatedAt: now, version: sql`${fulfillmentOrders.version} + 1` }).where(and(eq(fulfillmentOrders.orgId, orgId), eq(fulfillmentOrders.id, toId)));
  await tx.insert(fulfillmentOrderMoves).values({
    orgId, id, orderId: order.id, fromFulfillmentOrderId: fo.id, toFulfillmentOrderId: toId, fromLocationId: fo.locationId, toLocationId: dest.id,
    lines: chosen.map((c) => ({ orderLineId: c.st.line.id, quantity: c.quantity })), forced, movedBy: by, createdAt: now,
  });
  for (const c of commitForced) await moveStock(tx, orgId, { variantId: c.variantId, locationId: dest.id, committed: c.quantity, reason: "order_placed", refType: "fulfillment_order_move", refId: id });
  for (const t of transfers) {
    await moveStock(tx, orgId, { variantId: t.variantId, locationId: fo.locationId, committed: -t.quantity, reason: "order_cancelled", refType: "fulfillment_order_move", refId: id });
    await moveStock(tx, orgId, { variantId: t.variantId, locationId: dest.id, committed: t.quantity, reason: "order_placed", refType: "fulfillment_order_move", refId: id });
  }
  for (const c of chosen) {
    const left = (s.assigned.get(fo.id)?.get(c.st.line.id) ?? 0) - c.quantity;
    const here = and(eq(fulfillmentOrderLines.orgId, orgId), eq(fulfillmentOrderLines.fulfillmentOrderId, fo.id), eq(fulfillmentOrderLines.orderLineId, c.st.line.id));
    if (left > 0) await tx.update(fulfillmentOrderLines).set({ quantity: left }).where(here);
    else await tx.delete(fulfillmentOrderLines).where(here);
    await tx.insert(fulfillmentOrderLines).values({ orgId, fulfillmentOrderId: toId, orderId: order.id, orderLineId: c.st.line.id, quantity: c.quantity })
      .onConflictDoUpdate({ target: [fulfillmentOrderLines.orgId, fulfillmentOrderLines.fulfillmentOrderId, fulfillmentOrderLines.orderLineId], set: { quantity: sql`${fulfillmentOrderLines.quantity} + ${c.quantity}` } });
  }
  await syncFulfillmentOrders(tx, order, now);
  s = await readSnapshot(tx, order);
  const original = s.fos.find((f) => f.id === fo.id)!;
  const moved = s.fos.find((f) => f.id === toId)!;
  const remaining = foLineStates(s, original.id).some((l) => l.remaining > 0) ? original : null;
  await queueEvent(tx, orgId, "fulfillment_orders/moved", {
    ...(await fulfillmentOrderPayload(tx, s, moved, { original_fulfillment_order_id: Number(original.legacyId), moved_by: by, forced })),
    original_fulfillment_order: (await fulfillmentOrderPayload(tx, s, original)).fulfillment_order,
    source_location_id: fo.locationId, destination_location_id: dest.id,
  });
  return { original, moved, remaining, snapshot: s, forced };
}

