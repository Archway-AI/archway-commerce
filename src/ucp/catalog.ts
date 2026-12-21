// Storefront Catalog over UCP: search_catalog, lookup_catalog, get_product. Everything comes from the catalog port the Storefront API uses (the same
// visibility rules, the same availability, the same filters and counts); prices are the variants' stored minor units, which the pricing engine
// also starts from. Nothing here counts stock for a shopper: a variant is available, limited or out of stock, never a number.
import { and, eq, inArray, sql } from "drizzle-orm";
import { computeFilters, readFilterSettings } from "../catalog/facets.ts";
import { createCatalogPort } from "../catalog/port.ts";
import type { Product, ProductFilter, Variant } from "../catalog/port.ts";
import type { Db } from "../db/client.ts";
import { inventoryLevels, locations, variants as variantsTable } from "../db/schema.ts";
import { fractionDigits, gid, inboundGid, parseGid } from "../format.ts";
import { CAP, errorResult, EXT_FACETS, notFound, ucp } from "./envelope.ts";
import type { Message } from "./envelope.ts";
import { stillOf } from "../catalog/media-view.ts";

export type CatalogDeps = { db: Db; orgId: string; storefrontUrl: string };
type Json = Record<string, any>;

export class InvalidParams extends Error {}

const MAX_LOOKUP = 10;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 250;
/** At or below this many available units a variant is reported `limited`. The number itself is never sent. */
export const LIMITED_AT = 5;

/** Whether a gid's number fits the bigint column it is looked up in: a longer one names nothing, and must not reach the database. */
export const fitsBigint = (digits: string): boolean => BigInt(digits) <= 9_223_372_036_854_775_807n;

const productGid = (p: { legacyId: string }) => gid("Product", p.legacyId);
const variantGid = (v: { legacyId: string }) => gid("ProductVariant", v.legacyId);
const amount = (minor: string | bigint) => Number(minor);

/** variant uuid -> units a shopper could buy; null when the variant is not stock-limited. Internal: only the band below ever leaves this server. */
export async function stockUnits(db: Db, orgId: string, where: ReturnType<typeof inArray> | ReturnType<typeof eq>): Promise<Map<string, number | null>> {
  const rows = await db.select({ id: variantsTable.id, tracked: variantsTable.inventoryTracked, policy: variantsTable.inventoryPolicy, available: sql<number>`coalesce(sum(case when ${locations.active} and ${locations.fulfillsOnlineOrders} then ${inventoryLevels.onHand} - ${inventoryLevels.committed} - ${inventoryLevels.reserved} else 0 end), 0)::int` })
    .from(variantsTable)
    .leftJoin(inventoryLevels, and(eq(inventoryLevels.orgId, variantsTable.orgId), eq(inventoryLevels.variantId, variantsTable.id)))
    .leftJoin(locations, and(eq(locations.orgId, inventoryLevels.orgId), eq(locations.id, inventoryLevels.locationId)))
    .where(and(eq(variantsTable.orgId, orgId), where)).groupBy(variantsTable.id, variantsTable.inventoryTracked, variantsTable.inventoryPolicy);
  return new Map(rows.map((r) => [r.id, !r.tracked || r.policy === "continue" ? null : Math.max(0, r.available)]));
}

/** variant uuid -> in stock, limited or out of stock. */
async function stockBands(db: Db, orgId: string, ids: string[]): Promise<Map<string, "in_stock" | "limited" | "out_of_stock">> {
  if (!ids.length) return new Map();
  const units = await stockUnits(db, orgId, inArray(variantsTable.id, ids));
  return new Map([...units].map(([id, n]) => [id, n === null ? "in_stock" : n <= 0 ? "out_of_stock" : n <= LIMITED_AT ? "limited" : "in_stock"]));
}

const plainText = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

