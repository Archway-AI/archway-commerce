// Physical movements are ledger rows. Like checkout holds, transfer holds change reserved units only,
// backed by the transfer recorded in the same transaction. `lockLevels` takes the rows first in key order.
// A bundle variant has no stock of its own (it is sold from its components), so nothing here accepts one.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { userError } from "../admin/input.ts";
import type { Tx } from "../db/client.ts";
import { bundleComponents, inventoryAdjustments, inventoryLevels, locations, outbox, variants } from "../db/schema.ts";
import type { InventoryReason } from "../db/schema.ts";
import { gid } from "../format.ts";
import { notifyBackInStock } from "./waitlist-notify.ts";
import type { RestockChange } from "./waitlist-notify.ts";

export type Place = { variantId: string; locationId: string };
type Level = typeof inventoryLevels.$inferSelect;
/** Tracks net sellable `onHand` deltas per locked `levels` map so `queueLevelEvents` detects exact <=0 -> >0 restock transitions. */
const sellableDeltas = new WeakMap<Map<string, Level>, Map<string, number>>();

/**
 * Shopify's unavailable states, one column of the level each (docs/inventory-states.md): the API name, the level's property, the key the API's
 * `unavailable` object uses, and a label for messages. `level.onHand` is the sellable pool and does not include them; the API's `on_hand` does.
 */
export const BUCKETS = {
  damaged: { prop: "damaged", view: "damaged", label: "damaged" },
  quality_control: { prop: "qualityControl", view: "qualityControl", label: "in quality control" },
  safety_stock: { prop: "safetyStock", view: "safetyStock", label: "in safety stock" },
  other_unavailable: { prop: "otherUnavailable", view: "other", label: "unavailable for another reason" },
} as const;
export type BucketName = keyof typeof BUCKETS;
export const BUCKET_NAMES = Object.keys(BUCKETS) as BucketName[];

export const unavailableTotal = (l: Level) => l.damaged + l.qualityControl + l.safetyStock + l.otherUnavailable;
/** Shopify's `on_hand`: what the shop physically holds there, the sellable pool plus the four unavailable states. */
export const totalOnHand = (l: Level) => l.onHand + unavailableTotal(l);
/** Shopify's `on_hand` summed over the level rows of a query, for the admin reads. */
export const totalOnHandSum = sql<number>`coalesce(sum(${inventoryLevels.onHand} + ${inventoryLevels.damaged} + ${inventoryLevels.qualityControl} + ${inventoryLevels.safetyStock} + ${inventoryLevels.otherUnavailable}), 0)::int`;
/** The sellable pool a count of Shopify's `on_hand` leaves when the unavailable units stay where they are. Negative: the count is below them. */
export const sellableFor = (l: Level, onHandTotal: number) => onHandTotal - unavailableTotal(l);
export const unavailableView = (l: Level) => ({ damaged: l.damaged, qualityControl: l.qualityControl, safetyStock: l.safetyStock, other: l.otherUnavailable, total: unavailableTotal(l) });

/** The quantity a name stands for on a level: `available`, Shopify's total `on_hand`, `incoming`, or one unavailable state. */
export const quantityNamed = (l: Level, name: "available" | "on_hand" | "incoming" | BucketName) =>
  name === "available" ? l.onHand - l.committed - l.reserved : name === "on_hand" ? totalOnHand(l) : name === "incoming" ? l.incoming : l[BUCKETS[name].prop];

/** The variants (by id) that exist, are tracked and are not bundles; anything else is a 404 or 409 in Shopify's userErrors shape. */
export async function requireStocked(tx: Tx, orgId: string, variantIds: string[], path: (string | number)[]) {
  const unique = [...new Set(variantIds)];
  const rows = unique.length ? await tx.select().from(variants).where(and(eq(variants.orgId, orgId), inArray(variants.id, unique))) : [];
  const byId = new Map(rows.map((v) => [v.id, v]));
  const bundles = unique.length
    ? new Set((await tx.selectDistinct({ id: bundleComponents.bundleVariantId }).from(bundleComponents)
      .where(and(eq(bundleComponents.orgId, orgId), inArray(bundleComponents.bundleVariantId, unique)))).map((r) => r.id))
    : new Set<string>();
  for (const id of variantIds) {
    const v = byId.get(id);
    if (!v) throw userError(404, path, "The inventory item was not found", "INVENTORY_ITEM_NOT_FOUND");
    if (bundles.has(id)) throw userError(409, path, "A bundle holds no stock of its own; its availability comes from its components", "INVALID_INVENTORY_ITEM");
    if (!v.inventoryTracked) throw userError(409, path, "The inventory item is not tracked", "ITEM_NOT_STOCKED_AT_LOCATION");
  }
  return byId;
}

