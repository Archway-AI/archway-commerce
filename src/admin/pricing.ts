// Pricing writes for the admin API: discounts, shipping zones and rates, scheduled sale prices, the shop's tax mode. Each function runs inside
// the caller's transaction, locks the row it changes, compares the caller's expected version with the row's, bumps the version, and queues an
// outbox row (topic `<area>/<verb>`) in the same transaction. None of these topics is a storefront topic, so the storefront deliverer does not
// send them; they are for the event catalogue and the connectors that read the outbox later.
// The governed actions that run these functions are named in src/governance/actions.ts and wired in pricing-executors.ts.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { collections, customers, discountCodes, outbox, products, scheduledPrices, shippingRates, shippingZones, shops, shopSettingsRows, variants } from "../db/schema.ts";
import { requireProfile } from "../fulfillment/profiles.ts";
import { requireVersion } from "./catalog.ts";
import { required, WriteError } from "./input.ts";
import type { DiscountPatch, RatePatch, ScheduledPricePatch, ZonePatch } from "./pricing-input.ts";


type DiscountRow = typeof discountCodes.$inferSelect;
type ZoneRow = typeof shippingZones.$inferSelect;
type RateRow = typeof shippingRates.$inferSelect;
type ScheduledRow = typeof scheduledPrices.$inferSelect;

const str = (value: bigint | null) => (value === null ? null : value.toString());
const iso = (date: Date | null) => (date === null ? null : date.toISOString());

async function queue(tx: Tx, orgId: string, topic: string, payload: Record<string, unknown>) {
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload });
}

// ---- discounts ----------------------------------------------------------------------------------

export const discountView = (d: DiscountRow) => ({
  id: d.id, version: d.version, method: d.method, code: d.code, title: d.title, kind: d.kind, class: d.class,
  combinesWith: { product: d.combinesWithProduct, order: d.combinesWithOrder, shipping: d.combinesWithShipping },
  percentOff: d.percentOff, amountOffMinor: str(d.amountOffMinor), currency: d.currency,
  minSubtotalMinor: d.minSubtotalMinor.toString(), minQuantity: d.minQuantity,
  appliesTo: d.appliesTo, productIds: d.productIds, collectionIds: d.collectionIds, customerIds: d.customerIds, oncePerCustomer: d.oncePerCustomer,
  buyQuantity: d.buyQuantity, getQuantity: d.getQuantity, getAppliesTo: d.getAppliesTo, getProductIds: d.getProductIds, getCollectionIds: d.getCollectionIds,
  maxShippingMinor: str(d.maxShippingMinor), countries: d.countries, startsAt: iso(d.startsAt), endsAt: iso(d.endsAt), usageLimit: d.usageLimit, usedCount: d.usedCount, active: d.active,
  recurringCycleLimit: d.recurringCycleLimit,
});

const eventOf = (d: DiscountRow) => ({ id: d.id, method: d.method, code: d.code, title: d.title, kind: d.kind, class: d.class, active: d.active });

const defaultClass = (kind: DiscountRow["kind"]) => (kind === "free_shipping" ? "shipping" : kind === "buy_x_get_y" ? "product" : "order");

async function checkExist(tx: Tx, orgId: string, what: string, wanted: string[], table: "products" | "collections" | "customers") {
  if (!wanted.length) return;
  const unique = [...new Set(wanted)];
  const t = table === "products" ? products : table === "collections" ? collections : customers;
  const found = await tx.select({ id: t.id }).from(t).where(and(eq(t.orgId, orgId), inArray(t.id, unique)));
  if (found.length !== unique.length) throw new WriteError(400, `${what} lists an id that is not in this shop`);
}

/** A minimum subtotal is money, and the table wants a currency beside it (cm__discount_codes_check3): a discount that names none uses the shop's. */
async function withCurrency<T extends { minSubtotalMinor: bigint; currency: string | null }>(tx: Tx, orgId: string, d: T): Promise<T> {
  if (d.minSubtotalMinor === 0n || d.currency) return d;
  const [shop] = await tx.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  return { ...d, currency: shop?.currency ?? null };
}