type Band = "in_stock" | "limited" | "out_of_stock";
function variantView(p: Product, v: Variant, bands: Map<string, Band>, inputs?: { id: string; match: "exact" | "featured" }[]): Json {
  const band = bands.get(v.id) ?? (v.available ? "in_stock" : "out_of_stock");
  return {
    id: variantGid(v), ...(v.sku ? { sku: v.sku } : {}), title: v.title,
    price: { amount: amount(v.priceMinor), currency: v.currency },
    ...(v.compareAtMinor !== null && amount(v.compareAtMinor) > amount(v.priceMinor) ? { list_price: { amount: amount(v.compareAtMinor), currency: v.currency } } : {}),
    availability: { available: v.available, status: band },
    options: p.options.map((o, i) => ({ name: o.name, label: o.values[v.valueIndexes[i]]?.name ?? "" })),
    ...(inputs ? { inputs } : {}),
  };
}

function productView(p: Product, shopUrl: string, bands: Map<string, Band>, variantsShown: { v: Variant; inputs?: { id: string; match: "exact" | "featured" }[] }[]): Json {
  const own = p.variants;
  const prices = own.map((v) => amount(v.priceMinor));
  const currency = own[0]?.currency ?? "";
  const mediaById = new Map(p.media.map((m) => [m.id, m]));
  return {
    id: productGid(p), handle: p.handle, title: p.title,
    description: { plain: p.description || plainText(p.descriptionHtml), html: p.descriptionHtml },
    url: `${shopUrl}/products/${p.handle}`,
    ...(p.vendor ? { vendor: p.vendor } : {}),
    ...(p.category ? { categories: [{ value: `gid://shopify/TaxonomyCategory/${p.category.id}`, taxonomy: "shopify" }] } : {}),
    price_range: { min: { amount: Math.min(...prices), currency }, max: { amount: Math.max(...prices), currency } },
    media: p.media.filter((m) => m.kind === "image").map((m) => ({ type: "image", url: m.url, ...(m.alt ? { alt_text: m.alt } : {}) })),
    options: p.options.map((o) => ({ name: o.name, values: o.values.map((val) => ({ label: val.name })) })),
    variants: variantsShown.map(({ v, inputs }) => {
      const view = variantView(p, v, bands, inputs);
      const own = v.mediaId ? mediaById.get(v.mediaId) : undefined;
      const media = own && stillOf(own);
      return media ? { ...view, media: [{ type: "image", url: media.url, ...(media.alt ? { alt_text: media.alt } : {}) }] } : view;
    }),
  };
}

const encodeCursor = (offset: number) => Buffer.from(JSON.stringify({ o: offset })).toString("base64");
function decodeCursor(cursor: unknown): number {
  if (cursor === undefined || cursor === null || cursor === "") return 0;
  try {
    const n = JSON.parse(Buffer.from(String(cursor), "base64").toString("utf8")).o;
    if (Number.isInteger(n) && n >= 0) return n;
  } catch { /* fall through */ }
  throw new InvalidParams("pagination.cursor is not one this server issued");
}

/** UCP search filters -> the Storefront API's product filters. Prices are minor units in the context currency; the port takes major units. */
function filtersOf(raw: Json | undefined, currency: string): ProductFilter[] {
  const out: ProductFilter[] = [];
  if (!raw) return out;
  const known = new Set(["categories", "price", "available", "product_type", "vendor", "tag"]);
  for (const k of Object.keys(raw)) if (!known.has(k)) throw new InvalidParams(`filters.${k} is not supported; supported: ${[...known].join(", ")}`);
  if (raw.categories !== undefined) {
    if (!Array.isArray(raw.categories) || raw.categories.some((c) => typeof c !== "string")) throw new InvalidParams("filters.categories must be an array of strings");
    for (const c of raw.categories as string[]) out.push({ category: { id: c } });
  }
  if (raw.price !== undefined) {
    if (!raw.price || typeof raw.price !== "object" || Array.isArray(raw.price)) throw new InvalidParams("filters.price must be an object with min and max");
    const scale = 10 ** fractionDigits(currency);
    const { min, max } = raw.price as Json;
    for (const [n, v] of [["min", min], ["max", max]] as const) if (v !== undefined && (!Number.isInteger(v) || v < 0)) throw new InvalidParams(`filters.price.${n} must be a whole number of minor units`);
    out.push({ price: { min: min === undefined ? null : min / scale, max: max === undefined ? null : max / scale } });
  }
  if (raw.available !== undefined) out.push({ available: Boolean(raw.available) });
  if (typeof raw.product_type === "string") out.push({ productType: raw.product_type });
  if (typeof raw.vendor === "string") out.push({ productVendor: raw.vendor });
  if (typeof raw.tag === "string") out.push({ tag: raw.tag });
  return out;
}