/** The active location, or a userError. */
export async function requireLocation(tx: Tx, orgId: string, locationId: string, path: (string | number)[]) {
  const [location] = await tx.select().from(locations).where(and(eq(locations.orgId, orgId), eq(locations.id, locationId))).for("share");
  if (!location) throw userError(404, path, "The location was not found", "LOCATION_NOT_FOUND");
  if (!location.active) throw userError(409, path, "The location is not active", "LOCATION_NOT_FOUND");
  return location;
}

/** Makes sure each level row exists (a variant is stocked at a place the first time something is put there), then locks them all in key order. */
export async function lockLevels(tx: Tx, orgId: string, places: (Place & { create?: boolean })[], byVariant: Map<string, { inventoryPolicy: string }>) {
  const keys = [...new Map(places.map((p) => [`${p.variantId}|${p.locationId}`, p])).values()]
    .sort((a, b) => (a.variantId + a.locationId).localeCompare(b.variantId + b.locationId));
  for (const p of keys) {
    if (p.create === false) continue;
    await tx.insert(inventoryLevels).values({ orgId, variantId: p.variantId, locationId: p.locationId, allowOversell: byVariant.get(p.variantId)?.inventoryPolicy === "continue" }).onConflictDoNothing();
  }
  const levels = new Map<string, Level>();
  for (const p of keys) {
    const [level] = await tx.select().from(inventoryLevels)
      .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, p.variantId), eq(inventoryLevels.locationId, p.locationId))).for("no key update");
    if (level) levels.set(`${p.variantId}|${p.locationId}`, level);
  }
  return levels;
}

export type Movement = {
  variantId: string; locationId: string; reason: InventoryReason;
  /** Hold at the origin when ready, then release only the units shipped or canceled. */
  transferHold?: number;
  onHand?: number; incoming?: number; refType?: string; refId?: string; note?: string | null;
  /** A change to one unavailable state (one per ledger row); `onHand` is the sellable pool's change and is independent of it. */
  bucket?: { name: BucketName; delta: number };
  /** Who made the change (the requester's display) and the document it refers to; system movements (orders, fulfilments) leave both out. */
  actor?: string | null; referenceUri?: string | null;
  /** Where the movement came from in the caller's input, for the userError. */
  path?: (string | number)[];
};

/**
 * A physical movement and its ledger row, or a change to a transfer hold. The locked levels update in place, so a second movement on the same
 * level in the same operation sees the first. Taking sellable stock under what is committed and reserved is a 409 unless the level oversells.
 */
