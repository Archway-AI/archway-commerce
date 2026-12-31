// Inventory operations other than transfers: adjustments with reasons, incoming stock, low-stock thresholds, and the reads. Each write runs in the
// caller's transaction (src/inventory/executors.ts), goes through the append-only ledger (ledger.ts) and queues `inventory_levels/update`.
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { UserError, userError, WriteError } from "../admin/input.ts";
import type { UserErrorEntry } from "../admin/input.ts";
import type { Db, Tx } from "../db/client.ts";
import { inventoryAdjustments, inventoryLevels, locations, variants } from "../db/schema.ts";
import { BUCKETS, lockLevels, move, queueLevelEvents, quantityNamed, requireLocation, requireStocked, totalOnHand, unavailableView } from "./ledger.ts";
import type { BucketName } from "./ledger.ts";
import type { activationInput, adjustInput, receiveIncomingInput, setQuantitiesInput, thresholdInput } from "./input.ts";

type Level = typeof inventoryLevels.$inferSelect;

export async function activateLevel(tx: Tx, orgId: string, input: ReturnType<typeof activationInput>, actor: string) {
  const { inventoryItemId: variantId, locationId, quantity } = input;
  const stocked = await requireStocked(tx, orgId, [variantId], ["inventoryItemId"]);
  await requireLocation(tx, orgId, locationId, ["locationId"]);
  const [created] = await tx.insert(inventoryLevels).values({
    orgId, variantId, locationId, allowOversell: stocked.get(variantId)!.inventoryPolicy === "continue",
  }).onConflictDoNothing().returning();
  if (!created) throw userError(409, ["locationId"], "This location already stocks the inventory item", "ALREADY_ACTIVE");
  const key = `${variantId}|${locationId}`;
  const levels = new Map([[key, created]]);
  const inventoryLevel = await move(tx, orgId, levels, { variantId, locationId, actor, onHand: quantity, reason: "correction" });
  await queueLevelEvents(tx, orgId, levels, [key]);
  return { inventoryLevel, userErrors: [] };
}

/** `onHand` is Shopify's: the sellable pool plus the unavailable states, which `unavailable` itemises. `available` is the pool less what is committed and reserved. */
export const levelView = (l: Level) => ({
  inventoryItemId: l.variantId, locationId: l.locationId, onHand: totalOnHand(l), committed: l.committed, reserved: l.reserved,
  available: l.onHand - l.committed - l.reserved, incoming: l.incoming, unavailable: unavailableView(l), lowStockThreshold: l.lowStockThreshold, version: l.version,
});

/**
 * inventoryAdjustQuantities: `name` says which quantity the deltas change. `available` and `on_hand` both move the level's sellable pool (what is
 * committed and reserved is the orders' and the checkouts', so available changes by the same amount); `incoming` moves the stock on its way; a name
 * of an unavailable state (damaged, quality_control, safety_stock, other_unavailable) moves that state only. `quantityAfterChange` for `on_hand` is the total.
 * Absolute sets compare and calculate their deltas from the same locked levels. All changes succeed or none does. The response is Shopify's InventoryAdjustmentGroup: the reason, the reference and one change per level.
 */
export async function adjustQuantities(tx: Tx, orgId: string, input: ReturnType<typeof adjustInput> | ReturnType<typeof setQuantitiesInput>, actor?: string) {
  const field = "quantities" in input ? "quantities" : "changes";
  const entries = "quantities" in input ? input.quantities : input.changes;
  const path = (i: number, f: string) => ["input", field, String(i), f];
  const byVariant = await requireStocked(tx, orgId, entries.map((c) => c.inventoryItemId), ["input", field]);
  for (const [i, c] of entries.entries()) {
    await requireLocation(tx, orgId, c.locationId, path(i, "locationId"));
  }
  const levels = await lockLevels(tx, orgId, entries.map((c) => ({
    variantId: c.inventoryItemId, locationId: c.locationId, create: !("quantity" in c && c.quantity === 0),
  })), byVariant);
  const errors: UserErrorEntry[] = [];
  const quantityOf = (level: Level) => quantityNamed(level, input.name);
  const planned = entries.map((c, i) => {
    const level = levels.get(`${c.inventoryItemId}|${c.locationId}`);
    const current = level ? quantityOf(level) : 0;
    if (c.changeFromQuantity != null && current !== c.changeFromQuantity) {
      errors.push({ field: path(i, "changeFromQuantity"), message: `Current quantity is ${current}, not ${c.changeFromQuantity}`, code: "CHANGE_FROM_QUANTITY_STALE" });
    }
    if ("delta" in c) return c;
    const delta = c.quantity - current;
    if (Math.abs(delta) > 2_147_483_647) {
      errors.push({ field: path(i, "quantity"), message: "The quantity change exceeds the supported range", code: "INVALID_QUANTITY_TOO_HIGH" });
    }
    return { ...c, delta, ledgerDocumentUri: undefined };
  });
  if (errors.length) throw new WriteError(409, errors[0].message, errors);

  const changes = [];
  for (const [i, c] of planned.entries()) {
    if (c.delta === 0) continue;
    const quantity = input.name === "incoming" ? { incoming: c.delta } : input.name in BUCKETS ? { bucket: { name: input.name as BucketName, delta: c.delta } } : { onHand: c.delta };
    const after = await move(tx, orgId, levels, {
      variantId: c.inventoryItemId, locationId: c.locationId, reason: input.reason, ...quantity, actor, referenceUri: input.referenceDocumentUri,
      note: [input.referenceDocumentUri, c.ledgerDocumentUri].filter(Boolean).join(" ") || null, path: path(i, field === "quantities" ? "quantity" : "delta"),
    });
    changes.push({ name: input.name, delta: c.delta, inventoryItemId: c.inventoryItemId, locationId: c.locationId, quantityAfterChange: quantityNamed(after, input.name), ledgerDocumentUri: c.ledgerDocumentUri ?? null });
  }
  await queueLevelEvents(tx, orgId, levels, changes.map((c) => `${c.inventoryItemId}|${c.locationId}`));
  const inventoryAdjustmentGroup = changes.length ? { reason: input.reason, referenceDocumentUri: input.referenceDocumentUri ?? null, changes } : null;
  return { inventoryAdjustmentGroup, userErrors: [] };
}