function contextOf(args: Json): Json {
  const c = args.context;
  if (c !== undefined && (typeof c !== "object" || c === null || Array.isArray(c))) throw new InvalidParams("context must be an object");
  return (c as Json) ?? {};
}

export async function searchCatalog(deps: CatalogDeps, args: Json) {
  const catalog = (args.catalog ?? {}) as Json;
  const port = createCatalogPort(deps.db, deps.orgId);
  const shop = await port.shop();
  const query = catalog.query;
  if (query !== undefined && typeof query !== "string") throw new InvalidParams("catalog.query must be a string");
  const filters = filtersOf(catalog.filters, shop.currency);
  if (!query?.trim() && !filters.length) throw new InvalidParams("search_catalog needs a query or filters");
  const page = (catalog.pagination ?? {}) as Json;
  const limit = page.limit === undefined ? DEFAULT_LIMIT : page.limit;
  if (!Number.isInteger(limit) || limit < 1) throw new InvalidParams("pagination.limit must be a whole number of at least 1");
  const size = Math.min(limit, MAX_LIMIT);
  const offset = decodeCursor(page.cursor);
  const q = { search: query?.trim() || null, filters };
  const w = await port.listWindow(q, { take: "start", count: size, skip: offset });
  const slice = [...w.at.entries()].sort(([a], [b]) => a - b).map(([, ref]) => ref);
  const found = (await port.products({ ids: slice.map((r) => r.id) })).filter((p): p is Product => p !== null);
  const bands = await stockBands(deps.db, deps.orgId, found.flatMap((p) => p.variants.map((v) => v.id)));
  const settings = await readFilterSettings(deps.db, deps.orgId);
  const facets = await computeFilters(deps.db, deps.orgId, shop.currency, q, settings);
  const more = offset + size < w.total!;
  return {
    ucp: ucp(CAP.search, { also: facets.length ? [EXT_FACETS] : [] }),
    products: found.map((p) => productView(p, deps.storefrontUrl, bands, [...p.variants].filter((v) => v.available).concat(p.variants.filter((v) => !v.available)).slice(0, 3).map((v) => ({ v })))),
    // The counts are the Storefront API's: a value's count is the products matching every other active filter, so a facet never promises an empty page.
    ...(facets.length ? { facets: facets.map((f) => ({ id: f.id, label: f.label, type: f.type, values: f.values.map((v) => ({ id: v.id, label: v.label, count: v.count, input: JSON.parse(v.input) })) })) } : {}),
    pagination: { has_next_page: more, ...(more ? { cursor: encodeCursor(offset + size) } : {}), total_count: w.total },
  };
}

type Resolved = { product: Product; variant: Variant | null };
export async function resolveIds(deps: CatalogDeps, ids: string[]): Promise<Map<string, Resolved>> {
  const port = createCatalogPort(deps.db, deps.orgId);
  const out = new Map<string, Resolved>();
  const productIds: string[] = [];
  const parsed = new Map(ids.map((id) => {
    const g = parseGid(id);
    return [id, g && fitsBigint(g.id) ? g : null] as const;
  }));
  for (const g of parsed.values()) if (g?.type === "Product") productIds.push(g.id);
  const byLegacy = new Map<string, Product>();
  for (const p of (await port.products({ legacyIds: productIds })).filter((x): x is Product => x !== null)) byLegacy.set(p.legacyId, p);
  for (const id of ids) {
    const g = parsed.get(id);
    if (g?.type === "Product" && byLegacy.has(g.id)) out.set(id, { product: byLegacy.get(g.id)!, variant: null });
    if (g?.type === "ProductVariant") {
      const product = await port.productByVariantLegacyId(g.id);
      const variant = product?.variants.find((v) => v.legacyId === g.id);
      if (product && variant) out.set(id, { product, variant });
    }
  }
  return out;
}

const featured = (p: Product): Variant | undefined => p.variants.find((v) => v.available) ?? p.variants[0];

