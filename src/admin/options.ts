// Governed option-and-variant sync for Shopify's product option editor:
//   PUT /products/:productId/options  cm.product_options.set
// Modeled on Shopify's ProductOptions + ProductVariantsBulkInput: reconciles options, option values,
// generated variant grid (price, compareAt, cost, SKU, weight, inventoryPolicy, onHand) in one transaction.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Hono } from "hono";
import type { Tx } from "../db/client.ts";
import {
  inventoryAdjustments, inventoryLevels, locations, media, orderLines,
  productOptions, productOptionValues, products, shops, variantOptionValues, variants,
} from "../db/schema.ts";
import type { Write } from "../content/executors.ts";
import { priceChangePercent } from "../governance/actions.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { minorAsNumber } from "../money/money.ts";
import { syncProducts } from "../catalog/smart-collections.ts";
import { allocateLegacyIds, lockProduct, requireVersion, summary } from "./catalog.ts";
import { setLevelPolicy } from "./variants.ts";
import { queueProduct } from "./events.ts";
import { sellableFor, unavailableTotal } from "../inventory/ledger.ts";
import { object, readers, userError, uuid } from "./input.ts";
import type { AdminKit } from "./kit.ts";

const MAX_OPTIONS = 3;
const MAX_VARIANTS = 100;

export type OptionDefInput = { name: string; values: string[] };
export type VariantSyncItem = {
  id?: string;
  options: { name: string; value: string }[];
  priceMinor: bigint;
  compareAtMinor?: bigint | null;
  costMinor?: bigint | null;
  sku?: string | null;
  barcode?: string | null;
  inventoryTracked?: boolean;
  weightGrams?: number | null;
  inventoryPolicy?: "deny" | "continue";
  onHand?: number | null;
  locationStocks?: { locationId: string; onHand: number }[];
  mediaId?: string | null;
};

export type ProductOptionsSetInput = {
  options: OptionDefInput[];
  variants: VariantSyncItem[];
};

const { fields, optional, nullable, list, oneOf, text, nonempty, int32, minor, bool } = readers;

