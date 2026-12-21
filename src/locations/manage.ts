// Managing locations beyond add and edit: the list with its stock, activate, make default, and deactivate with the stock moved to another location.
// Each write runs in the caller's transaction and queues the outbox event of what it changed.
//
// Stock at a location is what Shopify's on_hand says: the sellable pool plus the four unavailable states (docs/inventory-states.md). Deactivating
// with a destination moves the pool and each state there, one ledger row each (reason movement_updated), so nothing is lost and the invariants hold.
import { and, asc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { userError } from "../admin/input.ts";
import type { Db, Tx } from "../db/client.ts";
import { inventoryLevels, inventoryTransfers, locations, variants } from "../db/schema.ts";
import { BUCKET_NAMES, BUCKETS, lockLevels, move, queueLevelEvents } from "../inventory/ledger.ts";
import type { Movement } from "../inventory/ledger.ts";
import { queueEvent } from "../orders/common.ts";

type Location = typeof locations.$inferSelect;

export async function lockLocation(tx: Tx, orgId: string, id: string) {
  const [row] = await tx.select().from(locations).where(and(eq(locations.orgId, orgId), eq(locations.id, id))).for("update");
  if (!row) throw userError(404, ["id"], "Location not found.", "NOT_FOUND");
  return row;
}

// ---- reads ---------------------------------------------------------------------------------------

/** The locations of a shop (or the one named) with `stock` (Shopify's on hand, committed, incoming and how many items are stocked) and `openTransfers`. */
export async function readLocations(db: Db, orgId: string, id?: string, page?: { limit: number; after?: string }) {
  const query = db.select().from(locations).where(and(eq(locations.orgId, orgId), id ? eq(locations.id, id) : undefined, page?.after ? gt(locations.id, page.after) : undefined));
  // A page walks the key (id order, creation order), one row past the limit to tell whether a next page exists; the whole list is by name.
  const rows = page ? await query.orderBy(asc(locations.id)).limit(page.limit + 1) : await query.orderBy(asc(locations.name), asc(locations.id));
  const [{ rows: stock }, { rows: transfers }] = await Promise.all([
    db.execute<{ id: string; on_hand: number; committed: number; incoming: number; items: number }>(sql`
      select location_id as id, sum(on_hand + damaged + quality_control + safety_stock + other_unavailable)::int as on_hand, sum(committed)::int as committed, sum(incoming)::int as incoming,
        count(*) filter (where on_hand <> 0 or committed <> 0 or reserved <> 0 or incoming <> 0 or damaged <> 0 or quality_control <> 0 or safety_stock <> 0 or other_unavailable <> 0)::int as items
      from base.cm__inventory_levels where org_id = ${orgId} group by location_id`),
    db.execute<{ id: string; n: number }>(sql`
      select l.id, count(*)::int as n from base.cm__locations l join base.cm__inventory_transfers t on t.org_id = l.org_id and l.id in (t.origin_location_id, t.destination_location_id)
      where l.org_id = ${orgId} and t.status in ('draft', 'in_transit', 'in_progress') group by l.id`),
  ]);
  const stockOf = new Map(stock.map((r) => [r.id, r]));
  const openOf = new Map(transfers.map((r) => [r.id, r.n]));
  return rows.map((l) => {
    const s = stockOf.get(l.id);
    return { ...l, stock: { onHand: s?.on_hand ?? 0, committed: s?.committed ?? 0, incoming: s?.incoming ?? 0, items: s?.items ?? 0 }, openTransfers: openOf.get(l.id) ?? 0 };
  });
}

// ---- writes --------------------------------------------------------------------------------------

/**
 * Online orders need a place to ship from. `leaving` is an active location that fulfils them and is about to stop (by edit or deactivation): refused when no
 * other active location does. The rows are locked in key order, so two requests that each take away one of the last two cannot both succeed.
 */
export async function requireOtherOnlineLocation(tx: Tx, orgId: string, leaving: Pick<Location, "id" | "active" | "fulfillsOnlineOrders">, field: string) {
  if (!leaving.active || !leaving.fulfillsOnlineOrders) return;
  const online = await tx.select({ id: locations.id }).from(locations)
    .where(and(eq(locations.orgId, orgId), eq(locations.active, true), eq(locations.fulfillsOnlineOrders, true))).orderBy(asc(locations.id)).for("update");
  if (!online.some((l) => l.id !== leaving.id)) {
    throw userError(409, [field], "At least one active location must fulfill online orders.", "CANNOT_DISABLE_ONLINE_ORDER_FULFILLMENT");
  }
}

export async function activateLocation(tx: Tx, orgId: string, id: string) {
  const current = await lockLocation(tx, orgId, id);
  if (current.active) return { location: current };
  const [location] = await tx.update(locations).set({ active: true }).where(and(eq(locations.orgId, orgId), eq(locations.id, id))).returning();
  await queueEvent(tx, orgId, "locations/update", location);
  return { location };
}

/** Exactly one default. The old default stops being one first (the one-default index refuses two at any moment); both rows are locked in key order. */
export async function setDefaultLocation(tx: Tx, orgId: string, id: string) {
  const held = await tx.select().from(locations).where(and(eq(locations.orgId, orgId), or(eq(locations.id, id), eq(locations.isDefault, true))))
    .orderBy(asc(locations.id)).for("update");
  const target = held.find((l) => l.id === id);
  if (!target) throw userError(404, ["id"], "Location not found.", "NOT_FOUND");
  if (!target.active) throw userError(409, ["id"], "Only an active location can be the default.", "INVALID");
  if (target.isDefault) return { location: target };
  for (const old of held.filter((l) => l.isDefault)) {
    const [row] = await tx.update(locations).set({ isDefault: false }).where(and(eq(locations.orgId, orgId), eq(locations.id, old.id))).returning();
    await queueEvent(tx, orgId, "locations/update", row);
  }
  const [location] = await tx.update(locations).set({ isDefault: true }).where(and(eq(locations.orgId, orgId), eq(locations.id, id))).returning();
  await queueEvent(tx, orgId, "locations/update", location);
  return { location };
}

/**
 * Deactivates a location. Refused (a userError with a Shopify-style code) while it is the default, the only one fulfilling online orders, has stock on its way,
 * an open transfer or open fulfilments, or, without a destination, any stock. With `destinationId` the stock moves there instead of being refused.
 */
async function deactivateInner(tx: Tx, orgId: string, id: string, destinationId: string | undefined, actor?: string) {
  const current = await lockLocation(tx, orgId, id);
  if (!current.active) return { location: current };
  if (current.isDefault) throw userError(409, ["id"], "The shop's default location must stay active.", "CANNOT_DISABLE_DEFAULT_LOCATION");
  await requireOtherOnlineLocation(tx, orgId, current, "id");

  const { rows: [busy] } = await tx.execute<{ incoming: boolean; transfers: boolean; work: boolean }>(sql`
    select (exists (select 1 from base.cm__inventory_levels where org_id = ${orgId} and location_id = ${id} and incoming <> 0)
        or exists (select 1 from base.cm__purchase_orders where org_id = ${orgId} and destination_location_id = ${id} and status in ('ordered', 'partially_received'))) as incoming,
      exists (select 1 from base.cm__inventory_transfers where org_id = ${orgId} and status in ('draft', 'in_transit', 'in_progress')
        and ${id} in (origin_location_id, destination_location_id)) as transfers,
      (exists (select 1 from base.cm__fulfillment_orders where org_id = ${orgId} and location_id = ${id} and status in ('open', 'in_progress', 'on_hold', 'scheduled', 'incomplete'))
        or exists (select 1 from base.cm__fulfillments where org_id = ${orgId} and location_id = ${id} and status in ('pending','open'))) as work`);
  if (busy.incoming) throw userError(409, ["id"], "Stock is on its way to this location, or a purchase order is still open for it.", "LOCATION_HAS_INCOMING_INVENTORY");
  if (busy.transfers) throw userError(409, ["id"], "An open transfer starts or ends at this location.", "LOCATION_HAS_ACTIVE_TRANSFERS");
  if (busy.work) throw userError(409, ["id"], "This location still has open fulfillments.", "LOCATION_HAS_FULFILLMENT_ORDERS");

  if (destinationId !== undefined) {
    const [destination] = destinationId === id ? [] : await tx.select().from(locations).where(and(eq(locations.orgId, orgId), eq(locations.id, destinationId))).for("share");
    if (!destination?.active) throw userError(409, ["destinationLocationId"], "Choose another active location to move the stock to.", "DESTINATION_LOCATION_NOT_FOUND_OR_INACTIVE");
    await relocateStock(tx, orgId, current, destination, actor);
  } else {
    const { rows: [held] } = await tx.execute<{ stock: boolean }>(sql`
      select exists (select 1 from base.cm__inventory_levels where org_id = ${orgId} and location_id = ${id}
        and (on_hand <> 0 or committed <> 0 or reserved <> 0 or damaged <> 0 or quality_control <> 0 or safety_stock <> 0 or other_unavailable <> 0)) as stock`);
    if (held.stock) throw userError(409, ["id"], "Stock remains at this location.", "LOCATION_HAS_INVENTORY");
  }

  const [location] = await tx.update(locations).set({ active: false }).where(and(eq(locations.orgId, orgId), eq(locations.id, id))).returning();
  await queueEvent(tx, orgId, "locations/deactivate", location);
  return { location };
}

/** Moves everything a location holds to another: the sellable pool and each unavailable state, one ledger row each, and `inventory_levels/update` for both ends. */
async function relocateStock(tx: Tx, orgId: string, from: Location, to: Location, actor?: string) {
  const held = await tx.select().from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.locationId, from.id)));
  const present = held.filter((l) => l.onHand || l.committed || l.reserved || BUCKET_NAMES.some((n) => l[BUCKETS[n].prop]));
  if (!present.length) return;
  const byVariant = new Map((await tx.select({ id: variants.id, inventoryPolicy: variants.inventoryPolicy }).from(variants)
    .where(and(eq(variants.orgId, orgId), inArray(variants.id, present.map((l) => l.variantId))))).map((v) => [v.id, v]));
  const places = present.flatMap((l) => [{ variantId: l.variantId, locationId: from.id }, { variantId: l.variantId, locationId: to.id }]);
  const levels = await lockLevels(tx, orgId, places, byVariant);
  const touched: string[] = [];
  for (const { variantId } of present) {
    const out = levels.get(`${variantId}|${from.id}`)!;
    // Units held by open orders and checkouts are part of the pool but belong to those orders: they cannot be moved from under them.
    if (out.committed || out.reserved) throw userError(409, ["id"], "Open orders hold stock at this location.", "LOCATION_HAS_PENDING_ORDERS");
    const parts: Pick<Movement, "onHand" | "bucket">[] = [
      { onHand: out.onHand },
      ...BUCKET_NAMES.filter((name) => out[BUCKETS[name].prop]).map((name) => ({ bucket: { name, delta: out[BUCKETS[name].prop] } })),
    ];
    for (const part of parts) {
      const common = { variantId, reason: "movement_updated" as const, note: `${from.name} deactivated`, actor };
      await move(tx, orgId, levels, { ...common, locationId: from.id, onHand: -(part.onHand ?? 0), bucket: part.bucket && { name: part.bucket.name, delta: -part.bucket.delta } });
      await move(tx, orgId, levels, { ...common, locationId: to.id, ...part });
    }
    touched.push(`${variantId}|${from.id}`, `${variantId}|${to.id}`);
  }
  await queueLevelEvents(tx, orgId, levels, touched);
}

/**
 * Checkouts, orders and transfers lock stock rows first and then take a shared lock on the location; deactivation takes the location first and then the
 * stock rows. Two such requests can wait on each other, so deactivation waits only a few seconds for a lock and then answers 409 "busy, try again" (the
 * transaction rolls back, nothing has moved) instead of letting the database kill one side with a deadlock.
 */
export async function deactivateLocation(tx: Tx, orgId: string, id: string, destinationId: string | undefined, actor?: string) {
  await tx.execute(sql`set local lock_timeout = '3s'`);
  try {
    return await deactivateInner(tx, orgId, id, destinationId, actor);
  } catch (error) {
    const code = (error as { code?: string; cause?: { code?: string } }).code ?? (error as { cause?: { code?: string } }).cause?.code;
    if (code === "55P03" || code === "40P01") throw userError(409, ["id"], "Orders or stock changes are using this location right now. Try again in a moment.", "LOCATION_BUSY");
    throw error;
  }
}