/** Stock that arrived: `quantity` leaves the location's incoming and joins its on hand, as one ledger row (reason `received`). */
export async function receiveIncoming(tx: Tx, orgId: string, input: ReturnType<typeof receiveIncomingInput>, actor?: string) {
  const byVariant = await requireStocked(tx, orgId, [input.inventoryItemId], ["input", "inventoryItemId"]);
  await requireLocation(tx, orgId, input.locationId, ["input", "locationId"]);
  const place = { variantId: input.inventoryItemId, locationId: input.locationId };
  const levels = await lockLevels(tx, orgId, [place], byVariant);
  const after = await move(tx, orgId, levels, { ...place, reason: "received", onHand: input.quantity, incoming: -input.quantity, note: input.note, actor, path: ["input", "quantity"] });
  await queueLevelEvents(tx, orgId, levels, [`${place.variantId}|${place.locationId}`]);
  return { inventoryLevel: levelView(after), userErrors: [] };
}

/**
 * Sets (or with null clears) the sellable quantity at or under which a level fires `inventory_levels/low_stock`. With a location it is that level;
 * without one it is every level the variant has. A level the variant has not been stocked at yet is created empty, so a threshold can be set first.
 */
export async function setThreshold(tx: Tx, orgId: string, variantId: string, input: ReturnType<typeof thresholdInput>) {
  const byVariant = await requireStocked(tx, orgId, [variantId], ["inventoryItemId"]);
  let places: { variantId: string; locationId: string }[];
  if (input.locationId) {
    await requireLocation(tx, orgId, input.locationId, ["input", "locationId"]);
    places = [{ variantId, locationId: input.locationId }];
  } else {
    const rows = await tx.select({ locationId: inventoryLevels.locationId }).from(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId)));
    if (!rows.length) throw userError(409, ["input", "locationId"], "The inventory item is not stocked at any location; name a location", "ITEM_NOT_STOCKED_AT_LOCATION");
    places = rows.map((r) => ({ variantId, locationId: r.locationId }));
  }
  const levels = await lockLevels(tx, orgId, places, byVariant);
  const out = [];
  for (const p of places) {
    const [row] = await tx.update(inventoryLevels).set({ lowStockThreshold: input.lowStockThreshold, version: sql`${inventoryLevels.version} + 1` })
      .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, p.variantId), eq(inventoryLevels.locationId, p.locationId))).returning();
    levels.set(`${p.variantId}|${p.locationId}`, row);
    out.push(levelView(row));
  }
  // The row's own trigger queues `inventory_levels/low_stock` when this puts the level at or under the threshold.
  await queueLevelEvents(tx, orgId, levels, places.map((p) => `${p.variantId}|${p.locationId}`));
  return { inventoryLevels: out, userErrors: [] };
}

const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function encodeLevelCursor(variantId: string, locationId: string): string {
  return Buffer.from(`${variantId.toLowerCase()}|${locationId.toLowerCase()}`, "utf8").toString("base64url");
}

