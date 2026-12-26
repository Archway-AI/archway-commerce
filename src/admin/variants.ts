// Variant and stock writes for the admin API. A variant takes one value for each of its product's options (a simple
// product has the one option Shopify gives it: Title = "Default Title"). Stock is set as an absolute on-hand count;
// the ledger records the difference, so a retry of the same request adds nothing.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, ne, sql } from "drizzle-orm";
import { CHECK_VIOLATION, pgError } from "../checkout/db-errors.ts";
import type { Tx } from "../db/client.ts";
import { inventoryAdjustments, inventoryLevels, locations, media, productOptions, productOptionValues, products, shops, variantOptionValues, variants } from "../db/schema.ts";
import { syncProducts } from "../catalog/smart-collections.ts";
import { allocateLegacyIds, lockProduct, requireVersion, summary } from "./catalog.ts";
import { queueProduct } from "./events.ts";
import { refuseBundleStock } from "../inventory/ops.ts";
import { sellableFor, unavailableTotal } from "../inventory/ledger.ts";
import { notifyBackInStock } from "../inventory/waitlist-notify.ts";
import { required, UserError, WriteError } from "./input.ts";
import type { stockInput, variantInput } from "./input.ts";

export async function setLevelPolicy(tx: Tx, orgId: string, variantId: string, policy: "continue" | "deny") {
  try {
    await tx.update(inventoryLevels).set({ allowOversell: policy === "continue" })
      .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId)));
  } catch (error) {
    const pg = pgError(error);
    if (policy === "deny" && pg?.code === CHECK_VIOLATION && pg.constraint === "cm__inventory_levels_check") {
      throw new WriteError(409, "Cannot switch inventory policy to deny while this variant is oversold. Restore available stock to zero or above at every location.");
    }
    throw error;
  }
}

type Option = { name: string; value: string };
const DEFAULT_OPTIONS: Option[] = [{ name: "Title", value: "Default Title" }];

/** Finds or creates the option and value rows for `wanted`, in the product's option order. */
async function pickOptions(tx: Tx, orgId: string, productId: string, wanted: Option[]) {
  const existing = await tx.select().from(productOptions)
    .where(and(eq(productOptions.orgId, orgId), eq(productOptions.productId, productId))).orderBy(asc(productOptions.position));
  const byName = new Map(wanted.map((o) => [o.name, o.value]));
  if (existing.length && (existing.length !== wanted.length || existing.some((o) => !byName.has(o.name)))) {
    throw new WriteError(400, `options must give one value for each of: ${existing.map((o) => o.name).join(", ")}`);
  }
  const ordered = existing.length ? existing.map((o) => ({ name: o.name, value: byName.get(o.name)! })) : wanted;

  const picks: { optionId: string; valueId: string; value: string }[] = [];
  for (const [position, { name, value }] of ordered.entries()) {
    let option = existing[position];
    if (!option) {
      const [legacyId] = await allocateLegacyIds(tx, orgId);
      [option] = await tx.insert(productOptions).values({ orgId, id: randomUUIDv7(), legacyId, productId, name, position }).returning();
    }
    const known = tx.select({ id: productOptionValues.id }).from(productOptionValues)
      .where(and(eq(productOptionValues.orgId, orgId), eq(productOptionValues.optionId, option.id), eq(productOptionValues.name, value)));
    let [found] = await known;
    if (!found) {
      const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(productOptionValues)
        .where(and(eq(productOptionValues.orgId, orgId), eq(productOptionValues.optionId, option.id)));
      const [legacyId] = await allocateLegacyIds(tx, orgId);
      [found] = await tx.insert(productOptionValues).values({ orgId, id: randomUUIDv7(), legacyId, optionId: option.id, name: value, position: count.n }).returning();
    }
    picks.push({ optionId: option.id, valueId: found.id, value });
  }
  return picks;
}

async function refuseDuplicate(tx: Tx, orgId: string, picks: { valueId: string }[], exceptVariantId?: string) {
  const same = await tx.select({ id: variantOptionValues.variantId }).from(variantOptionValues)
    .where(and(
      eq(variantOptionValues.orgId, orgId), inArray(variantOptionValues.optionValueId, picks.map((p) => p.valueId)),
      exceptVariantId ? ne(variantOptionValues.variantId, exceptVariantId) : undefined,
    ))
    .groupBy(variantOptionValues.variantId).having(sql`count(*) = ${picks.length}`);
  if (same.length) throw new WriteError(409, "Another variant of this product already has these options");
}