/** Checks a whole discount, as it will be stored. The database's CHECKs say the same; this says it in words. */
async function validateDiscount(tx: Tx, orgId: string, d: Omit<DiscountRow, "orgId" | "id" | "version" | "usedCount">) {
  if (d.method === "code") {
    if (!d.code) throw new WriteError(400, "code is required for a discount code");
  } else {
    if (d.code) throw new WriteError(400, "an automatic discount has no code");
    if (!d.title) throw new WriteError(400, "title is required for an automatic discount");
    if (d.usageLimit !== null) throw new WriteError(400, "an automatic discount has no usage limit");
    if (d.oncePerCustomer) throw new WriteError(400, "oncePerCustomer applies to codes only");
  }
  if ((d.kind === "free_shipping") !== (d.class === "shipping")) throw new WriteError(400, "class must be shipping for free_shipping, and only for it");
  if (d.kind === "buy_x_get_y" && d.class !== "product") throw new WriteError(400, "buy_x_get_y is a product-class discount");
  if (d.kind === "percentage") {
    if (d.percentOff === null || Number(d.percentOff) <= 0) throw new WriteError(400, "percentOff is required and must be above 0");
    if (d.amountOffMinor !== null) throw new WriteError(400, "a percentage discount takes no amountOffMinor");
  } else if (d.kind === "fixed_amount") {
    if (d.amountOffMinor === null || d.amountOffMinor <= 0n) throw new WriteError(400, "amountOffMinor is required and must be above 0");
    if (!d.currency) throw new WriteError(400, "currency is required for a fixed amount");
    if (d.percentOff !== null) throw new WriteError(400, "a fixed-amount discount takes no percentOff");
  } else if (d.kind === "buy_x_get_y") {
    if (!d.buyQuantity || !d.getQuantity) throw new WriteError(400, "buyQuantity and getQuantity are required, and must be above 0");
    if (d.percentOff === null || Number(d.percentOff) <= 0) throw new WriteError(400, "percentOff is required: the share taken off the items you get (100 is free)");
    if (d.amountOffMinor !== null) throw new WriteError(400, "buy_x_get_y takes no amountOffMinor");
  } else if (d.percentOff !== null || d.amountOffMinor !== null) {
    throw new WriteError(400, "a free-shipping discount takes no percentOff or amountOffMinor");
  }
  if (d.appliesTo === "products" && !d.productIds.length) throw new WriteError(400, "appliesTo products needs productIds");
  if (d.appliesTo === "collections" && !d.collectionIds.length) throw new WriteError(400, "appliesTo collections needs collectionIds");
  if (d.getAppliesTo === "products" && !d.getProductIds.length) throw new WriteError(400, "getAppliesTo products needs getProductIds");
  if (d.getAppliesTo === "collections" && !d.getCollectionIds.length) throw new WriteError(400, "getAppliesTo collections needs getCollectionIds");
  if (d.countries.length && d.kind !== "free_shipping") throw new WriteError(400, "countries applies to free shipping only");
  if (d.endsAt && d.endsAt <= d.startsAt) throw new WriteError(400, "endsAt must be after startsAt");
  await checkExist(tx, orgId, "productIds", [...d.productIds, ...d.getProductIds], "products");
  await checkExist(tx, orgId, "collectionIds", [...d.collectionIds, ...d.getCollectionIds], "collections");
  await checkExist(tx, orgId, "customerIds", d.customerIds, "customers");
}