export function productOptionsSetInput(raw: unknown): ProductOptionsSetInput {
  const body = object(raw, "body");
  if (!Array.isArray(body.options) || body.options.length === 0 || body.options.length > MAX_OPTIONS) {
    throw userError(400, ["options"], `options must have 1 to ${MAX_OPTIONS} entries`, "INVALID");
  }
  const seenOptionNames = new Set<string>();
  const options: OptionDefInput[] = body.options.map((rawOpt, i) => {
    const o = object(rawOpt, `options[${i}]`);
    const name = nonempty(o.name, `options[${i}].name`).trim();
    const key = name.toLowerCase();
    if (seenOptionNames.has(key)) throw userError(400, ["options", i, "name"], `Duplicate option name "${name}"`, "INVALID");
    seenOptionNames.add(key);
    const rawValues = list(nonempty)(o.values, `options[${i}].values`);
    if (rawValues.length === 0) throw userError(400, ["options", i, "values"], `Option "${name}" needs at least one value`, "INVALID");
    const seenVals = new Set<string>();
    const values: string[] = [];
    for (const [j, v] of rawValues.entries()) {
      const trimmed = v.trim();
      if (!trimmed) throw userError(400, ["options", i, "values", j], "Option value must not be empty", "INVALID");
      if (seenVals.has(trimmed.toLowerCase())) throw userError(400, ["options", i, "values", j], `Duplicate value "${trimmed}"`, "INVALID");
      seenVals.add(trimmed.toLowerCase());
      values.push(trimmed);
    }
    return { name, values };
  });

  if (!Array.isArray(body.variants) || body.variants.length === 0 || body.variants.length > MAX_VARIANTS) {
    throw userError(400, ["variants"], `variants must have 1 to ${MAX_VARIANTS} entries`, "INVALID");
  }
  const optionLookup = new Map(options.map((o) => [o.name.toLowerCase(), new Set(o.values.map((v) => v.toLowerCase()))]));
  const seenCombos = new Set<string>();

  const parsedVariants: VariantSyncItem[] = body.variants.map((rawVar, i) => {
    const v = object(rawVar, `variants[${i}]`);
    const id = v.id === undefined || v.id === null || v.id === "" ? undefined : uuid(v.id, `variants[${i}].id`);
    const parsed = fields(v, {
      priceMinor: minor,
      compareAtMinor: optional(nullable(minor)),
      costMinor: optional(nullable(minor)),
      sku: optional(nullable(text)),
      // Shopify's ProductVariantInput barcode and inventoryItem.tracked: the variant grid sends both.
      barcode: optional(nullable(text)),
      inventoryTracked: optional(bool),
      weightGrams: optional(nullable(int32)),
      inventoryPolicy: optional(oneOf("deny", "continue")),
      onHand: optional(nullable(int32)),
      locationStocks: optional(
        list((entry, at) => fields(object(entry, at), { locationId: uuid, onHand: int32 }, { prefix: at })),
      ),
      mediaId: optional(nullable(uuid)),
    }, { allow: ["id", "options"] }); // read just above and below
    if (parsed.locationStocks) {
      const seenLocs = new Set<string>();
      for (const [k, loc] of parsed.locationStocks.entries()) {
        if (seenLocs.has(loc.locationId)) {
          throw userError(400, ["variants", i, "locationStocks", k, "locationId"], "Duplicate locationId in locationStocks", "INVALID");
        }
        seenLocs.add(loc.locationId);
      }
    }
    const rawPairs = list((p, at) => fields(object(p, at), { name: nonempty, value: nonempty }))(v.options, `variants[${i}].options`);
    if (rawPairs.length !== options.length) {
      throw userError(400, ["variants", i, "options"], `Variant must specify one value for each option (${options.map((o) => o.name).join(", ")})`, "INVALID");
    }
    const pairByName = new Map(rawPairs.map((p) => [p.name.trim().toLowerCase(), p.value.trim()]));
    const orderedPairs = options.map((opt) => {
      const val = pairByName.get(opt.name.toLowerCase());
      if (!val || !optionLookup.get(opt.name.toLowerCase())?.has(val.toLowerCase())) {
        throw userError(400, ["variants", i, "options"], `Invalid value for option "${opt.name}"`, "INVALID");
      }
      const canonicalValue = opt.values.find((x) => x.toLowerCase() === val.toLowerCase())!;
      return { name: opt.name, value: canonicalValue };
    });
    const comboKey = orderedPairs.map((p) => p.value.toLowerCase()).join("\0");
    if (seenCombos.has(comboKey)) {
      throw userError(400, ["variants", i, "options"], "Duplicate option combination in variants", "INVALID");
    }
    seenCombos.add(comboKey);
    return {
      ...(id ? { id } : {}),
      options: orderedPairs,
      priceMinor: parsed.priceMinor,
      compareAtMinor: parsed.compareAtMinor,
      costMinor: parsed.costMinor,
      sku: parsed.sku === undefined ? undefined : (parsed.sku?.trim() || null),
      barcode: parsed.barcode === undefined ? undefined : (parsed.barcode?.trim() || null),
      inventoryTracked: parsed.inventoryTracked,
      weightGrams: parsed.weightGrams,
      inventoryPolicy: parsed.inventoryPolicy,
      onHand: parsed.onHand,
      locationStocks: parsed.locationStocks,
      mediaId: parsed.mediaId,
    };
  });

  return { options, variants: parsedVariants };
}

const titleOf = (item: VariantSyncItem) => item.options.map((o) => o.value).join(" / ");

/** The existing variant each row updates: by id, else by title, else the lone default variant for the first row. No variant is updated twice. */
function matchExisting<V extends { id: string; title: string }>(items: readonly VariantSyncItem[], existing: readonly V[]): (V | undefined)[] {
  const byId = new Map(existing.map((v) => [v.id, v]));
  const byTitle = new Map(existing.map((v) => [v.title.toLowerCase(), v]));
  const loneDefault = existing.length === 1 && /^default/i.test(existing[0].title) ? existing[0] : undefined;
  const kept = new Set<string>();
  return items.map((item, idx) => {
    const found = (item.id ? byId.get(item.id) : undefined) ?? byTitle.get(titleOf(item).toLowerCase()) ?? (idx === 0 ? loneDefault : undefined);
    if (!found || kept.has(found.id)) return undefined;
    kept.add(found.id);
    return found;
  });
}