function decodeLevelCursor(cursor: string): { variantId: string; locationId: string } {
  const invalid = () => new UserError(400, "after must be a cursor from pageInfo.nextCursor", { field: "after" });
  if (!cursor || cursor.length > 256 || !/^[A-Za-z0-9_-]+$/.test(cursor)) throw invalid();
  const decoded = Buffer.from(cursor, "base64url").toString("utf8");
  const parts = decoded.split("|");
  if (parts.length !== 2 || !UUID_RE.test(parts[0]) || !UUID_RE.test(parts[1])) throw invalid();
  if (Buffer.from(decoded, "utf8").toString("base64url") !== cursor) throw invalid();
  return { variantId: parts[0].toLowerCase(), locationId: parts[1].toLowerCase() };
}

export async function readLevels(db: Db, orgId: string, filter: { variantId?: string; locationId?: string; after?: string; limit?: number }) {
  const after = filter.after !== undefined ? decodeLevelCursor(filter.after) : undefined;
  const limit = filter.limit !== undefined && Number.isFinite(filter.limit) ? Math.min(Math.max(Math.trunc(filter.limit), 1), 500) : 500;
  const rows = await db.select().from(inventoryLevels).where(and(
    eq(inventoryLevels.orgId, orgId),
    filter.variantId ? eq(inventoryLevels.variantId, filter.variantId) : undefined,
    filter.locationId ? eq(inventoryLevels.locationId, filter.locationId) : undefined,
    after ? sql`(${inventoryLevels.variantId}, ${inventoryLevels.locationId}) > (${after.variantId}::uuid, ${after.locationId}::uuid)` : undefined,
  )).orderBy(asc(inventoryLevels.variantId), asc(inventoryLevels.locationId)).limit(limit + 1);
  const hasNextPage = rows.length > limit;
  const page = hasNextPage ? rows.slice(0, limit) : rows;
  const last = page.at(-1);
  return {
    inventoryLevels: page.map(levelView),
    pageInfo: {
      hasNextPage,
      nextCursor: hasNextPage && last ? encodeLevelCursor(last.variantId, last.locationId) : null,
    },
  };
}

/**
 * The ledger, newest first, one row per change. `before` is the id of the last row of the previous page (`pageInfo.nextCursor`): the page holds the rows
 * older than it. `after` is a row's id too: the page holds the nearest rows newer than it, still newest first, and `nextCursor` is the id to send as `after`
 * for the rows newer still (null when there are none). Each row names who made the change and the document it refers to; a change to an unavailable
 * state names the state and the delta.
 */
export async function readAdjustments(db: Db, orgId: string, filter: { variantId?: string; locationId?: string; before?: string; after?: string; limit: number }) {
  const limit = Math.min(Math.max(filter.limit, 1), 500);
  const a = inventoryAdjustments;
  const rows = await db.select({ a, locationName: locations.name }).from(a)
    .innerJoin(locations, and(eq(locations.orgId, a.orgId), eq(locations.id, a.locationId))).where(and(
      eq(a.orgId, orgId), filter.variantId ? eq(a.variantId, filter.variantId) : undefined, filter.locationId ? eq(a.locationId, filter.locationId) : undefined,
      filter.before ? sql`(${a.createdAt}, ${a.id}) < (select created_at, id from ${a} where org_id = ${orgId} and id = ${filter.before})` : undefined,
      filter.after ? sql`(${a.createdAt}, ${a.id}) > (select created_at, id from ${a} where org_id = ${orgId} and id = ${filter.after})` : undefined,
    )).orderBy(...(filter.after ? [asc(a.createdAt), asc(a.id)] : [desc(a.createdAt), desc(a.id)])).limit(limit + 1);
  const page = rows.slice(0, limit);
  if (filter.after) page.reverse();
  return {
    adjustments: page.map(({ a: x, locationName }) => ({
      id: x.id, inventoryItemId: x.variantId, locationId: x.locationId, locationName, onHandDelta: x.onHandDelta, committedDelta: x.committedDelta, incomingDelta: x.incomingDelta,
      unavailableName: x.unavailableName, unavailableDelta: x.unavailableDelta, reason: x.reason, refType: x.refType, refId: x.refId, note: x.note,
      actor: x.actor, referenceDocumentUri: x.referenceUri, createdAt: x.createdAt.toISOString(),
    })),
    pageInfo: { nextCursor: rows.length <= limit ? null : filter.after ? page[0].a.id : page[page.length - 1].a.id },
  };
}

/** A stock write on a bundle variant is refused: its availability comes from its components. */
export async function refuseBundleStock(tx: Tx, orgId: string, variantId: string) {
  const [found] = await tx.select({ id: variants.id }).from(variants).where(and(eq(variants.orgId, orgId), inArray(variants.id, [variantId])));
  if (!found) return;
  const { rows } = await tx.execute(sql`select 1 from base.cm__bundle_components where org_id = ${orgId} and bundle_variant_id = ${variantId} limit 1`);
  if (rows.length) throw new WriteError(409, "A bundle holds no stock of its own; set stock on its components");
}