export async function createDiscount(tx: Tx, orgId: string, patch: DiscountPatch) {
  const kind = required(patch.kind, "kind");
  const method = patch.method ?? "code";
  const { combinesWith, ...rest } = patch;
  const row = {
    method, kind, class: patch.class ?? defaultClass(kind),
    code: patch.code ?? null,
    title: patch.title ?? (method === "code" ? (patch.code ?? null) : null),
    // Shopify: a new discount combines with nothing; each class is opted into. (The column default stays true, which is how rows made before this behaved.)
    combinesWithProduct: combinesWith?.product ?? false, combinesWithOrder: combinesWith?.order ?? false, combinesWithShipping: combinesWith?.shipping ?? false,
    percentOff: rest.percentOff ?? null,
    amountOffMinor: rest.amountOffMinor ?? null, currency: rest.currency ?? null,
    minSubtotalMinor: rest.minSubtotalMinor ?? 0n, minQuantity: rest.minQuantity ?? 0,
    appliesTo: rest.appliesTo ?? "all", productIds: rest.productIds ?? [], collectionIds: rest.collectionIds ?? [], customerIds: rest.customerIds ?? [],
    oncePerCustomer: rest.oncePerCustomer ?? false,
    buyQuantity: rest.buyQuantity ?? null, getQuantity: rest.getQuantity ?? null,
    getAppliesTo: rest.getAppliesTo ?? "all", getProductIds: rest.getProductIds ?? [], getCollectionIds: rest.getCollectionIds ?? [],
    maxShippingMinor: rest.maxShippingMinor ?? null, countries: [...new Set(rest.countries ?? [])], startsAt: rest.startsAt ?? new Date(), endsAt: rest.endsAt ?? null,
    usageLimit: rest.usageLimit ?? null, active: rest.active ?? true, recurringCycleLimit: rest.recurringCycleLimit ?? null,
  };
  const stored = await withCurrency(tx, orgId, row);
  await validateDiscount(tx, orgId, stored);
  const [created] = await tx.insert(discountCodes).values({ ...stored, orgId, id: randomUUIDv7() }).returning();
  await queue(tx, orgId, "discounts/create", eventOf(created));
  return discountView(created);
}

async function lockDiscount(tx: Tx, orgId: string, id: string) {
  const [row] = await tx.select().from(discountCodes).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.id, id))).for("no key update");
  if (!row) throw new WriteError(404, "Discount not found");
  return row;
}

export async function updateDiscount(tx: Tx, orgId: string, id: string, expected: number, patch: DiscountPatch) {
  const current = await lockDiscount(tx, orgId, id);
  requireVersion(expected, current.version);
  if (patch.method !== undefined && patch.method !== current.method) throw new WriteError(400, "method cannot be changed; create a new discount");
  if (patch.kind !== undefined && patch.kind !== current.kind) throw new WriteError(400, "kind cannot be changed; create a new discount");
  if (patch.code !== undefined && patch.code !== current.code) throw new WriteError(400, "a code cannot be changed; create a new discount and deactivate this one");
  // The limit applies to each code: the first code and every code added in bulk (db/0738).
  const [{ most }] = (await tx.execute<{ most: number }>(sql`select coalesce(max(used_count), 0)::int as most from base.cm__discount_redeem_codes where org_id = ${orgId} and discount_id = ${id}`)).rows;
  const used = Math.max(current.usedCount, most);
  if (patch.usageLimit != null && patch.usageLimit < used) throw new WriteError(409, `usageLimit is below the ${used} uses already counted`);
  const { combinesWith, method: _m, kind: _k, code: _c, ...rest } = patch;
  const next = {
    ...current,
    ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)),
    class: patch.class ?? current.class,
    combinesWithProduct: combinesWith?.product ?? current.combinesWithProduct,
    combinesWithOrder: combinesWith?.order ?? current.combinesWithOrder,
    combinesWithShipping: combinesWith?.shipping ?? current.combinesWithShipping,
  } as DiscountRow;
  const stored = await withCurrency(tx, orgId, next);
  await validateDiscount(tx, orgId, stored);
  const { orgId: _o, id: _i, version: _v, usedCount: _u, ...values } = stored;
  const [row] = await tx.update(discountCodes).set({ ...values, version: current.version + 1 })
    .where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.id, id))).returning();
  await queue(tx, orgId, "discounts/update", eventOf(row));
  return discountView(row);
}

