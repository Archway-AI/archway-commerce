import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import { object, readers, userError, uuid, WriteError } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import {
  bundleComponents, fulfillmentServices, inventoryAdjustments, inventoryLevels, inventoryReservations,
  inventoryTransferLines, inventoryTransfers, locations, purchaseOrderLines, purchaseOrders, variants,
} from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { queueLevelEvents } from "./ledger.ts";

type Level = typeof inventoryLevels.$inferSelect;
type Update = { locationId: string; activate: boolean };
const { fields, nonempty, list, bool } = readers;

export function checkUpdateCount(count: number) {
  if (!count || count > 250) throw userError(400, ["inventoryItemUpdates"], "Specify 1 to 250 locations.", "GENERIC_ERROR");
}

function removalBlock(level: Level, row: { history: boolean; openWork: boolean }) {
  if (level.committed !== 0) return ["COMMITTED_INVENTORY_AT_LOCATION", "This location has committed inventory."];
  if (level.reserved !== 0) return ["RESERVED_INVENTORY_AT_LOCATION", "This location has reserved inventory."];
  if (level.incoming !== 0) return ["INCOMING_INVENTORY_AT_LOCATION", "This location has incoming inventory."];
  if (level.onHand !== 0 || level.damaged || level.qualityControl || level.safetyStock || level.otherUnavailable) {
    return ["FAILED_TO_UNSTOCK_FROM_LOCATION", "Remove all stock, including unavailable quantities, before deactivating."];
  }
  if (level.lowStockThreshold !== null) return ["FAILED_TO_UNSTOCK_FROM_LOCATION", "Remove the low-stock threshold before deactivating."];
  if (row.history) return ["FAILED_TO_UNSTOCK_FROM_LOCATION", "This inventory level has ledger or reservation history."];
  if (row.openWork) return ["FAILED_TO_UNSTOCK_FROM_LOCATION", "This inventory level is on an open transfer or purchase order."];
  return null;
}

// The adjustment ledger and reservation history keep their composite foreign keys even
// after balances reach zero. An empty stocking relationship is the only row we can remove.
async function state(db: Queryable, orgId: string, variantId: string, requested: string[]) {
  return db.select({
    id: locations.id, active: locations.active, level: inventoryLevels,
    // An empty level can be detached and reattached at version 1 between request and approval.
    revision: sql<string | null>`${inventoryLevels}.xmin::text`,
    managed: sql<boolean>`exists(select 1 from ${fulfillmentServices}
      where ${fulfillmentServices.orgId} = ${orgId} and ${fulfillmentServices.locationId} = ${locations.id})`,
    openWork: sql<boolean>`exists(select 1 from ${inventoryTransferLines}
      join ${inventoryTransfers} on ${inventoryTransfers.orgId} = ${inventoryTransferLines.orgId}
        and ${inventoryTransfers.id} = ${inventoryTransferLines.transferId}
      where ${inventoryTransferLines.orgId} = ${orgId} and ${inventoryTransferLines.variantId} = ${variantId}
        and ${inventoryTransfers.status} in ('draft','in_transit','in_progress')
        and ${locations.id} in (${inventoryTransfers.originLocationId}, ${inventoryTransfers.destinationLocationId}))
      or exists(select 1 from ${purchaseOrderLines}
      join ${purchaseOrders} on ${purchaseOrders.orgId} = ${purchaseOrderLines.orgId}
        and ${purchaseOrders.id} = ${purchaseOrderLines.purchaseOrderId}
      where ${purchaseOrderLines.orgId} = ${orgId} and ${purchaseOrderLines.variantId} = ${variantId}
        and ${purchaseOrders.status} in ('draft','ordered','partially_received')
        and ${purchaseOrders.destinationLocationId} = ${locations.id})`,
    history: sql<boolean>`exists(select 1 from ${inventoryAdjustments}
      where ${inventoryAdjustments.orgId} = ${orgId} and ${inventoryAdjustments.variantId} = ${variantId}
        and ${inventoryAdjustments.locationId} = ${locations.id})
      or exists(select 1 from ${inventoryReservations}
      where ${inventoryReservations.orgId} = ${orgId} and ${inventoryReservations.variantId} = ${variantId}
        and ${inventoryReservations.locationId} = ${locations.id})`,
  }).from(locations).leftJoin(inventoryLevels, and(
    eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, locations.id),
  )).where(and(eq(locations.orgId, orgId), or(isNotNull(inventoryLevels.locationId), inArray(locations.id, requested))))
    .orderBy(asc(locations.id));
}

async function trackedItem(db: Queryable, orgId: string, variantId: string) {
  const [item] = await db.select({
    tracked: variants.inventoryTracked, version: variants.version, policy: variants.inventoryPolicy,
    bundle: sql<boolean>`exists(select 1 from ${bundleComponents} where ${bundleComponents.orgId} = ${orgId}
      and ${bundleComponents.bundleVariantId} = ${variantId})`,
  }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, variantId)));
  if (!item) throw userError(404, ["inventoryItemId"], "Inventory item not found.", "INVENTORY_ITEM_NOT_FOUND");
  return item;
}