/** The product changed on the storefront: stamp it and queue its webhook. */
export async function touchProduct(tx: Tx, orgId: string, productId: string) {
  const [product] = await tx.update(products).set({ updatedAt: sql`now()` })
    .where(and(eq(products.orgId, orgId), eq(products.id, productId))).returning();
  await queueProduct(tx, "products/update", product);
  await syncProducts(tx, orgId, [productId]); // a price, option or stock change can move the product in or out of a smart collection
}

/** Fields left out of `patch` take their column defaults, as fields set to undefined do (src/bundles builds the patch itself). */
export async function createVariant(tx: Tx, orgId: string, productId: string, patch: Partial<ReturnType<typeof variantInput>>) {
  await lockProduct(tx, orgId, productId); // one variant write per product at a time
  const row = await insertVariant(tx, orgId, productId, patch);
  await touchProduct(tx, orgId, productId);
  return summary(row);
}

async function assertProductMedia(tx: Tx, orgId: string, productId: string, mediaId: string | null | undefined) {
  if (!mediaId) return;
  const [found] = await tx.select({ id: media.id }).from(media)
    .where(and(eq(media.orgId, orgId), eq(media.productId, productId), eq(media.id, mediaId)));
  if (!found) throw new UserError(400, "mediaId must belong to this product", { field: "mediaId" });
}

/** The variant and its option links, with the product row already locked by the caller and no product event queued (a product create queues its own). */
export async function insertVariant(tx: Tx, orgId: string, productId: string, patch: Partial<ReturnType<typeof variantInput>>) {
  const priceMinor = required(patch.priceMinor, "priceMinor");
  await assertProductMedia(tx, orgId, productId, patch.mediaId);
  const picks = await pickOptions(tx, orgId, productId, patch.options ?? DEFAULT_OPTIONS);
  await refuseDuplicate(tx, orgId, picks);

  const [{ currency }] = await tx.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  const [last] = await tx.select({ n: sql<number>`coalesce(max(${variants.position}), 0)` }).from(variants)
    .where(and(eq(variants.orgId, orgId), eq(variants.productId, productId)));
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(variants).values({
    orgId, id: randomUUIDv7(), legacyId, productId, title: picks.map((p) => p.value).join(" / "), position: last.n + 1,
    priceMinor, compareAtMinor: patch.compareAtMinor, sku: patch.sku, shopifyId: patch.shopifyId, currency,
    barcode: patch.barcode, taxable: patch.taxable, requiresShipping: patch.requiresShipping, inventoryTracked: patch.inventoryTracked,
    weightGrams: patch.weightGrams, inventoryPolicy: patch.inventoryPolicy, costMinor: patch.costMinor,
    mediaId: patch.mediaId ?? null,
    lengthMm: patch.lengthMm, widthMm: patch.widthMm, heightMm: patch.heightMm, hsCode: patch.hsCode, countryOfOrigin: patch.countryOfOrigin,
    provinceOfOrigin: patch.provinceOfOrigin, countryHsCodes: patch.countryHsCodes,
  }).returning();
  await tx.insert(variantOptionValues).values(picks.map((p) => ({ orgId, variantId: row.id, optionId: p.optionId, optionValueId: p.valueId })));
  return row;
}

/** Lock order for every variant write: the product row first, then the variant (createVariant already does). */
export async function lockVariantUnderProduct(tx: Tx, orgId: string, id: string) {
  const [found] = await tx.select({ productId: variants.productId }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, id)));
  if (!found) throw new WriteError(404, "Variant not found");
  await lockProduct(tx, orgId, found.productId);
  return lockVariant(tx, orgId, id);
}

async function lockVariant(tx: Tx, orgId: string, id: string) {
  const [variant] = await tx.select().from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, id))).for("no key update");
  if (!variant) throw new WriteError(404, "Variant not found");
  return variant;
}