export async function deleteDiscount(tx: Tx, orgId: string, id: string, expected: number) {
  const current = await lockDiscount(tx, orgId, id);
  requireVersion(expected, current.version);
  // An order that used the discount keeps a row that points here: the database refuses the delete (409), and the discount is deactivated instead.
  await tx.delete(discountCodes).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.id, id)));
  await queue(tx, orgId, "discounts/delete", eventOf(current));
  return { id, deleted: true };
}

export async function listDiscounts(db: Db, orgId: string, where?: import("drizzle-orm").SQL) {
  const rows = await db.select().from(discountCodes).where(and(eq(discountCodes.orgId, orgId), where)).orderBy(asc(discountCodes.method), asc(discountCodes.code), asc(discountCodes.id));
  return { discounts: rows.map(discountView) };
}

export async function getDiscount(db: Db, orgId: string, id: string) {
  const [row] = await db.select().from(discountCodes).where(and(eq(discountCodes.orgId, orgId), eq(discountCodes.id, id)));
  if (!row) throw new WriteError(404, "Discount not found");
  return discountView(row);
}

// ---- shipping zones and rates -----------------------------------------------------------------

export const rateView = (r: RateRow) => ({
  id: r.id, version: r.version, zoneId: r.zoneId, name: r.name, kind: r.kind, amountMinor: r.amountMinor.toString(),
  minWeightGrams: r.minWeightGrams, maxWeightGrams: r.maxWeightGrams, minSubtotalMinor: str(r.minSubtotalMinor), maxSubtotalMinor: str(r.maxSubtotalMinor),
  freeOverMinor: str(r.freeOverMinor), position: r.position, active: r.active,
});
const zoneView = (z: ZoneRow, rates: RateRow[]) => ({
  id: z.id, version: z.version, name: z.name, position: z.position, countries: z.countries, regions: z.regions, active: z.active, profileId: z.profileId,
  rates: rates.filter((r) => r.zoneId === z.id).map(rateView),
});

export async function createZone(tx: Tx, orgId: string, patch: ZonePatch) {
  await requireProfile(tx, orgId, patch.profileId);
  const [zone] = await tx.insert(shippingZones).values({
    orgId, id: randomUUIDv7(), name: required(patch.name, "name"), countries: required(patch.countries, "countries"),
    regions: patch.regions ?? [], position: patch.position ?? 0, active: patch.active ?? true, profileId: patch.profileId ?? null,
  }).returning();
  if (zone.regions.some((r) => !zone.countries.includes(r.slice(0, 2)))) throw new WriteError(400, "a region is in a country the zone does not list");
  await queue(tx, orgId, "shipping_zones/create", { id: zone.id, name: zone.name, countries: zone.countries, regions: zone.regions });
  return zoneView(zone, []);
}

async function lockZone(tx: Tx, orgId: string, id: string) {
  const [zone] = await tx.select().from(shippingZones).where(and(eq(shippingZones.orgId, orgId), eq(shippingZones.id, id))).for("no key update");
  if (!zone) throw new WriteError(404, "Shipping zone not found");
  return zone;
}

export async function updateZone(tx: Tx, orgId: string, id: string, expected: number, patch: ZonePatch) {
  const current = await lockZone(tx, orgId, id);
  requireVersion(expected, current.version);
  await requireProfile(tx, orgId, patch.profileId);
  const countries = patch.countries ?? current.countries;
  const regions = patch.regions ?? current.regions;
  if (regions.some((r) => !countries.includes(r.slice(0, 2)))) throw new WriteError(400, "a region is in a country the zone does not list");
  const [zone] = await tx.update(shippingZones).set({ ...patch, version: current.version + 1 })
    .where(and(eq(shippingZones.orgId, orgId), eq(shippingZones.id, id))).returning();
  const rates = await tx.select().from(shippingRates).where(and(eq(shippingRates.orgId, orgId), eq(shippingRates.zoneId, id)));
  await queue(tx, orgId, "shipping_zones/update", { id: zone.id, name: zone.name, countries: zone.countries, regions: zone.regions, active: zone.active });
  return zoneView(zone, rates);
}