/** The largest change to the price of a variant the rows keep, as cm.price.set's `fromMinor` and `toMinor`; nothing when no kept price changes. */
function largestPriceChange(items: readonly VariantSyncItem[], existing: readonly { id: string; title: string; priceMinor: bigint }[]): { fromMinor?: number; toMinor?: number } {
  let largest: { fromMinor: number; toMinor: number; percent: number } | undefined;
  for (const [idx, row] of matchExisting(items, existing).entries()) {
    if (!row || row.priceMinor === items[idx].priceMinor) continue;
    const change = { fromMinor: minorAsNumber(row.priceMinor), toMinor: minorAsNumber(items[idx].priceMinor) };
    const percent = priceChangePercent(change) ?? 0;
    if (!largest || percent > largest.percent) largest = { ...change, percent };
  }
  return largest ? { fromMinor: largest.fromMinor, toMinor: largest.toMinor } : {};
}

export async function setProductOptionsAndVariants(
  tx: Tx,
  orgId: string,
  productId: string,
  expected: number,
  input: ProductOptionsSetInput,
) {
  const product = await lockProduct(tx, orgId, productId);
  requireVersion(expected, product.version);

  const [{ currency }] = await tx.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  const [defaultLocation] = await tx.select({ id: locations.id }).from(locations)
    .where(and(eq(locations.orgId, orgId), eq(locations.active, true)))
    .orderBy(sql`${locations.isDefault} desc`, locations.id).limit(1);

  const existingVariants = await tx.select().from(variants)
    .where(and(eq(variants.orgId, orgId), eq(variants.productId, productId)))
    .orderBy(asc(variants.position))
    .for("no key update");
  const matched = matchExisting(input.variants, existingVariants);

  // Rebuild option definitions and option values cleanly (cascade deletes old variant_option_values links).
  await tx.delete(productOptions).where(and(eq(productOptions.orgId, orgId), eq(productOptions.productId, productId)));

  const optionValueIds = new Map<string, { optionId: string; valueId: string }>();
  for (const [optPos, opt] of input.options.entries()) {
    const [optLegacyId] = await allocateLegacyIds(tx, orgId);
    const [optRow] = await tx.insert(productOptions).values({
      orgId, id: randomUUIDv7(), legacyId: optLegacyId, productId, name: opt.name, position: optPos,
    }).returning();
    for (const [valPos, val] of opt.values.entries()) {
      const [valLegacyId] = await allocateLegacyIds(tx, orgId);
      const [valRow] = await tx.insert(productOptionValues).values({
        orgId, id: randomUUIDv7(), legacyId: valLegacyId, optionId: optRow.id, name: val, position: valPos,
      }).returning();
      optionValueIds.set(`${opt.name}\0${val}`, { optionId: optRow.id, valueId: valRow.id });
    }
  }

  const wantedMediaIds = [...new Set(input.variants.map((v) => v.mediaId).filter((id): id is string => Boolean(id)))];
  if (wantedMediaIds.length > 0) {
    const validMedia = await tx.select({ id: media.id }).from(media)
      .where(and(eq(media.orgId, orgId), eq(media.productId, productId), inArray(media.id, wantedMediaIds)));
    const validSet = new Set(validMedia.map((m) => m.id));
    for (const [idx, item] of input.variants.entries()) {
      if (item.mediaId && !validSet.has(item.mediaId)) {
        throw userError(400, ["variants", idx, "mediaId"], "Media item not found on this product", "INVALID");
      }
    }
  }

  const wantedLocationIds = [
    ...new Set(
      input.variants.flatMap((v) => (v.locationStocks ?? []).map((l) => l.locationId)),
    ),
  ];
  const activeLocationById = new Map<string, string>();
  if (wantedLocationIds.length > 0) {
    const locRows = await tx.select({ id: locations.id, name: locations.name }).from(locations)
      .where(and(eq(locations.orgId, orgId), eq(locations.active, true), inArray(locations.id, wantedLocationIds)));
    for (const loc of locRows) activeLocationById.set(loc.id, loc.name);
    for (const [idx, item] of input.variants.entries()) {
      for (const [k, loc] of (item.locationStocks ?? []).entries()) {
        if (!activeLocationById.has(loc.locationId)) {
          throw userError(404, ["variants", idx, "locationStocks", k, "locationId"], "Location not found", "NOT_FOUND");
        }
      }
    }
  }

  const keptIds = new Set<string>();
  const resultVariants: { id: string; title: string; sku: string | null; priceMinor: string; mediaId: string | null; version: number }[] = [];

  for (const [idx, item] of input.variants.entries()) {
    const title = titleOf(item);
    const existing = matched[idx];
    let variantRow: typeof variants.$inferSelect;

    if (existing) {
      keptIds.add(existing.id);
      const [updated] = await tx.update(variants).set({
        title,
        position: idx + 1,
        priceMinor: item.priceMinor,
        ...(item.compareAtMinor !== undefined ? { compareAtMinor: item.compareAtMinor } : {}),
        ...(item.costMinor !== undefined ? { costMinor: item.costMinor } : {}),
        ...(item.sku !== undefined ? { sku: item.sku } : {}),
        ...(item.barcode !== undefined ? { barcode: item.barcode } : {}),
        ...(item.inventoryTracked !== undefined ? { inventoryTracked: item.inventoryTracked } : {}),
        ...(item.weightGrams !== undefined ? { weightGrams: item.weightGrams } : {}),
        ...(item.inventoryPolicy !== undefined ? { inventoryPolicy: item.inventoryPolicy } : {}),
        ...(item.mediaId !== undefined ? { mediaId: item.mediaId } : {}),
        version: existing.version + 1,
      }).where(and(eq(variants.orgId, orgId), eq(variants.id, existing.id))).returning();
      variantRow = updated;
      if (item.inventoryPolicy !== undefined) {
        await setLevelPolicy(tx, orgId, existing.id, item.inventoryPolicy);
      }
    } else {
      const [legacyId] = await allocateLegacyIds(tx, orgId);
      const [created] = await tx.insert(variants).values({
        orgId,
        id: randomUUIDv7(),
        legacyId,
        productId,
        title,
        position: idx + 1,
        priceMinor: item.priceMinor,
        compareAtMinor: item.compareAtMinor ?? null,
        costMinor: item.costMinor ?? null,
        sku: item.sku ?? null,
        barcode: item.barcode ?? null,
        inventoryTracked: item.inventoryTracked ?? true,
        weightGrams: item.weightGrams ?? null,
        inventoryPolicy: item.inventoryPolicy ?? "deny",
        mediaId: item.mediaId ?? null,
        currency,
      }).returning();
      keptIds.add(created.id);
      variantRow = created;
    }

    await tx.insert(variantOptionValues).values(item.options.map((pair) => {
      const ids = optionValueIds.get(`${pair.name}\0${pair.value}`)!;
      return { orgId, variantId: variantRow.id, optionId: ids.optionId, optionValueId: ids.valueId };
    }));

    // An untracked variant keeps no stock level, as createProductWithVariants does.
    const writeLocationOnHand = async (locationId: string, onHand: number, locationLabel?: string) => {
      const place = { orgId, variantId: variantRow.id, locationId };
      await tx.insert(inventoryLevels).values({ ...place, allowOversell: variantRow.inventoryPolicy === "continue" }).onConflictDoNothing();
      const [level] = await tx.select().from(inventoryLevels)
        .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantRow.id), eq(inventoryLevels.locationId, locationId))).for("no key update");
      // `onHand` is Shopify's total: the unavailable units stay as they are and the sellable pool takes the rest.
      const pool = sellableFor(level, onHand);
      const delta = pool - level.onHand;
      if (delta !== 0) {
        if (pool < 0 || (!level.allowOversell && pool < level.committed + level.reserved)) {
          const where = locationLabel ? ` at ${locationLabel}` : "";
          throw userError(409, ["variants", idx, "onHand"], `Cannot set ${onHand} on hand for ${title}${where}: ${level.committed} committed and ${unavailableTotal(level)} unavailable`, "INVALID");
        }
        await tx.insert(inventoryAdjustments).values({ ...place, id: randomUUIDv7(), onHandDelta: delta, reason: "correction" });
        await tx.update(inventoryLevels).set({ onHand: pool, version: sql`${inventoryLevels.version} + 1` })
          .where(and(eq(inventoryLevels.orgId, orgId), eq(inventoryLevels.variantId, variantRow.id), eq(inventoryLevels.locationId, locationId)));
      }
    };

    if (item.locationStocks !== undefined) {
      if (variantRow.inventoryTracked) {
        for (const loc of item.locationStocks) {
          await writeLocationOnHand(loc.locationId, loc.onHand, activeLocationById.get(loc.locationId));
        }
      }
    } else if (item.onHand !== undefined && item.onHand !== null && defaultLocation && variantRow.inventoryTracked) {
      await writeLocationOnHand(defaultLocation.id, item.onHand);
    }

    resultVariants.push({ id: variantRow.id, title: variantRow.title, sku: variantRow.sku, priceMinor: String(variantRow.priceMinor), mediaId: variantRow.mediaId, version: variantRow.version });
  }

  // Delete removed variants if unreferenced by orders or stock ledger history.
  const toDelete = existingVariants.filter((v) => !keptIds.has(v.id)).map((v) => v.id);
  if (toDelete.length > 0) {
    const referencedOrders = await tx.select({ variantId: orderLines.variantId }).from(orderLines)
      .where(and(eq(orderLines.orgId, orgId), inArray(orderLines.variantId, toDelete))).limit(1);
    const referencedStock = await tx.select({ variantId: inventoryAdjustments.variantId }).from(inventoryAdjustments)
      .where(and(eq(inventoryAdjustments.orgId, orgId), inArray(inventoryAdjustments.variantId, toDelete))).limit(1);
    if (referencedOrders.length > 0) {
      throw userError(409, ["variants"], "Cannot remove a variant that appears on an existing order", "INVALID");
    }
    if (referencedStock.length > 0) {
      throw userError(409, ["variants"], "Cannot remove a variant that already has stock ledger history; set its stock to 0 instead", "INVALID");
    }
    await tx.delete(inventoryLevels).where(and(eq(inventoryLevels.orgId, orgId), inArray(inventoryLevels.variantId, toDelete)));
    await tx.delete(variants).where(and(eq(variants.orgId, orgId), inArray(variants.id, toDelete)));
  }

  const [updatedProduct] = await tx.update(products).set({ updatedAt: sql`now()`, version: product.version + 1 })
    .where(and(eq(products.orgId, orgId), eq(products.id, productId))).returning();
  await queueProduct(tx, "products/update", updatedProduct);
  await syncProducts(tx, orgId, [productId]);

  return { ...summary(updatedProduct), variants: resultVariants };
}

export function productOptionsExecutors(write: Write): Executors {
  return {
    "cm.product_options.set": write(200, (tx, orgId, p: Params) =>
      setProductOptionsAndVariants(tx, orgId, p.productId as string, p.expectedVersion as number, productOptionsSetInput(p.body)),
    ),
  };
}

export function registerProductOptionsRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, write, id, version } = kit;
  // A row that reprices a variant it keeps is the change cm.price.set makes, so the request is measured as one: its largest price change in percent.
  app.put(`${org}/products/:productId/options`, write("cm.product_options.set", async (orgId, body, c) => {
    const input = productOptionsSetInput(body);
    const productId = id(c, "productId");
    const existing = await db.select({ id: variants.id, title: variants.title, priceMinor: variants.priceMinor }).from(variants)
      .where(and(eq(variants.orgId, orgId), eq(variants.productId, productId))).orderBy(asc(variants.position));
    return { productId, expectedVersion: version(c, body), body, ...largestPriceChange(input.variants, existing) };
  }));
}