export async function lookupCatalog(deps: CatalogDeps, args: Json) {
  const catalog = (args.catalog ?? {}) as Json;
  const ids = catalog.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.some((i) => typeof i !== "string")) throw new InvalidParams("catalog.ids must be a non-empty array of identifiers");
  if (ids.length > MAX_LOOKUP) throw new InvalidParams(`catalog.ids takes at most ${MAX_LOOKUP} identifiers, got ${ids.length}`);
  const normalized = (ids as string[]).map(inboundGid);
  const resolved = await resolveIds(deps, normalized);
  const byProduct = new Map<string, { product: Product; shown: Map<string, { v: Variant; inputs: { id: string; match: "exact" | "featured" }[] }> }>();
  const messages: Message[] = [];
  for (const id of normalized) {
    const r = resolved.get(id);
    if (!r) { messages.push({ type: "info", code: "not_found", content: id }); continue; }
    const entry = byProduct.get(r.product.id) ?? { product: r.product, shown: new Map() };
    byProduct.set(r.product.id, entry);
    const v = r.variant ?? featured(r.product);
    if (!v) continue;
    const shown = entry.shown.get(v.id) ?? { v, inputs: [] };
    shown.inputs.push({ id, match: r.variant ? "exact" : "featured" });
    entry.shown.set(v.id, shown);
  }
  const all = [...byProduct.values()];
  const bands = await stockBands(deps.db, deps.orgId, all.flatMap((e) => e.product.variants.map((v) => v.id)));
  return {
    ucp: ucp(CAP.lookup),
    products: all.map((e) => productView(e.product, deps.storefrontUrl, bands, [...e.shown.values()])),
    ...(messages.length ? { messages } : {}),
  };
}

export async function getProduct(deps: CatalogDeps, args: Json) {
  const catalog = (args.catalog ?? {}) as Json;
  if (typeof catalog.id !== "string") throw new InvalidParams("catalog.id is required");
  const selected = catalog.selected ?? [];
  if (!Array.isArray(selected) || selected.some((s) => !s || typeof s.name !== "string" || typeof s.label !== "string")) throw new InvalidParams("catalog.selected must be an array of { name, label }");
  const r = (await resolveIds(deps, [catalog.id])).get(catalog.id);
  if (!r) return notFound(CAP.lookup, catalog.id);
  const p = r.product;
  const pick = new Map<string, string>((selected as { name: string; label: string }[]).map((s) => [s.name.toLowerCase(), s.label.toLowerCase()]));
  if (r.variant) p.options.forEach((o, i) => pick.set(o.name.toLowerCase(), (o.values[r.variant!.valueIndexes[i]]?.name ?? "").toLowerCase()));
  const fits = (v: Variant, skip?: number) => p.options.every((o, i) => i === skip || !pick.has(o.name.toLowerCase()) || o.values[v.valueIndexes[i]]?.name.toLowerCase() === pick.get(o.name.toLowerCase()));
  const matching = p.variants.filter((v) => fits(v));
  const bands = await stockBands(deps.db, deps.orgId, p.variants.map((v) => v.id));
  const view = productView(p, deps.storefrontUrl, bands, matching.map((v) => ({ v, inputs: r.variant && v.id === r.variant.id ? [{ id: inboundGid(catalog.id), match: "exact" as const }] : undefined })));
  // Per option value: does a variant with it exist alongside the other selections, and can it be bought (UCP's `available` / `exists`).
  view.options = p.options.map((o, oi) => ({
    name: o.name,
    values: o.values.map((val, vi) => {
      const candidates = p.variants.filter((v) => v.valueIndexes[oi] === vi && fits(v, oi));
      return { label: val.name, available: candidates.some((v) => v.available), exists: candidates.length > 0 };
    }),
  }));
  view.selected = p.options.flatMap((o) => (pick.has(o.name.toLowerCase()) ? [{ name: o.name, label: o.values.find((x) => x.name.toLowerCase() === pick.get(o.name.toLowerCase()))?.name ?? pick.get(o.name.toLowerCase()) }] : []));
  return { ucp: ucp(CAP.lookup), product: view };
}
export { errorResult };