export async function deleteZone(tx: Tx, orgId: string, id: string, expected: number) {
  const current = await lockZone(tx, orgId, id);
  requireVersion(expected, current.version);
  await tx.delete(shippingZones).where(and(eq(shippingZones.orgId, orgId), eq(shippingZones.id, id))); // its rates go with it
  await queue(tx, orgId, "shipping_zones/delete", { id, name: current.name });
  return { id, deleted: true };
}

export async function listShipping(db: Db, orgId: string) {
  const [shop] = await db.select({ flat: shops.flatShippingMinor }).from(shops).where(eq(shops.orgId, orgId));
  if (!shop) throw new WriteError(404, "Shop not found");
  const zones = await db.select().from(shippingZones).where(eq(shippingZones.orgId, orgId)).orderBy(asc(shippingZones.position), asc(shippingZones.id));
  const rates = await db.select().from(shippingRates).where(eq(shippingRates.orgId, orgId)).orderBy(asc(shippingRates.position), asc(shippingRates.id));
  return {
    // A shop with no zones charges this one rate everywhere (the engine's fallback).
    fallbackFlatMinor: shop.flat.toString(),
    zones: zones.map((z) => zoneView(z, rates)),
    pickup: rates.filter((r) => r.zoneId === null).map(rateView),
  };
}

function checkRate(r: { kind: RateRow["kind"]; minWeightGrams: number | null; maxWeightGrams: number | null; minSubtotalMinor: bigint | null; maxSubtotalMinor: bigint | null }) {
  if (r.kind === "weight" && r.minWeightGrams === null && r.maxWeightGrams === null) throw new WriteError(400, "a weight rate needs minWeightGrams or maxWeightGrams");
  if (r.kind === "price" && r.minSubtotalMinor === null && r.maxSubtotalMinor === null) throw new WriteError(400, "a price rate needs minSubtotalMinor or maxSubtotalMinor");
  if (r.minWeightGrams !== null && r.maxWeightGrams !== null && r.minWeightGrams > r.maxWeightGrams) throw new WriteError(400, "minWeightGrams is above maxWeightGrams");
  if (r.minSubtotalMinor !== null && r.maxSubtotalMinor !== null && r.minSubtotalMinor > r.maxSubtotalMinor) throw new WriteError(400, "minSubtotalMinor is above maxSubtotalMinor");
}

/** `zoneId` null makes a local-pickup rate: the shop's, offered whatever the destination. */
export async function createRate(tx: Tx, orgId: string, zoneId: string | null, patch: RatePatch) {
  if (zoneId) await lockZone(tx, orgId, zoneId);
  const kind = zoneId === null ? "pickup" : (patch.kind ?? "flat");
  const row = {
    name: required(patch.name, "name"), kind, amountMinor: zoneId === null ? (patch.amountMinor ?? 0n) : required(patch.amountMinor, "amountMinor"),
    minWeightGrams: patch.minWeightGrams ?? null, maxWeightGrams: patch.maxWeightGrams ?? null,
    minSubtotalMinor: patch.minSubtotalMinor ?? null, maxSubtotalMinor: patch.maxSubtotalMinor ?? null, freeOverMinor: patch.freeOverMinor ?? null,
  } as const;
  checkRate(row);
  const [rate] = await tx.insert(shippingRates).values({ ...row, orgId, id: randomUUIDv7(), zoneId, position: patch.position ?? 0, active: patch.active ?? true }).returning();
  await queue(tx, orgId, "shipping_rates/create", { id: rate.id, zoneId: rate.zoneId, name: rate.name, kind: rate.kind, amountMinor: rate.amountMinor.toString() });
  return rateView(rate);
}