export async function updateVariant(tx: Tx, orgId: string, id: string, expected: number, patch: ReturnType<typeof variantInput>) {
  const current = await lockVariantUnderProduct(tx, orgId, id);
  requireVersion(expected, current.version);
  await assertProductMedia(tx, orgId, current.productId, patch.mediaId);
  let title: string | undefined;
  if (patch.options) {
    const picks = await pickOptions(tx, orgId, current.productId, patch.options);
    await refuseDuplicate(tx, orgId, picks, id);
    title = picks.map((p) => p.value).join(" / ");
    // Only this product's own options: a combined-listing child's variant also links to its parent's options, and those stay.
    await tx.delete(variantOptionValues).where(and(
      eq(variantOptionValues.orgId, orgId), eq(variantOptionValues.variantId, id), inArray(variantOptionValues.optionId, picks.map((p) => p.optionId)),
    ));
    await tx.insert(variantOptionValues).values(picks.map((p) => ({ orgId, variantId: id, optionId: p.optionId, optionValueId: p.valueId })));
  }
  const { options: _options, ...columns } = patch;
  const [row] = await tx.update(variants).set({ ...columns, title, version: current.version + 1 })
    .where(and(eq(variants.orgId, orgId), eq(variants.id, id))).returning();
  // Checkout and the ledger read the level's own flag, so a policy change has to reach the levels that already exist.
  if (patch.inventoryPolicy !== undefined) {
    await setLevelPolicy(tx, orgId, id, patch.inventoryPolicy);
  }
  await touchProduct(tx, orgId, row.productId);
  return summary(row);
}

/**
 * Sets how many units the location holds, Shopify's on_hand (the default location when none is named). The ledger gets one entry for the difference, and the level row moves with it.
 * A count that is already right changes nothing. A count below what is committed or reserved is refused unless the level allows overselling.
 */
export async function setStock(tx: Tx, orgId: string, variantId: string, expected: number, input: ReturnType<typeof stockInput>) {
  const variant = await lockVariantUnderProduct(tx, orgId, variantId);
  requireVersion(expected, variant.version);
  await refuseBundleStock(tx, orgId, variantId);
  const changed = await applyStock(tx, orgId, variant, input);
  if (!changed) return { ...summary(variant), onHand: input.onHand };
  const [row] = await tx.update(variants).set({ version: variant.version + 1 })
    .where(and(eq(variants.orgId, orgId), eq(variants.id, variantId))).returning();
  await touchProduct(tx, orgId, row.productId);
  return { ...summary(row), onHand: input.onHand };
}

/** The level and ledger half of setStock, for a caller that holds the variant's lock. False when the count was already right. */
export async function applyStock(tx: Tx, orgId: string, variant: typeof variants.$inferSelect, input: ReturnType<typeof stockInput>) {
  const variantId = variant.id;
  // Without a location, the one checkout serves first: the default, else the first active location by id.
  const [location] = await tx.select({ id: locations.id }).from(locations)
    .where(and(eq(locations.orgId, orgId), eq(locations.active, true), input.locationId ? eq(locations.id, input.locationId) : undefined))
    .orderBy(sql`${locations.isDefault} desc`, locations.id).limit(1);
  if (!location) throw new WriteError(input.locationId ? 404 : 409, input.locationId ? "Location not found" : "The shop has no active location");

  const place = { orgId, variantId, locationId: location.id };
  await tx.insert(inventoryLevels).values({ ...place, allowOversell: variant.inventoryPolicy === "continue" }).onConflictDoNothing();
  const [level] = await tx.select().from(inventoryLevels)
    .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, location.id))).for("no key update");

  // `onHand` is Shopify's: the sellable pool plus the unavailable units, which stay as they are. The pool takes the rest.
  const pool = sellableFor(level, input.onHand);
  const delta = pool - level.onHand;
  if (delta === 0) return false;
  if (input.reason === "received" && delta < 0) throw new WriteError(400, "A received count cannot be lower than the current count; use reason correction");
  if (pool < 0) throw new WriteError(409, `Cannot set ${input.onHand} on hand: ${unavailableTotal(level)} units are unavailable (damaged, in quality control, safety stock or other)`);
  if (!level.allowOversell && pool < level.committed + level.reserved) {
    throw new WriteError(409, `Cannot set ${input.onHand} on hand: ${level.committed} committed and ${level.reserved} reserved${unavailableTotal(level) ? `, ${unavailableTotal(level)} unavailable` : ""}`);
  }

  await tx.insert(inventoryAdjustments).values({ ...place, id: randomUUIDv7(), onHandDelta: delta, reason: input.reason });
  await tx.update(inventoryLevels).set({ onHand: pool, version: sql`${inventoryLevels.version} + 1` })
    .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantId), eq(inventoryLevels.locationId, location.id)));
  if (delta > 0) await notifyBackInStock(tx, orgId, [{ variantId, locationId: location.id, delta }]);
  return true;
}