export async function deactivationAlerts(db: Queryable, orgId: string, variantId: string) {
  const item = await trackedItem(db, orgId, variantId);
  const rows = await state(db, orgId, variantId, []);
  const active = rows.filter(row => row.active && row.level);
  const alerts = new Map<string, string | null>();
  for (const row of rows) {
    if (!row.level) continue;
    let reason = removalBlock(row.level, row)?.[1] ?? null;
    if (item.bundle || !item.tracked) reason = "Only individually tracked items can change locations.";
    else if (!row.active) reason = "The location is inactive.";
    else if (row.managed) reason = "This location belongs to a fulfillment service.";
    else if (!reason && active.length <= 1) reason = "Keep at least one active location.";
    alerts.set(row.id, reason);
  }
  return alerts;
}

export async function activationPlan(db: Queryable, orgId: string, inventoryItemId: string, updates: Update[]) {
  checkUpdateCount(updates.length);
  const item = await trackedItem(db, orgId, inventoryItemId);
  if (item.bundle || !item.tracked) throw userError(409, ["inventoryItemId"], "Only individually tracked items can change locations.", "GENERIC_ERROR");
  const rows = await state(db, orgId, inventoryItemId, updates.map(update => update.locationId));
  const byId = new Map(rows.map(row => [row.id, row]));
  const seen = new Set<string>();
  const create: string[] = [];
  const remove: string[] = [];
  const activated: Level[] = [];
  for (const [index, { locationId, activate }] of updates.entries()) {
    const path = ["inventoryItemUpdates", index, "locationId"];
    if (seen.has(locationId)) throw userError(400, path, "Specify each location once.", "GENERIC_ERROR");
    seen.add(locationId);
    const row = byId.get(locationId);
    if (!row?.active) throw userError(404, path, "Active location not found.", "LOCATION_NOT_FOUND");
    if (row.managed) throw userError(409, path, "This location belongs to a fulfillment service.", "INVENTORY_MANAGED_BY_3RD_PARTY");
    if (activate) {
      if (row.level) activated.push(row.level);
      else create.push(locationId);
      continue;
    }
    if (!row.level) throw userError(404, path, "This location does not stock the item.", "FAILED_TO_UNSTOCK_FROM_LOCATION");
    const blocked = removalBlock(row.level, row);
    if (blocked) throw userError(409, path, blocked[1], blocked[0]);
    remove.push(locationId);
  }
  if (remove.length && !create.length && remove.length === rows.filter(row => row.active && row.level).length) {
    throw userError(409, ["inventoryItemUpdates"], "Keep at least one active location.", "CANNOT_DEACTIVATE_FROM_ONLY_LOCATION");
  }
  const expectedState = paramsDigest({ inventoryItemId, item, rows });
  return { expectedState, create, remove, activated, allowOversell: item.policy === "continue" };
}

export async function toggleActivation(tx: Tx, orgId: string, body: Record<string, unknown>) {
  const { inventoryItemId, expectedState, updates } = fields(body, {
    inventoryItemId: uuid, expectedState: nonempty,
    updates: list((entry, key) => fields(object(entry, key), { locationId: uuid, activate: bool })),
  });
  checkUpdateCount(updates.length);
  // A variant UPDATE lock also waits for foreign keys on newly drafted transfer and
  // purchase lines. Pin the sites and lock balances in ledger order before rechecking.
  await tx.select({ id: variants.id }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, inventoryItemId))).for("update");
  const levels = and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, inventoryItemId));
  await tx.select({ id: locations.id }).from(locations).where(and(eq(locations.orgId, orgId), or(
    inArray(locations.id, updates.map(update => update.locationId)),
    inArray(locations.id, tx.select({ id: inventoryLevels.locationId }).from(inventoryLevels).where(levels)),
  ))).orderBy(locations.id).for("share");
  await tx.select({ id: inventoryLevels.locationId }).from(inventoryLevels).where(levels).orderBy(inventoryLevels.locationId).for("update");
  const plan = await activationPlan(tx, orgId, inventoryItemId, updates);
  if (plan.expectedState !== expectedState) throw new WriteError(409, "The inventory item or its locations changed. Review the new levels.");
  const created = plan.create.length ? await tx.insert(inventoryLevels).values(plan.create.map(locationId => ({
    orgId, variantId: inventoryItemId, locationId, allowOversell: plan.allowOversell,
  }))).returning() : [];
  if (plan.remove.length) await tx.delete(inventoryLevels).where(and(levels, inArray(inventoryLevels.locationId, plan.remove)));
  if (created.length) {
    const changed = new Map(created.map(level => [`${level.variantId}|${level.locationId}`, level]));
    await queueLevelEvents(tx, orgId, changed, changed.keys());
  }
  const saved = new Map([...created, ...plan.activated].map(row => [row.locationId, row]));
  return { inventoryLevels: updates.filter(u => u.activate).map(u => saved.get(u.locationId)!) };
}