async function lockRate(tx: Tx, orgId: string, id: string) {
  const [rate] = await tx.select().from(shippingRates).where(and(eq(shippingRates.orgId, orgId), eq(shippingRates.id, id))).for("no key update");
  if (!rate) throw new WriteError(404, "Shipping rate not found");
  return rate;
}

export async function updateRate(tx: Tx, orgId: string, id: string, expected: number, patch: RatePatch) {
  const current = await lockRate(tx, orgId, id);
  requireVersion(expected, current.version);
  if (current.kind === "pickup" && patch.kind !== undefined) throw new WriteError(400, "a pickup rate's kind cannot be changed");
  const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
  const next = { ...current, ...defined } as RateRow;
  checkRate(next);
  const [rate] = await tx.update(shippingRates).set({ ...defined, version: current.version + 1 }).where(and(eq(shippingRates.orgId, orgId), eq(shippingRates.id, id))).returning();
  await queue(tx, orgId, "shipping_rates/update", { id: rate.id, zoneId: rate.zoneId, name: rate.name, kind: rate.kind, amountMinor: rate.amountMinor.toString(), active: rate.active });
  return rateView(rate);
}

export async function deleteRate(tx: Tx, orgId: string, id: string, expected: number) {
  const current = await lockRate(tx, orgId, id);
  requireVersion(expected, current.version);
  await tx.delete(shippingRates).where(and(eq(shippingRates.orgId, orgId), eq(shippingRates.id, id)));
  await queue(tx, orgId, "shipping_rates/delete", { id, zoneId: current.zoneId, name: current.name });
  return { id, deleted: true };
}

// ---- scheduled prices -------------------------------------------------------------------------

export const scheduledView = (s: ScheduledRow) => ({
  id: s.id, version: s.version, variantId: s.variantId, priceMinor: s.priceMinor.toString(), startsAt: s.startsAt.toISOString(), endsAt: iso(s.endsAt), note: s.note,
});
const scheduledEvent = (s: ScheduledRow) => ({ id: s.id, variantId: s.variantId, priceMinor: s.priceMinor.toString(), startsAt: s.startsAt.toISOString(), endsAt: iso(s.endsAt) });

async function variantPrice(tx: Tx, orgId: string, variantId: string, approvedListPrice: number) {
  const [variant] = await tx.select({ price: variants.priceMinor }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, variantId))).for("share");
  if (!variant) throw new WriteError(404, "Variant not found");
  if (!Number.isSafeInteger(approvedListPrice) || variant.price !== BigInt(approvedListPrice)) {
    throw new WriteError(409, "The variant list price has changed. Submit the scheduled price again for evaluation.");
  }
  return variant.price;
}

function checkScheduled(price: bigint, list: bigint, startsAt: Date, endsAt: Date | null) {
  if (price >= list) throw new WriteError(400, `priceMinor must be below the variant's price (${list}); a scheduled price is a sale`);
  if (endsAt && endsAt <= startsAt) throw new WriteError(400, "endsAt must be after startsAt");
}

export async function createScheduledPrice(tx: Tx, orgId: string, variantId: string, patch: ScheduledPricePatch, approvedListPrice: number) {
  const list = await variantPrice(tx, orgId, variantId, approvedListPrice);
  const priceMinor = required(patch.priceMinor, "priceMinor");
  const startsAt = required(patch.startsAt, "startsAt");
  checkScheduled(priceMinor, list, startsAt, patch.endsAt ?? null);
  const [row] = await tx.insert(scheduledPrices).values({ orgId, id: randomUUIDv7(), variantId, priceMinor, startsAt, endsAt: patch.endsAt ?? null, note: patch.note ?? null }).returning();
  await queue(tx, orgId, "scheduled_prices/create", scheduledEvent(row));
  return scheduledView(row);
}