export async function move(tx: Tx, orgId: string, levels: Map<string, Level>, m: Movement) {
  const key = `${m.variantId}|${m.locationId}`;
  const level = levels.get(key)!;
  const onHand = m.onHand ?? 0;
  const incoming = m.incoming ?? 0;
  const bucket = m.bucket && m.bucket.delta !== 0 ? m.bucket : undefined;
  const hold = m.transferHold ?? 0;
  if (onHand === 0 && incoming === 0 && !bucket && hold === 0) return level;
  const path = m.path ?? null;
  if (hold > 0 && hold > quantityNamed(level, "available")) {
    throw userError(409, path, "Not enough available inventory at the origin.", "INVALID_QUANTITY");
  }
  if (level.reserved + hold < 0) throw userError(409, path, "The origin reservation is missing.", "INVALID_ITEM");
  if (!level.allowOversell && onHand < hold && level.onHand + onHand < level.committed + level.reserved + hold) {
    throw userError(409, path, `Only ${Math.max(0, level.onHand - level.committed - level.reserved)} available there: ${level.committed} committed and ${level.reserved} reserved of ${level.onHand} on hand`, "INVALID_QUANTITY_TOO_LOW");
  }
  if (level.incoming + incoming < 0) throw userError(409, path, `Only ${level.incoming} incoming there`, "INVALID_QUANTITY_TOO_LOW");
  const held = bucket ? level[BUCKETS[bucket.name].prop] : 0;
  if (bucket && held + bucket.delta < 0) throw userError(409, path, `Only ${held} ${BUCKETS[bucket.name].label} there`, "INVALID_QUANTITY_TOO_LOW");
  if (onHand || incoming || bucket) await tx.insert(inventoryAdjustments).values({
    orgId, id: randomUUIDv7(), variantId: m.variantId, locationId: m.locationId, onHandDelta: onHand, incomingDelta: incoming,
    reason: m.reason, refType: m.refId ? m.refType : undefined, refId: m.refId, note: m.note ?? undefined,
    actor: m.actor ?? undefined, referenceUri: m.referenceUri ?? undefined, unavailableName: bucket?.name, unavailableDelta: bucket?.delta,
  });
  const [row] = await tx.update(inventoryLevels).set({
    ...(hold ? { reserved: sql`${inventoryLevels.reserved} + ${hold}` } : {}),
    onHand: sql`${inventoryLevels.onHand} + ${onHand}`, incoming: sql`${inventoryLevels.incoming} + ${incoming}`, version: sql`${inventoryLevels.version} + 1`,
    ...(bucket ? { [BUCKETS[bucket.name].prop]: sql`${inventoryLevels[BUCKETS[bucket.name].prop]} + ${bucket.delta}` } : {}),
  }).where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, m.variantId), eq(inventoryLevels.locationId, m.locationId))).returning();
  levels.set(key, row);
  const availableDelta = onHand - hold;
  if (availableDelta !== 0) {
    let deltas = sellableDeltas.get(levels);
    if (!deltas) sellableDeltas.set(levels, deltas = new Map());
    deltas.set(key, (deltas.get(key) ?? 0) + availableDelta);
  }
  return row;
}

/** `inventory_levels/update`, Shopify's topic, for each level an operation changed (one per level, the final state). */
export async function queueLevelEvents(tx: Tx, orgId: string, levels: Map<string, Level>, touched: Iterable<string>) {
  const keys = [...new Set(touched)];
  const rows = keys.map((key) => levels.get(key)!).filter(Boolean);
  if (!rows.length) return;
  const legacy = new Map((await tx.select({ id: variants.id, legacyId: variants.legacyId }).from(variants)
    .where(and(eq(variants.orgId, orgId), inArray(variants.id, rows.map((r) => r.variantId))))).map((v) => [v.id, v.legacyId]));
  await tx.insert(outbox).values(rows.map((l) => ({
    orgId, id: randomUUIDv7(), topic: "inventory_levels/update",
    payload: {
      inventory_item_id: l.variantId, variant_id: Number(legacy.get(l.variantId)), admin_graphql_api_id: gid("ProductVariant", legacy.get(l.variantId)!),
      location_id: l.locationId, available: l.onHand - l.committed - l.reserved, on_hand: totalOnHand(l), incoming: l.incoming,
      unavailable: { damaged: l.damaged, quality_control: l.qualityControl, safety_stock: l.safetyStock, other: l.otherUnavailable, total: unavailableTotal(l) }, updated_at: new Date().toISOString(),
    },
  })));
  // Stock that came back emits `variants/in_stock` (<=0 -> >0) and wakes the waitlist: in this transaction, after levels are locked and final.
  const deltas = sellableDeltas.get(levels);
  const restockChanges: RestockChange[] = [];
  if (deltas) {
    for (const key of keys) {
      const delta = deltas.get(key);
      const level = levels.get(key);
      if (delta && level) {
        restockChanges.push({ variantId: level.variantId, locationId: level.locationId, delta });
        deltas.delete(key);
      }
    }
  }
  if (restockChanges.length) await notifyBackInStock(tx, orgId, restockChanges);
}