async function lockScheduled(tx: Tx, orgId: string, id: string) {
  const [row] = await tx.select().from(scheduledPrices).where(and(eq(scheduledPrices.orgId, orgId), eq(scheduledPrices.id, id))).for("no key update");
  if (!row) throw new WriteError(404, "Scheduled price not found");
  return row;
}

export async function updateScheduledPrice(tx: Tx, orgId: string, id: string, expected: number, patch: ScheduledPricePatch, approvedListPrice: number) {
  const current = await lockScheduled(tx, orgId, id);
  requireVersion(expected, current.version);
  const list = await variantPrice(tx, orgId, current.variantId, approvedListPrice);
  const next = { priceMinor: patch.priceMinor ?? current.priceMinor, startsAt: patch.startsAt ?? current.startsAt, endsAt: patch.endsAt === undefined ? current.endsAt : patch.endsAt };
  checkScheduled(next.priceMinor, list, next.startsAt, next.endsAt);
  const [row] = await tx.update(scheduledPrices).set({ ...next, note: patch.note === undefined ? current.note : patch.note, version: current.version + 1 })
    .where(and(eq(scheduledPrices.orgId, orgId), eq(scheduledPrices.id, id))).returning();
  await queue(tx, orgId, "scheduled_prices/update", scheduledEvent(row));
  return scheduledView(row);
}

export async function deleteScheduledPrice(tx: Tx, orgId: string, id: string, expected: number, approvedListPrice: number) {
  const current = await lockScheduled(tx, orgId, id);
  requireVersion(expected, current.version);
  await variantPrice(tx, orgId, current.variantId, approvedListPrice);
  await tx.delete(scheduledPrices).where(and(eq(scheduledPrices.orgId, orgId), eq(scheduledPrices.id, id)));
  await queue(tx, orgId, "scheduled_prices/delete", scheduledEvent(current));
  return { id, deleted: true };
}

export async function listScheduledPrices(db: Db, orgId: string, variantId?: string) {
  const rows = await db.select().from(scheduledPrices)
    .where(and(eq(scheduledPrices.orgId, orgId), variantId ? eq(scheduledPrices.variantId, variantId) : undefined))
    .orderBy(asc(scheduledPrices.variantId), asc(scheduledPrices.startsAt), asc(scheduledPrices.id));
  return { scheduledPrices: rows.map(scheduledView) };
}

// ---- tax -----------------------------------------------------------------------------------------

export async function setTaxMode(tx: Tx, orgId: string, mode: "none" | "stripe_tax") {
  const [shop] = await tx.select({ mode: shops.taxMode }).from(shops).where(eq(shops.orgId, orgId)).for("no key update");
  if (!shop) throw new WriteError(404, "Shop not found");
  if (shop.mode !== mode) {
    await tx.update(shops).set({ taxMode: mode, version: sql`${shops.version} + 1` }).where(eq(shops.orgId, orgId));
    await queue(tx, orgId, "shop/update", { taxMode: mode, previousTaxMode: shop.mode });
  }
  return { taxMode: mode };
}

export async function getTaxMode(db: Db, orgId: string) {
  const [shop] = await db.select({
    mode: shops.taxMode,
    provider: sql<string | null>`coalesce(${shopSettingsRows.settings} ->> 'tax.provider', ${shops.taxProvider})`,
  }).from(shops).leftJoin(shopSettingsRows, eq(shopSettingsRows.orgId, shops.orgId)).where(eq(shops.orgId, orgId));
  if (!shop) throw new WriteError(404, "Shop not found");
  const external = shop.provider === "avalara" || shop.provider === "anrok";
  return { taxMode: shop.mode, ...(external ? { activeTaxProvider: shop.provider } : {}) };
}
