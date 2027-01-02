// Catalog and content resolvers for the Storefront schema. Parents are the port's domain objects;
// fields that are not listed here fall through to graphql's default resolver (property of the same name, else null).
import { randomBytes } from "node:crypto";
import { GraphQLError } from "graphql";
import { publicApiVersions } from "../http/api-version.ts";
import { locationGid, locationIdOf } from "../ucp/location.ts";
import { availability, orderedStores, pickupById, type LocationArgs, type PickupStore } from "./locations.ts";
import type { Ctx, ResolverMap } from "../context.ts";
import { decodeCursor, encodeCursor, gid, htmlToText, iso, legacyIdFromString, money, parseGid, truncate } from "../format.ts";
import { computeFilters, readFilterSettings } from "./facets.ts";
import type { FilterSetting } from "./facets.ts";
import { parseCartId } from "../cart/cart.ts";
import { cartResolvers } from "../cart/resolvers.ts";
import { createLoaders, tickBatch } from "./loaders.ts";
import type { CatalogLoaders } from "./loaders.ts";
import { productSellingPlanGroups, variantSellingPlanAllocations } from "../subscriptions/storefront.ts";
import { storefrontOrigin } from "../content/common.ts";
import { readFiles, readMetaobjects } from "../content/data.ts";
import { readMenus } from "../content/menus.ts";
import { FILE_TYPE, fileNode, menuNode, metaobjectNode } from "../content/resolvers.ts";
import { shopSettings } from "../shop/settings.ts";
import { areExperimentalAdaptersEnabled, effectiveExperimentalEnv } from "../payments/experimental.ts";
import { isLivePaymentsAllowed } from "../payments/port.ts";
import { sanitizeHtml } from "../admin/sanitize.ts";
import { SITEMAP_PAGE_SIZE, createCatalogPort, parseProductQueryDate, searchTokens } from "./port.ts";
import type { Article, Blog, CatalogPort, Collection, Media, Option, Page, Policy, Product, ProductFilter, ProductListQuery, ProductQueryAtom, ProductQueryComparator, ProductQueryExpr, ProductRef, ProductWindow, ProductWindowRequest, SitemapType, Variant } from "./port.ts";

import { ratedCurrencies, readMarkets } from "../markets/store.ts";
import type { Market } from "../markets/store.ts";
import { countListReads, inLookupSlot } from "../http/query-budget.ts";
import { catalogPricing, type CatalogPricing, type ShownPrices } from "./market-pricing.ts";
import { applyRules, loadSearchRules } from "./search-merchandising.ts";
import type { SearchRules } from "./search-merchandising.ts";
import { externalVideoOf, featuredStill, playableSources, stillOf } from "./media-view.ts";
import * as tr from "../translations/storefront.ts";
import { policyResourceId } from "../translations/store.ts";

// ---- per-request wiring ---------------------------------------------------------------------

const ports = new WeakMap<Ctx, CatalogPort>();
export function catalog(ctx: Ctx): CatalogPort {
  let port = ports.get(ctx);
  if (!port) ports.set(ctx, (port = createCatalogPort(ctx.db, ctx.orgId, (n) => countListReads(ctx, n), ctx.country)));
  return port;
}

// The shop's search synonym groups and boost rules (db/0891): one statement per request, and only for a search. A shop with none searches as it always did.
const searchRules = new WeakMap<Ctx, Promise<SearchRules>>();
async function merchandise(ctx: Ctx, query: string | null | undefined, sortKey: string | null | undefined, reverse: boolean | null | undefined) {
  let rules = searchRules.get(ctx);
  if (!rules) searchRules.set(ctx, (rules = loadSearchRules(ctx.db, ctx.orgId)));
  // Only the default relevance order, not turned round, lists the pinned products first: an explicit sort is the shopper's.
  return applyRules(await rules, query, (sortKey ?? "RELEVANCE") === "RELEVANCE" && !reverse);
}

// Batches and memoizes what resolvers ask for many times in one request (owner products, a collection's products, the policies).
const loaderSets = new WeakMap<Ctx, CatalogLoaders>();
const loaders = (ctx: Ctx): CatalogLoaders => {
  let set = loaderSets.get(ctx);
  if (!set) loaderSets.set(ctx, (set = createLoaders(catalog(ctx))));
  return set;
};

const ORIGIN = (ctx: Ctx) => storefrontOrigin(ctx.orgId);

type Translatable = Parameters<typeof tr.text>[1];
/** A rich text field in the request's language: the translation, sanitized once per row, locale and field; else `source()`. */
const translatedHtml = (ctx: Ctx, row: object, type: Translatable, id: string, key: string, field: string, source: () => string) =>
  tr.derive(ctx, type, id, key, (value) => (value === undefined ? source() : servedHtml(row, `${field}:${ctx.language}`, value)));
const seoOf = (ctx: Ctx, type: Translatable, r: { id: string; seoTitle: string | null; seoDescription: string | null }) =>
  ({ title: tr.text(ctx, type, r.id, "meta_title", r.seoTitle), description: tr.text(ctx, type, r.id, "meta_description", r.seoDescription) });

// ---- markets: what the shopper's country pays ------------------------------------------------------------

const marketViews = new WeakMap<Ctx, Promise<CatalogPricing>>();

function marketView(ctx: Ctx) {
  let view = marketViews.get(ctx);
  if (!view) {
    view = (async () => {
      const market = await catalog(ctx).market();
      return catalogPricing(ctx.db, ctx.orgId, market, async () => (await catalog(ctx).shop()).currency);
    })();
    marketViews.set(ctx, view);
  }
  return view;
}

async function shownPrices(
  ctx: Ctx,
  v: { id: string; priceMinor: string; compareAtMinor: string | null; currency: string; cartPricing?: ShownPrices },
): Promise<ShownPrices> {
  return v.cartPricing ?? (await marketView(ctx)).prices(v);
}

// ---- pagination -----------------------------------------------------------------------------

export type PageArgs = { first?: number | null; last?: number | null; after?: string | null; before?: string | null; reverse?: boolean | null };
export type Entry<T> = { kind: string; legacyId: string; value: T };
const emptyConnection = () => ({
  edges: [], nodes: [], pageInfo: { hasNextPage: false, hasPreviousPage: false, startCursor: null, endCursor: null },
  totalCount: 0, filters: [], productFilters: [],
});

/**
 * The places [from, to) a page of a list of `total` items shows, given the places of the items its cursors name (null when a cursor is
 * absent or names nothing in the list, which then counts as absent). With neither `first` nor `last`, a page is the first 250.
 */
export function pageRange(total: number, afterPos: number | null, beforePos: number | null, args: PageArgs) {
  const start = afterPos == null ? 0 : afterPos + 1;
  const end = beforePos ?? total;
  let from = start, to = Math.max(start, end);
  let hasNextPage = end < total;
  let hasPreviousPage = start > 0;
  const first = args.first ?? (args.last == null ? 250 : null);
  if (first != null && to - from > first) { to = from + Math.max(0, first); hasNextPage = true; }
  if (args.last != null && to - from > args.last) { from = to - Math.max(0, args.last); hasPreviousPage = true; }
  return { from, to, hasNextPage, hasPreviousPage };
}

const pageInfo = (cursors: string[], r: { hasNextPage: boolean; hasPreviousPage: boolean }) =>
  ({ hasNextPage: r.hasNextPage, hasPreviousPage: r.hasPreviousPage, startCursor: cursors[0] ?? null, endCursor: cursors[cursors.length - 1] ?? null });

// Slice an ordered list by first/last/after/before. A cursor names an item, so it survives inserts.
export function slice<T>(all: Entry<T>[], args: PageArgs) {
  const list = args.reverse ? [...all].reverse() : all;
  const find = (cursor: string | null | undefined) => {
    const c = decodeCursor(cursor);
    const i = c ? list.findIndex((x) => x.kind === c.c && Number(x.legacyId) === c.i) : -1;
    return i < 0 ? null : i;
  };
  const r = pageRange(list.length, find(args.after), find(args.before), args);
  const items = list.slice(r.from, r.to);
  const cursors = items.map((x, i) => encodeCursor(x.kind, r.from + i + 1, x.legacyId));
  return { items, cursors, pageInfo: pageInfo(cursors, r) };
}

export function toConnection<T>(nodes: T[], cursors: string[], pageInfo: object, extra: object = {}) {
  return { edges: nodes.map((node, i) => ({ cursor: cursors[i], node })), nodes, pageInfo, filters: [], productFilters: [], ...extra };
}

// In-memory list -> connection.
export function listConnection<T extends { legacyId: string }, N = T>(kind: string, all: T[], args: PageArgs, map: (x: T) => N = (x) => x as unknown as N, extra: object = {}) {
  const s = slice(all.map((value) => ({ kind, legacyId: value.legacyId, value })), args);
  return toConnection(s.items.map((i) => map(i.value)), s.cursors, s.pageInfo, { totalCount: all.length, ...extra });
}

// Locations have UUIDs, so their cursors must survive a round trip without the legacy numeric ID conversion.
async function locationConnection(ctx: Ctx, args: LocationArgs, variant?: Variant) {
  if (variant && !variant.requiresShipping) return emptyConnection();
  const stores = await orderedStores(ctx, variant ? { ...args, sortKey: args.near ? "DISTANCE" : "CITY" } : args);
  const kind = variant ? `StoreAvailability/${variant.legacyId}` : "Location";
  const cursor = (store: PickupStore) => Buffer.from(`${kind}/${store.id}`).toString("base64url");
  function index(value?: string | null) {
    if (value == null) return null;
    const pos = stores.findIndex(store => cursor(store) === value);
    if (pos < 0) throw new GraphQLError("Invalid pickup location cursor.", { extensions: { code: "BAD_REQUEST" } });
    return pos;
  }
  const range = pageRange(stores.length, index(args.after), index(args.before), args);
  const page = stores.slice(range.from, range.to);
  const cursors = page.map(cursor);
  const info = pageInfo(cursors, range);
  return variant ? toConnection(await availability(ctx, variant, page), cursors, info) : toConnection(page, cursors, info);
}

// ---- value mappers --------------------------------------------------------------------------

type ImageSource = { imageLegacyId?: string | null; url: string; alt: string | null; width: number | null; height: number | null };
const image = (m: ImageSource | null | undefined) =>
  m ? { id: m.imageLegacyId ? gid("ProductImage", m.imageLegacyId) : null, url: m.url, altText: m.alt, width: m.width, height: m.height } : null;

const MEDIA_TYPE = { image: "MediaImage", video: "Video", external_video: "ExternalVideo", model_3d: "Model3d" } as const;
const MEDIA_CONTENT = { image: "IMAGE", video: "VIDEO", external_video: "EXTERNAL_VIDEO", model_3d: "MODEL_3D" } as const;

function mediaNode(m: Media) {
  const base = { __typename: MEDIA_TYPE[m.kind], id: gid(MEDIA_TYPE[m.kind], m.legacyId), alt: m.alt, mediaContentType: MEDIA_CONTENT[m.kind], presentation: null };
  switch (m.kind) {
    case "image": { const img = image(m); return { ...base, image: img, previewImage: img }; }
    case "video": return { ...base, previewImage: image(stillOf(m)), sources: playableSources(m).map((s) => ({ ...s, width: s.width ?? 0, height: s.height ?? 0 })) };
    case "external_video": { const v = externalVideoOf(m.url); return { ...base, previewImage: image(stillOf(m)), ...v, embeddedUrl: v.embedUrl }; }
    default: return { ...base, previewImage: image(stillOf(m)), sources: playableSources(m).map(({ url, mimeType, format }) => ({ url, mimeType, format, filesize: 0 })) };
  }
}

export type VariantNode = Variant & { __typename: "ProductVariant"; product: Product; cartPricing?: ShownPrices };
const variantNodes = new WeakMap<Variant, VariantNode>();
export function variantNode(product: Product, v: Variant): VariantNode {
  let node = variantNodes.get(v);
  if (!node) variantNodes.set(v, (node = { ...v, __typename: "ProductVariant", product }));
  return node;
}

const variantNodeLoaders = new WeakMap<Ctx, (id: string) => Promise<VariantNode | null | undefined>>();
function variantNodeLoader(ctx: Ctx) {
  let load = variantNodeLoaders.get(ctx);
  if (!load) {
    load = tickBatch<VariantNode | null>(async (ids) => {
      const owners = await catalog(ctx).productsByVariantIds(ids);
      const found = new Map<string, VariantNode | null>();
      for (const id of ids) {
        const p = owners.get(id);
        const v = p?.variants.find((x) => x.id === id);
        found.set(id, p && v ? variantNode(p, v) : null);
      }
      return found;
    });
    variantNodeLoaders.set(ctx, load);
  }
  return load;
}

// Storefront-shaped ProductVariant objects (used by variant bundles, order lines, and references) by variant uuid,
// in input order, null where a variant does not exist. Batched per event-loop turn within a request.
export async function loadVariantNodes(ctx: Ctx, variantIds: string[]): Promise<(VariantNode | null)[]> {
  if (!variantIds.length) return [];
  const load = variantNodeLoader(ctx);
  return Promise.all(variantIds.map(async (id) => (await load(id)) ?? null));
}

// A combined listing's child answers the questions that span the listing (existence, availability, siblings) from the parent's variants.
const listingOf = async (ctx: Ctx, p: Product): Promise<Product> =>
  p.combinedListingParentId ? ((await loaders(ctx).products([p.combinedListingParentId]))[0] ?? p) : p;

const productNode = (p: Product) => ({ __typename: "Product", ...p });
const mediaOf = (p: Product, id: string | null) => (id ? (p.media.find((m) => m.id === id) ?? p.extraMedia.find((m) => m.id === id) ?? null) : null);

// ---- variant selection ----------------------------------------------------------------------

type SelectedOptionInput = { name: string; value: string };
type MatchArgs = { selectedOptions?: SelectedOptionInput[] | null; ignoreUnknownOptions?: boolean | null; caseInsensitiveMatch?: boolean | null };

function matchVariants(p: Product, args: MatchArgs): Variant[] {
  const norm = (s: string) => (args.caseInsensitiveMatch ? s.toLowerCase() : s);
  const wanted: [number, number][] = [];
  for (const sel of args.selectedOptions ?? []) {
    const oi = p.options.findIndex((o) => norm(o.name) === norm(sel.name));
    if (oi < 0) { if (args.ignoreUnknownOptions === false) return []; continue; }
    const vi = p.options[oi].values.findIndex((v) => norm(v.name) === norm(sel.value));
    if (vi < 0) return [];
    wanted.push([oi, vi]);
  }
  // Shopify picks a variant only when the selection names every option; a partial selection picks none.
  if (new Set(wanted.map(([oi]) => oi)).size < p.options.length) return [];
  return p.variants.filter((v) => wanted.every(([oi, vi]) => v.valueIndexes[oi] === vi));
}

function selectedOrFirstAvailable(p: Product, args: MatchArgs): Variant | null {
  if (args.selectedOptions?.length) {
    const hit = matchVariants(p, args)[0];
    if (hit) return hit;
  }
  // Default pick walks variants in option-value order (first option's values first), not in variant position order.
  const ordered = [...p.variants].sort((a, b) => {
    for (let i = 0; i < a.valueIndexes.length; i++) if (a.valueIndexes[i] !== b.valueIndexes[i]) return a.valueIndexes[i] - b.valueIndexes[i];
    return a.position - b.position;
  });
  return ordered.find((v) => v.available) ?? ordered[0] ?? null;
}

// "v1_" then segments. A segment is colon-joined option value indexes; the last level lists inclusive ranges, a space between those that are not adjacent.
// Each segment ends in a comma, except with one option, where the last level is the top level and Shopify writes no comma.
function encodeVariants(p: Product, include: (v: Variant) => boolean): string {
  const groups = new Map<string, { prefix: number[]; last: Set<number> }>();
  for (const v of p.variants) {
    if (!include(v) || v.valueIndexes.some((i) => i < 0)) continue;
    const prefix = v.valueIndexes.slice(0, -1);
    const key = prefix.join(":");
    const g = groups.get(key) ?? { prefix, last: new Set<number>() };
    g.last.add(v.valueIndexes[v.valueIndexes.length - 1]);
    groups.set(key, g);
  }
  const ordered = [...groups.values()].sort((a, b) => {
    for (let i = 0; i < a.prefix.length; i++) if (a.prefix[i] !== b.prefix[i]) return a.prefix[i] - b.prefix[i];
    return 0;
  });
  let out = "v1_";
  for (const g of ordered) {
    const lasts = [...g.last].sort((a, b) => a - b);
    const ranges: string[] = [];
    for (let i = 0; i < lasts.length; ) {
      let j = i;
      while (j + 1 < lasts.length && lasts[j + 1] === lasts[j] + 1) j++;
      ranges.push(i === j ? `${lasts[i]}` : `${lasts[i]}-${lasts[j]}`);
      i = j + 1;
    }
    out += `${[...g.prefix, ranges.join(" ")].join(":")}${g.prefix.length ? "," : ""}`;
  }
  return out;
}

// ---- products -------------------------------------------------------------------------------

async function priceRange(ctx: Ctx, p: Product, field: "priceMinor" | "compareAtMinor") {
  const shown = await Promise.all(p.variants.map((v) => shownPrices(ctx, v)));
  const currency = shown[0]?.currency ?? (await marketView(ctx)).presentment?.currency ?? (await catalog(ctx).shop()).currency;
  const values = shown.map((x) => (field === "priceMinor" ? x.price : x.compareAt)).filter((x): x is bigint => x != null);
  if (!values.length) return { minVariantPrice: money(0, currency), maxVariantPrice: money(0, currency) };
  const min = values.reduce((a, b) => (b < a ? b : a));
  const max = values.reduce((a, b) => (b > a ? b : a));
  return { minVariantPrice: money(min, currency), maxVariantPrice: money(max, currency) };
}

function sortVariants(p: Product, sortKey: string | null | undefined): Variant[] {
  const sorted = [...p.variants];
  if (sortKey === "SKU") sorted.sort((x, y) =>
    (x.sku ?? "").localeCompare(y.sku ?? "") || Number(x.legacyId) - Number(y.legacyId));
  else if (sortKey === "TITLE") sorted.sort((x, y) => x.title.localeCompare(y.title));
  else if (sortKey === "ID") sorted.sort((x, y) => Number(x.legacyId) - Number(y.legacyId));
  return sorted;
}

const emptyList = () => emptyConnection();

const ProductResolvers = {
  id: (p: Product) => gid("Product", p.legacyId),
  title: (p: Product, _a: unknown, ctx: Ctx) => tr.text(ctx, "product", p.id, "title", p.title),
  description: (p: Product, a: any, ctx: Ctx) => tr.derive(ctx, "product", p.id, "body_html", (v) => truncate(v === undefined ? p.description : htmlToText(v), a.truncateAt)),
  descriptionHtml: (p: Product, _a: unknown, ctx: Ctx) => translatedHtml(ctx, p, "product", p.id, "body_html", "descriptionHtml", () => p.descriptionHtml),
  createdAt: (p: Product) => iso(p.createdAt),
  updatedAt: (p: Product) => iso(p.updatedAt),
  publishedAt: (p: Product) => iso(p.publishedAt ?? p.createdAt),
  availableForSale: (p: Product) => p.variants.some((v) => v.available),
  // Shopify lists a product's tags alphabetically, whatever order they were entered in.
  tags: (p: Product) => [...p.tags].sort((a, b) => a.localeCompare(b, "en", { sensitivity: "base" })),
  featuredImage: (p: Product) => image(featuredStill(p.media)),
  images: (p: Product, a: PageArgs) => listConnection("ProductImage", p.media.filter((m) => m.kind === "image"), a, image),
  media: (p: Product, a: PageArgs) => listConnection("Media", p.media, a, mediaNode),
  options: (p: Product, a: any) => {
    const options = p.options.map((o, optionIndex) => ({ ...o, product: p, optionIndex }));
    return a.first != null ? options.slice(0, a.first) : options;
  },
  priceRange: (p: Product, _a: unknown, ctx: Ctx) => priceRange(ctx, p, "priceMinor"),
  compareAtPriceRange: (p: Product, _a: unknown, ctx: Ctx) => priceRange(ctx, p, "compareAtMinor"),
  encodedVariantExistence: async (p: Product, _a: unknown, ctx: Ctx) => encodeVariants(await listingOf(ctx, p), () => true),
  encodedVariantAvailability: async (p: Product, _a: unknown, ctx: Ctx) => encodeVariants(await listingOf(ctx, p), (v) => v.available),
  variantsCount: (p: Product) => ({ count: p.variants.length, precision: "EXACT" }),
  // The sellable stock of the variants that track it; null when none does. Like quantityAvailable, Shopify gives it to a token with the inventory scope,
  // and the shop's one Storefront token is that token here.
  totalInventory: (p: Product) => {
    const tracked = p.variants.filter((v) => v.sellable != null);
    return tracked.length ? tracked.reduce((sum, v) => sum + v.sellable!, 0) : null;
  },
  selectedOrFirstAvailableVariant: (p: Product, a: MatchArgs) => {
    const v = selectedOrFirstAvailable(p, a);
    return v && variantNode(p, v);
  },
  // The variants one option away from the selected one, by variant id.
  adjacentVariants: async (p: Product, a: MatchArgs, ctx: Ctx) => {
    const picked = selectedOrFirstAvailable(p, a);
    const listing = await listingOf(ctx, p);
    const base = picked && listing.variants.find((v) => v.legacyId === picked.legacyId);
    if (!base) return [];
    return listing.variants
      .filter((v) => v !== base && v.valueIndexes.filter((x, i) => x !== base.valueIndexes[i]).length === 1)
      .sort((x, y) => Number(x.legacyId) - Number(y.legacyId))
      .map((v) => variantNode(listing, v));
  },
  variantBySelectedOptions: (p: Product, a: MatchArgs) => {
    const hit = matchVariants(p, { ...a, ignoreUnknownOptions: a.ignoreUnknownOptions ?? false })[0];
    return hit && (a.selectedOptions?.length ?? 0) >= p.options.length ? variantNode(p, hit) : null;
  },
  variants: (p: Product, a: PageArgs & { sortKey?: string | null }) =>
    listConnection("ProductVariant", sortVariants(p, a.sortKey), a, (v) => variantNode(p, v)),
  seo: (p: Product, _a: unknown, ctx: Ctx) => seoOf(ctx, "product", p),
  category: (p: Product) => p.category && {
    id: gid("TaxonomyCategory", p.category.id), name: p.category.name,
    ancestors: p.category.ancestors.map((a) => ({ id: gid("TaxonomyCategory", a.id), name: a.name })),
  },
  collections: async (p: Product, a: PageArgs, ctx: Ctx) => listConnection("Collection", await loaders(ctx).productCollections(p.id), a),
  requiresSellingPlan: () => false,
  sellingPlanGroups: async (p: Product, a: PageArgs, ctx: Ctx) => {
    const { presentment } = await marketView(ctx);
    const currency = presentment?.currency ?? p.variants[0]?.currency ?? (await catalog(ctx).shop()).currency;
    return productSellingPlanGroups(ctx, p, a, currency, presentment);
  },
};

const VariantResolvers = {
  id: (v: VariantNode) => gid("ProductVariant", v.legacyId),
  title: (v: VariantNode, _a: unknown, ctx: Ctx) => tr.text(ctx, "product_variant", v.id, "title", v.title),
  // A combined listing shows another product's variants; `product` is the product that owns the variant.
  product: async (v: VariantNode, _a: unknown, ctx: Ctx) =>
    v.ownerId === v.product.id ? v.product : ((await loaders(ctx).products([v.ownerId]))[0] ?? v.product),
  availableForSale: (v: VariantNode) => v.available,
  // Shopify: sold out and still for sale (it can be oversold); a variant that is simply sold out is not "currently not in stock".
  currentlyNotInStock: (v: VariantNode) => v.backorder,
  price: async (v: VariantNode, _a: unknown, ctx: Ctx) => { const s = await shownPrices(ctx, v); return money(s.price, s.currency); },
  priceV2: async (v: VariantNode, _a: unknown, ctx: Ctx) => { const s = await shownPrices(ctx, v); return money(s.price, s.currency); },
  compareAtPrice: async (v: VariantNode, _a: unknown, ctx: Ctx) => { const s = await shownPrices(ctx, v); return s.compareAt == null ? null : money(s.compareAt, s.currency); },
  compareAtPriceV2: async (v: VariantNode, _a: unknown, ctx: Ctx) => { const s = await shownPrices(ctx, v); return s.compareAt == null ? null : money(s.compareAt, s.currency); },
  selectedOptions: (v: VariantNode) => v.product.options.map((o, i) => ({ name: o.name, value: o.values[v.valueIndexes[i]]?.name ?? "" })),
  // A variant with no picture of its own shows the product's, as Shopify does.
  image: (v: VariantNode) => { const own = mediaOf(v.product, v.mediaId); return image((own && stillOf(own)) ?? featuredStill(v.product.media)); },
  // Fixed bundles (src/bundles): a bundle variant is made of component variants; a component knows the bundles it is part of.
  requiresComponents: (v: VariantNode) => v.components.length > 0,
  groupedBy: async (v: VariantNode, a: PageArgs, ctx: Ctx) => {
    const nodes = (await loadVariantNodes(ctx, v.groupedBy)).filter((n): n is VariantNode => n !== null);
    return listConnection("ProductVariant", nodes, a);
  },
  components: async (v: VariantNode, a: PageArgs, ctx: Ctx) => {
    const nodes = await loadVariantNodes(ctx, v.components.map((c) => c.variantId));
    const items = v.components.flatMap((c, i) => (nodes[i] ? [{ legacyId: nodes[i]!.legacyId, productVariant: nodes[i]!, quantity: c.quantity }] : []));
    return listConnection("ProductVariantComponent", items, a);
  },
  sellingPlanAllocations: async (v: VariantNode, a: PageArgs, ctx: Ctx) => variantSellingPlanAllocations(ctx, v, a, await shownPrices(ctx, v)),
  storeAvailability: (v: VariantNode, a: LocationArgs, ctx: Ctx) => locationConnection(ctx, a, v),
  quantityPriceBreaks: emptyList,
  quantityRule: () => ({ minimum: 1, maximum: null, increment: 1 }),
  // A weight that was set is in grams. One that was not is 0 in the shop's own unit (pounds in the US, kilograms elsewhere), as Shopify's default.
  weight: (v: VariantNode) => v.weightGrams ?? 0,
  weightUnit: async (v: VariantNode, _a: unknown, ctx: Ctx) =>
    v.weightGrams != null ? "GRAMS" : (await catalog(ctx).shop()).country === "US" ? "POUNDS" : "KILOGRAMS",
  quantityAvailable: (v: VariantNode) => v.sellable,
};

type OptionNode = Option & { product: Product; optionIndex: number };
const OptionResolvers = {
  id: (o: OptionNode) => gid("ProductOption", o.legacyId),
  values: (o: OptionNode) => o.values.map((v) => v.name),
  optionValues: (o: OptionNode) => o.values.map((v, valueIndex) => ({ ...v, product: o.product, optionIndex: o.optionIndex, valueIndex })),
};
type OptionValueNode = Option["values"][number] & { product: Product; optionIndex: number; valueIndex: number };
const OptionValueResolvers = {
  id: (v: OptionValueNode) => gid("ProductOptionValue", v.legacyId),
  swatch: (v: OptionValueNode) => {
    const media = mediaOf(v.product, v.swatchMediaId);
    if (!v.swatchColor && !media) return null;
    return { color: v.swatchColor, image: media?.kind === "image" ? mediaNode(media) : null };
  },
  // First variant with this value that can be bought; when none can, the first variant that has it. For a combined listing's child, across the listing.
  firstSelectableVariant: async (v: OptionValueNode, _a: unknown, ctx: Ctx) => {
    const listing = await listingOf(ctx, v.product);
    const optionIndex = listing.options.findIndex((o) => o.name === v.product.options[v.optionIndex].name);
    const valueIndex = listing.options[optionIndex]?.values.findIndex((x) => x.name === v.name) ?? -1;
    const having = listing.variants.filter((x) => x.valueIndexes[optionIndex] === valueIndex);
    const hit = having.find((x) => x.available) ?? having[0];
    return hit ? variantNode(listing, hit) : null;
  },
};

// ---- collections, content, shop -------------------------------------------------------------

const seo = (title: string | null, description: string | null) => ({ title, description });

const CollectionResolvers = {
  id: (c: Collection) => gid("Collection", c.legacyId),
  title: (c: Collection, _a: unknown, ctx: Ctx) => tr.text(ctx, "collection", c.id, "title", c.title),
  description: (c: Collection, a: any, ctx: Ctx) => tr.derive(ctx, "collection", c.id, "body_html", (v) => truncate(v === undefined ? c.description : htmlToText(v), a.truncateAt)),
  descriptionHtml: (c: Collection, _a: unknown, ctx: Ctx) => translatedHtml(ctx, c, "collection", c.id, "body_html", "descriptionHtml", () => c.descriptionHtml),
  image: (c: Collection) => (c.image ? { id: null, ...c.image, altText: c.image.alt } : null),
  seo: (c: Collection, _a: unknown, ctx: Ctx) => seoOf(ctx, "collection", c),
  createdAt: (c: Collection) => iso(c.createdAt),
  updatedAt: (c: Collection) => iso(c.updatedAt),
  products: (c: Collection, a: any, ctx: Ctx) =>
    productConnection(ctx, a, { collection: { id: c.id, sortOrder: c.sortOrder }, filters: a.filters, sortKey: a.sortKey ?? "COLLECTION_DEFAULT", reverse: a.reverse }),
};

/**
 * Stored rich text as the Storefront API serves it: sanitized once per row object and field, then remembered. Rows written since
 * SANITIZE4 are already sanitized (a fixed point); a row written before that is made safe here until the backfill rewrites it.
 * The loaders build row objects per request, so each row costs one sanitize per request however many aliases ask for the field
 * (aliases of a scalar cost nothing in the query budget, so a sanitize per alias let one request block the event loop).
 */
const servedMemo = new WeakMap<object, Map<string, string>>();
function servedHtml(row: object, field: string, html: string): string {
  let fields = servedMemo.get(row);
  if (!fields) servedMemo.set(row, (fields = new Map()));
  let served = fields.get(field);
  if (served === undefined) fields.set(field, (served = sanitizeHtml(html, "page")));
  return served;
}

const PageResolvers = {
  id: (p: Page) => gid("Page", p.legacyId),
  title: (p: Page, _a: unknown, ctx: Ctx) => tr.text(ctx, "page", p.id, "title", p.title),
  body: (p: Page, _a: unknown, ctx: Ctx) => translatedHtml(ctx, p, "page", p.id, "body_html", "body", () => servedHtml(p, "body", p.bodyHtml)),
  // Shopify's summary joins paragraphs with nothing between them ("...store.It has...").
  // Shopify joins paragraphs without a space ("store.It has"), so the summary is made from the body here, not read from the stored one.
  bodySummary: (p: Page, _a: unknown, ctx: Ctx) => tr.derive(ctx, "page", p.id, "body_html", (v) => truncate(htmlToText((v ?? p.bodyHtml).replace(/<[^>]*>/g, "")), 150)),
  onlineStoreUrl: (p: Page, _a: unknown, ctx: Ctx) => `${ORIGIN(ctx)}/pages/${p.handle}`,
  seo: (p: Page, _a: unknown, ctx: Ctx) => seoOf(ctx, "page", p),
  createdAt: (p: Page) => iso(p.createdAt),
  updatedAt: (p: Page) => iso(p.updatedAt),
};

const articleAuthor = (name: string) => {
  const [firstName = "", ...rest] = name.split(" ");
  return { name, firstName, lastName: rest.join(" "), email: "", bio: null };
};

const ARTICLE_SORT: Record<string, (a: Article, b: Article) => number> = {
  PUBLISHED_AT: (a, b) => a.publishedAt.getTime() - b.publishedAt.getTime(),
  UPDATED_AT: (a, b) => a.updatedAt.getTime() - b.updatedAt.getTime(),
  CREATED_AT: (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
  TITLE: (a, b) => a.title.localeCompare(b.title),
  AUTHOR: (a, b) => a.authorName.localeCompare(b.authorName),
  BLOG_TITLE: (a, b) => a.blog.title.localeCompare(b.blog.title),
  ID: (a, b) => Number(a.legacyId) - Number(b.legacyId),
};
function articleConnection(list: Article[], a: PageArgs & { sortKey?: string | null }) {
  const compare = ARTICLE_SORT[a.sortKey ?? "ID"];
  const sorted = compare ? [...list].sort(compare) : list;
  return listConnection("Article", sorted, a);
}

const articleText = new WeakMap<Article, string>();
const ArticleResolvers = {
  id: (a: Article) => gid("Article", a.legacyId),
  title: (a: Article, _args: unknown, ctx: Ctx) => tr.text(ctx, "article", a.id, "title", a.title),
  author: (a: Article) => articleAuthor(a.authorName),
  authorV2: (a: Article) => a.authorName ? articleAuthor(a.authorName) : null,
  onlineStoreUrl: (a: Article, _args: unknown, ctx: Ctx) => `${ORIGIN(ctx)}/blogs/${a.blog.handle}/${a.handle}`,
  content: (a: Article, args: { truncateAt?: number | null }, ctx: Ctx) => tr.derive(ctx, "article", a.id, "body_html", (translated) => {
    if (translated !== undefined) return truncate(htmlToText(translated), args.truncateAt);
    let text = articleText.get(a);
    if (text === undefined) articleText.set(a, (text = htmlToText(a.contentHtml)));
    return truncate(text, args.truncateAt);
  }),
  contentHtml: (a: Article, _args: unknown, ctx: Ctx) => translatedHtml(ctx, a, "article", a.id, "body_html", "contentHtml", () => servedHtml(a, "contentHtml", a.contentHtml)),
  excerpt: (a: Article, args: any, ctx: Ctx) => tr.derive(ctx, "article", a.id, "summary_html", (translated) => {
    const excerpt = translated ?? a.excerpt;
    return excerpt ? truncate(htmlToText(excerpt), args.truncateAt) : null;
  }),
  excerptHtml: (a: Article, _args: unknown, ctx: Ctx) => tr.derive(ctx, "article", a.id, "summary_html", (translated) => {
    const excerpt = translated ?? a.excerpt;
    const field = translated === undefined ? "excerptHtml" : `excerptHtml:${ctx.language}`;
    return excerpt ? servedHtml(a, field, /<[a-z][^>]*>/i.test(excerpt) ? excerpt : `<p>${excerpt}</p>`) : null;
  }),
  publishedAt: (a: Article) => iso(a.publishedAt),
  seo: (a: Article, _args: unknown, ctx: Ctx) => seoOf(ctx, "article", a),
  // Shopify lists tags alphabetically.
  tags: (a: Article) => [...a.tags].sort((x, y) => x.localeCompare(y, "en", { sensitivity: "base" })),
  comments: emptyList,
};

const blogArticleLoaders = new WeakMap<Ctx, Map<string, (blogId: string) => Promise<Article[] | undefined>>>();
function blogArticles(ctx: Ctx, blogId: string, query?: string | null, relevance = false): Promise<Article[]> {
  let byQuery = blogArticleLoaders.get(ctx);
  if (!byQuery) blogArticleLoaders.set(ctx, (byQuery = new Map()));
  const normalizedQuery = query?.trim() ? query : null;
  const normalizedRelevance = Boolean(normalizedQuery && relevance);
  const key = JSON.stringify([normalizedQuery, normalizedRelevance]);
  let load = byQuery.get(key);
  if (!load) {
    load = tickBatch<Article[]>((blogIds) =>
      catalog(ctx).articlesByBlogIds(blogIds, { query: normalizedQuery, relevance: normalizedRelevance }),
    );
    byQuery.set(key, load);
  }
  return load(blogId).then((list) => list ?? []);
}

const BlogResolvers = {
  id: (b: Blog) => gid("Blog", b.legacyId),
  onlineStoreUrl: (b: Blog, _args: unknown, ctx: Ctx) => `${ORIGIN(ctx)}/blogs/${b.handle}`,
  createdAt: (b: Blog) => iso(b.createdAt),
  seo: (b: Blog) => seo(b.seoTitle, b.seoDescription),
  articles: async (b: Blog, a: any, ctx: Ctx) => articleConnection(await blogArticles(ctx, b.id, a.query, a.sortKey === "RELEVANCE"), a),
  articleByHandle: async (b: Blog, a: any, ctx: Ctx) => (await catalog(ctx).articles({ blogId: b.id, handle: a.handle }))[0] ?? null,
  authors: async (b: Blog, _a: unknown, ctx: Ctx) => [...new Set((await blogArticles(ctx, b.id)).map((x) => x.authorName).filter(Boolean))].map(articleAuthor),
};

const POLICY_FIELDS: Record<string, string> = {
  privacyPolicy: "privacy", refundPolicy: "refund", shippingPolicy: "shipping", termsOfService: "terms_of_service",
  termsOfSale: "terms_of_sale", contactInformation: "contact", legalNotice: "legal_notice", subscriptionPolicy: "subscription",
};
// No default subscription policy is served (deliberately absent pending our own text);
// subscription rows keep id null so m1/v1-seeded shops read identically to m1/v1.
export const policyNode = (p: Policy, ctx: Ctx) => {
  const id = policyResourceId(p.kind);
  return {
    __typename: "ShopPolicy", id: p.kind === "subscription" ? null : gid("ShopPolicy", p.legacyId), title: tr.text(ctx, "shop_policy", id, "title", p.title), handle: p.handle,
    body: translatedHtml(ctx, p, "shop_policy", id, "body", "body", () => servedHtml(p, "body", p.bodyHtml)),
    url: `${ORIGIN(ctx)}/policies/${p.handle}`,
  };
};
const policyField = (field: string) => async (_s: unknown, _a: unknown, ctx: Ctx) => {
  const hit = (await loaders(ctx).policies()).find((p) => p.kind === POLICY_FIELDS[field]);
  return hit ? policyNode(hit, ctx) : null;
};

const MAX_DISPLAY_NAMES = 256;
const MAX_DISPLAY_RESULTS = 4096;
const MAX_CURRENCY_SYMBOLS = 256;

const displayNamesCache = new Map<string, Intl.DisplayNames>();
const displayResultCache = new Map<string, string>();
const currencySymbolCache = new Map<string, string>();

function cacheGet<V>(cache: Map<string, V>, key: string, max: number): V | undefined {
  const hit = cache.get(key);
  if (hit !== undefined && cache.size >= max) {
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

function cacheSet<V>(cache: Map<string, V>, key: string, value: V, max: number): void {
  if (cache.size >= max && !cache.has(key)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

export function displayName(type: "region" | "language" | "currency", code: string, locale = "en"): string {
  const resultKey = `${locale}:${type}:${code}`;
  const cached = cacheGet(displayResultCache, resultKey, MAX_DISPLAY_RESULTS);
  if (cached !== undefined) return cached;
  const formatterKey = `${locale}:${type}`;
  let formatter = cacheGet(displayNamesCache, formatterKey, MAX_DISPLAY_NAMES);
  if (!formatter) {
    try {
      formatter = new Intl.DisplayNames([locale], { type });
      cacheSet(displayNamesCache, formatterKey, formatter, MAX_DISPLAY_NAMES);
    } catch {
      return code;
    }
  }
  let name: string;
  try {
    name = formatter.of(code) ?? code;
  } catch {
    name = code;
  }
  cacheSet(displayResultCache, resultKey, name, MAX_DISPLAY_RESULTS);
  return name;
}

export function currencySymbol(currency: string): string {
  const cached = cacheGet(currencySymbolCache, currency, MAX_CURRENCY_SYMBOLS);
  if (cached !== undefined) return cached;
  let symbol: string;
  try {
    symbol = new Intl.NumberFormat("en", { style: "currency", currency, currencyDisplay: "narrowSymbol" })
      .formatToParts(0).find((p) => p.type === "currency")?.value ?? currency;
  } catch {
    symbol = currency;
  }
  cacheSet(currencySymbolCache, currency, symbol, MAX_CURRENCY_SYMBOLS);
  return symbol;
}

const FULL_CARD_BRANDS = ["VISA", "MASTERCARD", "AMERICAN_EXPRESS", "DISCOVER", "DINERS_CLUB", "JCB"] as const;
const US_CARD_BRANDS = ["VISA", "MASTERCARD", "AMERICAN_EXPRESS", "DISCOVER"] as const;

async function resolvePaymentMethods(ctx: Ctx): Promise<{ acceptedCardBrands: string[]; supportedDigitalWallets: string[] }> {
  const inMem = shopSettings(ctx.orgId);
  const db = await catalog(ctx).paymentProviders();
  const strSetting = (key: string) => {
    const v = db.settings[key];
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  };
  const secrets = new Set(db.secretNames);
  const env = effectiveExperimentalEnv();
  const experimental = areExperimentalAdaptersEnabled(env);
  const hasAccount = (provider: string, authMode?: string) =>
    db.accounts.some((a) => a.provider === provider && (!authMode || a.authMode === authMode));

  const stripeConnect = hasAccount("stripe", "connect_standard");
  const hasStripe = Boolean(inMem.stripe.secretKey?.trim()) || secrets.has("stripe.secretKey") || hasAccount("stripe");
  const btEnv = inMem.braintree.environment ?? strSetting("braintree.environment");
  const btAllowed = btEnv === "sandbox" || (btEnv === "production" && isLivePaymentsAllowed("braintree", env));
  const hasBraintree = (btAllowed && (Boolean(
    inMem.braintree.merchantId && inMem.braintree.merchantAccountId && inMem.braintree.publicKey && inMem.braintree.privateKey,
  ) || Boolean(
    strSetting("braintree.merchantId") && strSetting("braintree.merchantAccountId")
    && secrets.has("braintree.privateKey") && Boolean(strSetting("braintree.publicKey")),
  ))) || hasAccount("braintree");
  const ppEnv = inMem.paypal.environment ?? strSetting("paypal.environment");
  const ppAllowed = ppEnv === "sandbox" || (ppEnv === "production" && isLivePaymentsAllowed("paypal", env));
  const hasPayPal = (ppAllowed && (Boolean(
    inMem.paypal.clientId && inMem.paypal.clientSecret && inMem.paypal.merchantId && inMem.paypal.webhookId,
  ) || Boolean(
    strSetting("paypal.clientId") && secrets.has("paypal.clientSecret"),
  ))) || hasAccount("paypal");
  const adyenAllowed = inMem.adyen.environment === "test" || (inMem.adyen.environment === "live" && isLivePaymentsAllowed("adyen", env));
  const hasAdyen = experimental && (Boolean(
    adyenAllowed && inMem.adyen.merchantAccount && inMem.adyen.clientKey && inMem.adyen.apiKey && inMem.adyen.hmacKey,
  ) || hasAccount("adyen"));
  const nmiAllowed = inMem.nmi.environment === "sandbox" || (inMem.nmi.environment === "production" && isLivePaymentsAllowed("nmi", env));
  const hasNmi = experimental && (Boolean(
    nmiAllowed && inMem.nmi.securityKey && inMem.nmi.tokenizationKey && inMem.nmi.webhookSigningKey,
  ) || hasAccount("nmi"));
  const authNetAllowed = inMem.authorizenet.environment === "sandbox" || (inMem.authorizenet.environment === "production" && isLivePaymentsAllowed("authorizenet", env));
  const hasAuthorizeNet = experimental && (Boolean(
    authNetAllowed && inMem.authorizenet.apiLoginId && inMem.authorizenet.transactionKey && inMem.authorizenet.clientKey && inMem.authorizenet.signatureKey,
  ) || hasAccount("authorizenet"));

  const explicitPrimary = inMem.payments.primary ?? strSetting("payments.primary") ?? db.defaultProvider;
  const primary = explicitPrimary ?? (
    hasStripe ? "stripe"
    : hasBraintree ? "braintree"
    : hasAdyen ? "adyen"
    : hasNmi ? "nmi"
    : hasAuthorizeNet ? "authorizenet"
    : hasPayPal ? "paypal"
    : "stripe"
  );

  let acceptedCardBrands: string[] = [];
  if ((primary === "stripe" && hasStripe) || (primary === "braintree" && hasBraintree) || (primary === "adyen" && hasAdyen)) {
    acceptedCardBrands = [...FULL_CARD_BRANDS];
  } else if ((primary === "nmi" && hasNmi) || (primary === "authorizenet" && hasAuthorizeNet)) {
    acceptedCardBrands = [...US_CARD_BRANDS];
  }

  const rawExpressEnabled = db.settings["checkout.expressButtonsEnabled"];
  const expressEnabled = inMem.checkout.expressButtonsEnabled !== false && rawExpressEnabled !== false && rawExpressEnabled !== "false";
  const rawWallets = inMem.checkout.expressWallets ?? (
    Array.isArray(db.settings["checkout.expressWallets"])
      ? (db.settings["checkout.expressWallets"] as unknown[]).filter((w): w is string => typeof w === "string")
      : typeof db.settings["checkout.expressWallets"] === "string"
        ? db.settings["checkout.expressWallets"].split(",").map((w) => w.trim()).filter(Boolean)
        : undefined
  );
  const expressWallets = rawWallets?.length ? rawWallets : undefined;
  const walletAllowed = (wallet: "apple_pay" | "google_pay") => !expressWallets || expressWallets.includes(wallet);
  const hasApplePayDomain = Boolean(inMem.checkout.applePayDomainAssociation || strSetting("checkout.applePayDomainAssociation"));
  const checkoutUi = inMem.checkout.ui ?? strSetting("checkout.ui");
  const captureMethod = strSetting("payments.captureMethod") ?? inMem.payments.captureMethod ?? db.captureMethod;

  const supportedDigitalWallets: string[] = [];
  if (expressEnabled) {
    if (primary === "stripe" && hasStripe) {
      if (walletAllowed("apple_pay") && (stripeConnect || hasApplePayDomain || checkoutUi === "hosted")) {
        supportedDigitalWallets.push("APPLE_PAY");
      }
      if (walletAllowed("google_pay")) supportedDigitalWallets.push("GOOGLE_PAY");
    } else if (primary === "braintree" && hasBraintree) {
      if (expressWallets?.includes("apple_pay")) supportedDigitalWallets.push("APPLE_PAY");
      if (expressWallets?.includes("google_pay")) supportedDigitalWallets.push("GOOGLE_PAY");
    } else if (primary === "adyen" && hasAdyen && captureMethod === "automatic") {
      if (walletAllowed("apple_pay")) supportedDigitalWallets.push("APPLE_PAY");
      if (walletAllowed("google_pay")) supportedDigitalWallets.push("GOOGLE_PAY");
    }
  }
  return { acceptedCardBrands, supportedDigitalWallets };
}

async function paymentSettings(ctx: Ctx) {
  const shop = await catalog(ctx).shop();
  // The currencies a shopper can be charged in: the shop's, and each enabled market's once its rate is stored.
  const foreign = (await readMarkets(ctx.db, ctx.orgId)).filter((m) => m.enabled && m.currency !== shop.currency).map((m) => m.currency);
  const rated = foreign.length ? await ratedCurrencies(ctx.db, ctx.orgId, shop.currency) : new Set<string>();
  let methods: Promise<{ acceptedCardBrands: string[]; supportedDigitalWallets: string[] }> | undefined;
  const loadMethods = () => (methods ??= resolvePaymentMethods(ctx));
  return {
    currencyCode: shop.currency, countryCode: shop.country, enabledPresentmentCurrencies: [shop.currency, ...[...new Set(foreign)].filter((c) => rated.has(c)).sort()],
    acceptedCardBrands: async () => (await loadMethods()).acceptedCardBrands,
    supportedDigitalWallets: async () => (await loadMethods()).supportedDigitalWallets,
    cardVaultUrl: `${ORIGIN(ctx)}/card-vault`, shopifyPaymentsAccountId: null,
  };
}

const ShopResolvers = {
  id: () => gid("Shop", "1"),
  name: async (_s: unknown, _a: unknown, ctx: Ctx) => (await catalog(ctx).shop()).name,
  description: async (_s: unknown, _a: unknown, ctx: Ctx) => (await catalog(ctx).shop()).description,
  moneyFormat: async (_s: unknown, _a: unknown, ctx: Ctx) => (await catalog(ctx).shop()).moneyFormat,
  primaryDomain: (_s: unknown, _a: unknown, ctx: Ctx) => { const u = new URL(ORIGIN(ctx)); return { host: u.host, url: ORIGIN(ctx), sslEnabled: u.protocol === "https:" }; },
  paymentSettings: (_s: unknown, _a: unknown, ctx: Ctx) => paymentSettings(ctx),
  shipsToCountries: async (_s: unknown, _a: unknown, ctx: Ctx) => {
    const countries = (await readMarkets(ctx.db, ctx.orgId)).filter(m => m.enabled).flatMap(m => m.countries);
    return countries.length ? countries : [(await catalog(ctx).shop()).country];
  },
  socialLoginProviders: () => [],
  ...Object.fromEntries(Object.keys(POLICY_FIELDS).map((f) => [f, policyField(f)])),
};

/**
 * Shopify's `localization`: the countries the shop sells to, each with the currency and languages of its market, and the shopper's own country.
 * Unmatched visits see the backup country's prices and language. Only active assignments are checkout destinations.
 */
async function localization(ctx: Ctx) {
  const shop = await catalog(ctx).shop();
  const requested = ctx.country?.toUpperCase();
  const all = (await readMarkets(ctx.db, ctx.orgId)).filter((m) => m.enabled);
  const primary = all.find((m) => m.isPrimary) ?? null;
  const view = await marketView(ctx);
  const code = (l: string) => l.toUpperCase();
  const langNodes = new Map<string, { isoCode: string; name: string; endonymName: string }>();
  const language = (c: string) => {
    const isoCode = code(c);
    let node = langNodes.get(isoCode);
    if (!node) {
      const lower = isoCode.toLowerCase();
      node = { isoCode, name: displayName("language", lower), endonymName: displayName("language", lower, lower) };
      langNodes.set(isoCode, node);
    }
    return node;
  };
  const shopMarket = (market: Market | null, forCountry: string) => (market ? { id: gid("Market", market.legacyId), handle: market.handle } : { id: gid("Market", "1"), handle: forCountry.toLowerCase() });
  // `currency` is what that market's shoppers are charged in: the market's own when its rate is stored, else the shop's.
  const country = (c: string, market: Market | null, currency: string) => ({
    isoCode: c, name: displayName("region", c), unitSystem: c === "US" ? "IMPERIAL_SYSTEM" : "METRIC_SYSTEM",
    currency: { isoCode: currency, name: displayName("currency", currency), symbol: currencySymbol(currency) },
    availableLanguages: (market?.languages ?? ["EN"]).map(language), defaultLanguage: language(market?.defaultLanguage ?? "EN"),
    market: shopMarket(market, c),
  });
  const chosen = view.market;
  const countryCode = requested && chosen?.countries.includes(requested) ? requested
    : chosen?.backupCountry ?? chosen?.countries[0] ?? requested ?? shop.country;
  const chosenCurrency = view.presentment?.currency ?? shop.currency;
  const lang = (ctx.language ?? chosen?.defaultLanguage ?? "EN").toUpperCase();
  // A market sells in its own currency once a rate is stored for it; until then its shoppers are charged in the shop currency, and the list says so.
  const rated = all.some((m) => !m.isPrimary && m.currency !== shop.currency) ? await ratedCurrencies(ctx.db, ctx.orgId, shop.currency) : new Set<string>();
  const sells = (m: Market) => (m.isPrimary || m.currency === shop.currency || rated.has(m.currency) ? m.currency : shop.currency);
  const available = [
    ...all.flatMap((m) => m.countries.map((c) => country(c, m, sells(m)))),
    ...(all.some((m) => m.countries.length) ? [] : [country(shop.country, primary, shop.currency)]),
  ];
  const sorted = available.sort((a, b) => a.name.localeCompare(b.name));
  return {
    country: country(countryCode, chosen, chosenCurrency), language: language(lang), availableCountries: sorted,
    availableLanguages: [...new Map(all.flatMap((m) => m.languages).concat(["EN"]).map((l) => [code(l), language(l)])).values()],
    market: shopMarket(chosen, countryCode),
  };
}

// ---- lists: products, search, sitemap -------------------------------------------------------

const MAX_PRODUCT_QUERY_TERMS = 100;
const PRODUCT_QUERY_TOKENS =
  /[()]|-(?=\S)|NOT(?=\s|\()|(?:([A-Za-z_][A-Za-z0-9_.]*):)?(>=|<=|>|<)?(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|((?:\\.|[^\s()\\])+))/g;
const NUMERIC_LITERAL = /^-?(?:\d+(?:\.\d*)?|\.\d+)$/;

type ProductQueryGroup = { terms: ProductQueryExpr[][]; alternative: boolean; negateNext: boolean };

const productQueryAtom = (atom: ProductQueryAtom): ProductQueryExpr => ({ op: "atom", atom });
const productQueryNot = (item: ProductQueryExpr): ProductQueryExpr => {
  if (item.op === "not") return item.item;
  if (item.op === "atom" && item.atom.kind === "boolean") return productQueryAtom({ kind: "boolean", value: !item.atom.value });
  return { op: "not", item };
};

function buildProductQueryGroup(g: ProductQueryGroup): ProductQueryExpr | null {
  if (!g.terms.length) return null;
  const clauses: ProductQueryExpr[] = [];
  for (const alternatives of g.terms) {
    const disjuncts: ProductQueryExpr[] = [];
    let alwaysTrue = false;
    for (const item of alternatives) {
      if (item.op === "atom" && item.atom.kind === "boolean") {
        if (item.atom.value) { alwaysTrue = true; break; }
        continue;
      }
      disjuncts.push(item);
    }
    if (alwaysTrue) continue;
    if (!disjuncts.length) return productQueryAtom({ kind: "boolean", value: false });
    clauses.push(disjuncts.length === 1 ? disjuncts[0] : { op: "or", items: disjuncts });
  }
  if (!clauses.length) return productQueryAtom({ kind: "boolean", value: true });
  return clauses.length === 1 ? clauses[0] : { op: "and", items: clauses };
}

function addProductQueryTerm(g: ProductQueryGroup, expr: ProductQueryExpr, allowNegate = true) {
  const term = allowNegate && g.negateNext ? productQueryNot(expr) : expr;
  if (g.alternative && g.terms.length) g.terms[g.terms.length - 1].push(term);
  else g.terms.push([term]);
  g.alternative = false;
  g.negateNext = false;
}

// Shopify Storefront product search syntax: boolean expressions (`AND`, implicit whitespace intersection, `OR` binding tighter than `AND`,
// parentheses, `-`/`NOT` negation), quoted values, comparators (`>`, `>=`, `<`, `<=`), dotted fields (`variants.sku:`, `variants.price:`),
// `vendor:`, `product_type:`, `tag:`, `tag_not:`, `title:`, `handle:`, `id:`, `sku:`, `price:`, `created_at:`, `updated_at:`,
// `available_for_sale:`, `status:`, and bare search terms.
export function parseProductQuery(query: string | null | undefined): Pick<ProductListQuery, "search" | "filters"> {
  const parents: ProductQueryGroup[] = [];
  let current: ProductQueryGroup = { terms: [], alternative: false, negateNext: false };
  let valid = true;
  let terms = 0;
  for (const m of (query ?? "").matchAll(PRODUCT_QUERY_TOKENS)) {
    if (m[0] === "OR") { current.alternative = true; current.negateNext = false; continue; }
    if (m[0] === "AND") { current.alternative = false; current.negateNext = false; continue; }
    if (m[0] === "-" || m[0] === "NOT") { current.negateNext = !current.negateNext; continue; }
    if (m[0] === "(") {
      parents.push(current);
      current = { terms: [], alternative: false, negateNext: false };
      continue;
    }
    if (m[0] === ")") {
      const inner = buildProductQueryGroup(current);
      const parent = parents.pop();
      if (!inner || !parent) { valid = false; break; }
      current = parent;
      addProductQueryTerm(current, inner);
      continue;
    }
    if (++terms > MAX_PRODUCT_QUERY_TERMS) break;
    const [, rawField, rawComp = "", quoted, single, bare] = m;
    const field = rawField?.toLowerCase();
    const rawValue = (quoted ?? single ?? bare ?? "").replace(/\\(.)/g, "$1");
    const comp = rawComp as ProductQueryComparator;
    const textValue = comp ? `${comp}${rawValue}` : rawValue;
    const brokenComp = (comp === "<" || comp === ">") && rawValue.startsWith("=");

    if (!field) {
      if (textValue === "*" && !current.negateNext) {
        addProductQueryTerm(current, productQueryAtom({ kind: "boolean", value: true }));
      } else if (searchTokens(textValue).length) {
        addProductQueryTerm(current, productQueryAtom({ kind: "word", value: textValue }));
      } else {
        current.negateNext = false;
        current.alternative = false;
      }
      continue;
    }

    switch (field) {
      case "vendor":
        addProductQueryTerm(current, productQueryAtom({ kind: "vendor", value: textValue }));
        break;
      case "product_type":
        addProductQueryTerm(current, productQueryAtom({ kind: "product_type", value: textValue }));
        break;
      case "tag":
        addProductQueryTerm(current, productQueryAtom({ kind: "tag", value: textValue }));
        break;
      case "tag_not":
        addProductQueryTerm(current, productQueryNot(productQueryAtom({ kind: "tag", value: textValue })));
        break;
      case "title":
        addProductQueryTerm(current, productQueryAtom({ kind: "title", value: textValue }));
        break;
      case "handle":
        addProductQueryTerm(current, productQueryAtom({ kind: "handle", value: textValue }));
        break;
      case "sku":
      case "variants.sku":
        addProductQueryTerm(current, productQueryAtom({ kind: "sku", value: textValue }));
        break;
      case "id": {
        const parsedGid = brokenComp ? null : parseGid(rawValue);
        const legacyId = brokenComp || (parsedGid && parsedGid.type !== "Product")
          ? null
          : legacyIdFromString(parsedGid ? parsedGid.id : rawValue);
        if (legacyId === null) addProductQueryTerm(current, productQueryAtom({ kind: "boolean", value: false }), false);
        else addProductQueryTerm(current, productQueryAtom({ kind: "id", op: comp, value: String(legacyId) }));
        break;
      }
      case "price":
      case "variants.price": {
        const parsed = !brokenComp && NUMERIC_LITERAL.test(rawValue) ? Number(rawValue) : Number.NaN;
        if (!Number.isFinite(parsed)) addProductQueryTerm(current, productQueryAtom({ kind: "boolean", value: false }), false);
        else addProductQueryTerm(current, productQueryAtom({ kind: "price", op: comp, value: parsed }));
        break;
      }
      case "created_at":
      case "updated_at": {
        if (brokenComp || !parseProductQueryDate(rawValue)) {
          addProductQueryTerm(current, productQueryAtom({ kind: "boolean", value: false }), false);
        } else {
          addProductQueryTerm(current, productQueryAtom({ kind: "date", field, op: comp, value: rawValue }));
        }
        break;
      }
      case "available_for_sale": {
        const lower = textValue.toLowerCase();
        if (lower === "true" || lower === "1") addProductQueryTerm(current, productQueryAtom({ kind: "available_for_sale", value: true }));
        else if (lower === "false" || lower === "0") addProductQueryTerm(current, productQueryAtom({ kind: "available_for_sale", value: false }));
        else addProductQueryTerm(current, productQueryAtom({ kind: "boolean", value: false }), false);
        break;
      }
      case "status":
        // Storefront only exposes active products, so `status:active` is true for every visible product and any other status is false.
        addProductQueryTerm(current, productQueryAtom({ kind: "boolean", value: textValue.toLowerCase() === "active" }));
        break;
      default:
        if (searchTokens(textValue).length) {
          addProductQueryTerm(current, productQueryAtom({ kind: "word", value: textValue }));
        } else {
          current.negateNext = false;
          current.alternative = false;
        }
        break;
    }
  }
  if (!valid || (terms <= MAX_PRODUCT_QUERY_TERMS && parents.length)) {
    return { search: null, filters: [{ queryExpr: productQueryAtom({ kind: "boolean", value: false }) }] };
  }
  while (parents.length) {
    const inner = buildProductQueryGroup(current);
    current = parents.pop()!;
    if (inner) addProductQueryTerm(current, inner);
    else { current.alternative = false; current.negateNext = false; }
  }
  const expr = buildProductQueryGroup(current);
  if (!expr || (expr.op === "atom" && expr.atom.kind === "boolean" && expr.atom.value)) {
    return { search: null, filters: [] };
  }
  return { search: null, filters: [{ queryExpr: expr }] };
}

// The filter lists run only when a query selects them; the settings are read once per request.
const settingsMemo = new WeakMap<Ctx, Promise<FilterSetting[]>>();
const facets = (ctx: Ctx, q: ProductListQuery, nothingFound = false) => async () => {
  let settings = settingsMemo.get(ctx);
  if (!settings) settingsMemo.set(ctx, (settings = readFilterSettings(ctx.db, ctx.orgId)));
  const enabled = await settings;
  if (!enabled.length) return [];
  countListReads(ctx, 1);
  const port = catalog(ctx);
  const shop = await port.shop();
  const activePresentment = await port.presentment();
  return computeFilters(ctx.db, ctx.orgId, activePresentment?.currency ?? shop.currency, q, enabled, nothingFound, activePresentment);
};

/** The legacy id a cursor names when it names a product (a cursor of another kind names nothing in a product list). */
const productCursor = (cursor: string | null | undefined) => { const c = decodeCursor(cursor); return c?.c === "Product" ? c.i : null; };

/** The products at places [from, to) of a window. The window holds them all: anything else is a bug in the port's paging. */
function placed(w: ProductWindow, from: number, to: number): ProductRef[] {
  return Array.from({ length: Math.max(0, to - from) }, (_, i) => {
    const ref = w.at.get(from + i);
    if (!ref) throw new Error(`product list window has no product at place ${from + i}`);
    return ref;
  });
}

/** The window of a product list that a page needs: `first` products from its start, else `last` from its end. */
const windowFor = (args: PageArgs, after: number | null, before: number | null, lastCount = args.last): ProductWindowRequest => {
  const first = args.first ?? (args.last == null ? 250 : null);
  return first != null ? { after, before, take: "start", count: first } : { after, before, take: "end", count: lastCount ?? 0 };
};

async function productConnection(ctx: Ctx, args: PageArgs, q: ProductListQuery, extra: object = {}) {
  const w = await loaders(ctx).productWindow(q, windowFor(args, productCursor(args.after), productCursor(args.before)));
  const total = w.total!;
  const r = pageRange(total, w.afterPos, w.beforePos, args);
  const refs = placed(w, r.from, r.to);
  const cursors = refs.map((x, i) => encodeCursor("Product", r.from + i + 1, x.legacyId));
  const products = await loaders(ctx).products(refs.map((x) => x.id));
  const nodes = products.filter((p): p is Product => p != null);
  return toConnection(nodes, cursors, pageInfo(cursors, r), { totalCount: total, filters: facets(ctx, q, total === 0), ...extra });
}

// The search list is the products (in the asked order), then the articles, then the pages. Products are paged in SQL; the others are few.
// A lone wildcard explicitly requests the catalogue, including its facets.
const emptySearch = (query: string) => query.trim() !== "*" && !/[\p{L}\p{N}]/u.test(query);

async function search(ctx: Ctx, a: any) {
  if (emptySearch(a.query)) return emptyConnection();
  const port = catalog(ctx);
  const types: string[] = a.types?.length ? a.types : ["PRODUCT", "ARTICLE", "PAGE"];
  const found = types.includes("ARTICLE") || types.includes("PAGE")
    ? await port.searchContent(a.query, { page: types.includes("PAGE"), article: types.includes("ARTICLE") })
    : { articles: [], pages: [] };
  const content: Entry<unknown>[] = [
    ...found.articles.map((x) => ({ kind: "Article", legacyId: x.legacyId, value: x as unknown })),
    ...found.pages.map((x) => ({ kind: "Page", legacyId: x.legacyId, value: x as unknown })),
  ];
  // A cursor's place among the articles and pages, or null.
  const inContent = (cursor: string | null | undefined) => {
    const c = decodeCursor(cursor);
    const i = c ? content.findIndex((x) => x.kind === c.c && Number(x.legacyId) === c.i) : -1;
    return i < 0 ? null : i;
  };
  const afterContent = inContent(a.after), beforeContent = inContent(a.before);
  // Reading from the end, the products needed are the `last` less the articles and pages at the end of the window (none when `before`
  // names a product; one that is not in the list leaves the window open to the end, where the last `last` products still hold the ones needed).
  const lastProducts = productCursor(a.before) != null ? a.last : Math.max(0, (a.last ?? 0) - (beforeContent ?? content.length));
  const merchandising = types.includes("PRODUCT") && !emptySearch(a.query) ? await merchandise(ctx, a.query, a.sortKey, a.reverse) : {};
  const unavailableMode: "HIDE" | "LAST" | "SHOW" = a.unavailableProducts ?? "SHOW";
  const baseFilters: ProductFilter[] = a.productFilters ? [...a.productFilters] : [];
  const req: ProductWindowRequest = afterContent != null
    ? { before: productCursor(a.before), take: "start", count: 0 }
    : windowFor(a, productCursor(a.after), productCursor(a.before), lastProducts);
  let products = 0;
  let productAfterPos: number | null = null;
  let productBeforePos: number | null = null;
  let productAt: (pos: number) => ProductRef;
  if (!types.includes("PRODUCT")) {
    productAt = (pos) => { throw new Error(`product list window has no product at place ${pos}`); };
  } else if (unavailableMode === "LAST") {
    const qAvail: ProductListQuery = { search: a.query, filters: [...baseFilters, { availableForSale: true }], sortKey: a.sortKey ?? "RELEVANCE", reverse: a.reverse, ...merchandising };
    const qUnavail: ProductListQuery = { search: a.query, filters: [...baseFilters, { availableForSale: false }], sortKey: a.sortKey ?? "RELEVANCE", reverse: a.reverse, ...merchandising };
    const [wAvail, wUnavail] = await port.listWindows([{ q: qAvail, req }, { q: qUnavail, req }]);
    const availTotal = wAvail.total!;
    products = availTotal + wUnavail.total!;
    productAfterPos = wAvail.afterPos ?? (wUnavail.afterPos != null ? availTotal + wUnavail.afterPos : null);
    productBeforePos = wAvail.beforePos ?? (wUnavail.beforePos != null ? availTotal + wUnavail.beforePos : null);
    productAt = (pos) => pos < availTotal ? placed(wAvail, pos, pos + 1)[0] : placed(wUnavail, pos - availTotal, pos - availTotal + 1)[0];
  } else {
    const filters = unavailableMode === "HIDE" ? [...baseFilters, { availableForSale: true }] : baseFilters;
    const q: ProductListQuery = { search: a.query, filters, sortKey: a.sortKey ?? "RELEVANCE", reverse: a.reverse, ...merchandising };
    const w = await port.listWindow(q, req);
    products = w.total!;
    productAfterPos = w.afterPos;
    productBeforePos = w.beforePos;
    productAt = (pos) => placed(w, pos, pos + 1)[0];
  }
  const total = products + content.length;
  const afterPos = afterContent != null ? products + afterContent : productAfterPos;
  const beforePos = beforeContent != null ? products + beforeContent : productBeforePos;
  const r = pageRange(total, afterPos, beforePos, a);
  const items: Entry<unknown>[] = Array.from({ length: r.to - r.from }, (_, i) => {
    const pos = r.from + i;
    if (pos >= products) return content[pos - products];
    const ref = productAt(pos);
    return { kind: "Product", legacyId: ref.legacyId, value: ref };
  });
  const cursors = items.map((x, i) => encodeCursor(x.kind, r.from + i + 1, x.legacyId));
  const wanted = items.filter((i) => i.kind === "Product").map((i) => (i.value as ProductRef).id);
  const loaded = new Map((await port.products({ ids: wanted })).filter((p): p is Product => p != null).map((p) => [p.id, p]));
  const searchId = randomBytes(5).toString("hex").slice(0, 9);
  const firstPosition = items.length ? r.from + 1 : 0;
  const nodes = items.map((item, offset) => item.kind === "Product"
    ? productNode(loaded.get((item.value as ProductRef).id)!)
    : { __typename: item.kind, ...(item.value as object), trackingParameters: `_pos=${firstPosition + offset}&_sid=${searchId}&_ss=r` });
  const facetFilters = unavailableMode === "HIDE" ? [...baseFilters, { availableForSale: true }] : baseFilters;
  const productQuery: ProductListQuery = { search: a.query, filters: facetFilters, ...merchandising };
  return toConnection(nodes, cursors, pageInfo(cursors, r), { totalCount: total, productFilters: types.includes("PRODUCT") ? facets(ctx, productQuery, total === 0) : [] });
}

const SitemapResolvers = {
  pagesCount: async (s: { type: SitemapType }, _a: unknown, ctx: Ctx) => {
    if (s.type === "METAOBJECT") return { count: 0, precision: "EXACT" };
    const index = await loaders(ctx).sitemapIndex();
    const total = index ? index[s.type] : 0;
    return { count: Math.ceil(total / SITEMAP_PAGE_SIZE), precision: "EXACT" };
  },
  resources: async (s: { type: SitemapType }, a: { page: number }, ctx: Ctx) => {
    const offset = (Math.max(1, a.page) - 1) * SITEMAP_PAGE_SIZE;
    const rows = await catalog(ctx).sitemapItems(s.type, { limit: SITEMAP_PAGE_SIZE + 1, offset });
    const hasNextPage = rows.length > SITEMAP_PAGE_SIZE;
    return {
      items: rows.slice(0, SITEMAP_PAGE_SIZE).map((x) => ({ __typename: "SitemapResource", handle: x.handle, updatedAt: iso(x.updatedAt) })),
      hasNextPage,
    };
  },
};

// ---- root -----------------------------------------------------------------------------------

const firstOf = async <T>(list: Promise<T[]>) => (await list)[0] ?? null;

async function lookupNodes(ctx: Ctx, rawIds: string[]): Promise<unknown[]> {
  if (!rawIds.length) return [];
  const results: unknown[] = new Array(rawIds.length).fill(null);
  const byType = new Map<string, { index: number; id: string; raw: string }[]>();
  const locations: { index: number; locationId: string }[] = [];
  const carts = new Map<string, number[]>();

  for (let index = 0; index < rawIds.length; index++) {
    const raw = rawIds[index];
    const locationId = locationIdOf(raw);
    if (locationId) { locations.push({ index, locationId }); continue; }
    if (parseCartId(raw)) {
      const list = carts.get(raw);
      if (list) list.push(index);
      else carts.set(raw, [index]);
      continue;
    }
    const g = parseGid(raw);
    if (!g) continue;
    if (g.type === "Shop") {
      if (g.id === "1") results[index] = { __typename: "Shop" };
      continue;
    }
    const groupKey = g.type === "OnlineStorePage" ? "Page" : g.type;
    const list = byType.get(groupKey);
    if (list) list.push({ index, id: g.id, raw });
    else byType.set(groupKey, [{ index, id: g.id, raw }]);
  }

  const port = catalog(ctx);
  const tasks: Promise<void>[] = [];
  const run = (fn: () => Promise<void>) => { tasks.push(inLookupSlot("inner", ctx, fn)); };

  if (locations.length) {
    run(async () => {
      for (const { index, locationId } of locations) results[index] = await pickupById(ctx, locationId);
    });
  }
  for (const [cartId, indexes] of carts) {
    run(async () => {
      const cart = await cartResolvers.QueryRoot.cart(null, { id: cartId }, ctx);
      const node = cart ? withType("Cart", cart) : null;
      for (const index of indexes) results[index] = node;
    });
  }

  const fileItems = [
    ...(byType.get("GenericFile") ?? []).map((item) => ({ ...item, gidType: "GenericFile" as const })),
    ...(byType.get("MediaImage") ?? []).map((item) => ({ ...item, gidType: "MediaImage" as const })),
    ...(byType.get("Video") ?? []).map((item) => ({ ...item, gidType: "Video" as const })),
  ];
  const directMediaItems = [
    ...(byType.get("ExternalVideo") ?? []).map((item) => ({ ...item, kind: "external_video" as const })),
    ...(byType.get("Model3d") ?? []).map((item) => ({ ...item, kind: "model_3d" as const })),
  ];
  if (fileItems.length || directMediaItems.length) {
    run(async () => {
      const fallbackMedia: { index: number; id: string; kind: Media["kind"] }[] = [...directMediaItems];
      if (fileItems.length) {
        const uniqueFileIds = [...new Set(fileItems.map((x) => x.id))];
        const foundFiles = await readFiles(ctx.db, ctx.orgId, uniqueFileIds);
        const byTypeAndId = new Map(foundFiles.map((f) => [`${FILE_TYPE[f.kind]}:${f.legacyId}`, fileNode(f)]));
        for (const item of fileItems) {
          const hit = byTypeAndId.get(`${item.gidType}:${item.id}`);
          if (hit) results[item.index] = hit;
          else if (item.gidType === "MediaImage") fallbackMedia.push({ index: item.index, id: item.id, kind: "image" });
          else if (item.gidType === "Video") fallbackMedia.push({ index: item.index, id: item.id, kind: "video" });
        }
      }
      if (fallbackMedia.length) {
        const foundMedia = await port.mediaByLegacyIds(fallbackMedia.map((m) => ({ legacyId: m.id, kind: m.kind })));
        const byKindAndId = new Map(foundMedia.map((m) => [`${m.kind}:${m.legacyId}`, mediaNode(m)]));
        for (const item of fallbackMedia) {
          const hit = byKindAndId.get(`${item.kind}:${item.id}`);
          if (hit) results[item.index] = hit;
        }
      }
    });
  }

  for (const [type, list] of byType) {
    if (type === "GenericFile" || type === "MediaImage" || type === "Video" || type === "ExternalVideo" || type === "Model3d") continue;
    const uniqueIds = [...new Set(list.map((x) => x.id))];
    switch (type) {
      case "Product":
        run(async () => {
          const found = await port.products({ legacyIds: uniqueIds });
          const byId = new Map(found.filter((p): p is Product => p != null).map((p) => [p.legacyId, productNode(p)]));
          for (const item of list) results[item.index] = byId.get(item.id) ?? null;
        });
        break;
      case "ProductVariant":
        run(async () => {
          const owners = await port.productsByVariantLegacyIds(uniqueIds);
          for (const item of list) {
            const p = owners.get(item.id);
            const v = p?.variants.find((x) => x.legacyId === item.id);
            results[item.index] = p && v ? variantNode(p, v) : null;
          }
        });
        break;
      case "Collection":
        run(async () => {
          const found = await port.collections({ legacyIds: uniqueIds });
          const byId = new Map(found.map((c) => [c.legacyId, withType("Collection", c)]));
          for (const item of list) results[item.index] = byId.get(item.id) ?? null;
        });
        break;
      case "Page":
        run(async () => {
          const found = await port.pages({ legacyIds: uniqueIds });
          const byId = new Map(found.map((p) => [p.legacyId, withType("Page", p)]));
          for (const item of list) results[item.index] = byId.get(item.id) ?? null;
        });
        break;
      case "Blog":
        run(async () => {
          const found = await port.blogs({ legacyIds: uniqueIds });
          const byId = new Map(found.map((b) => [b.legacyId, withType("Blog", b)]));
          for (const item of list) results[item.index] = byId.get(item.id) ?? null;
        });
        break;
      case "Article":
        run(async () => {
          const found = await port.articles({ legacyIds: uniqueIds });
          const byId = new Map(found.map((a) => [a.legacyId, withType("Article", a)]));
          for (const item of list) results[item.index] = byId.get(item.id) ?? null;
        });
        break;
      case "ShopPolicy":
        run(async () => {
          const policies = await loaders(ctx).policies();
          const byId = new Map(policies.filter((p) => p.kind !== "subscription").map((p) => [p.legacyId, policyNode(p, ctx)]));
          for (const item of list) results[item.index] = byId.get(item.id) ?? null;
        });
        break;
      case "Metaobject":
        run(async () => {
          const found = await readMetaobjects(ctx.db, ctx.orgId, { legacyIds: uniqueIds });
          const byId = new Map(found.map((f) => [String(f.row.legacyId), metaobjectNode(f.definition, f.row)]));
          for (const item of list) results[item.index] = byId.get(item.id) ?? null;
        });
        break;
      case "Menu":
        run(async () => {
          const all = await readMenus(ctx.db, ctx.orgId);
          const wanted = new Set(uniqueIds);
          const byId = new Map<string, unknown>();
          await Promise.all(all.filter((m) => wanted.has(m.legacyId)).map(async (m) => {
            byId.set(m.legacyId, await menuNode(ctx, m));
          }));
          for (const item of list) results[item.index] = byId.get(item.id) ?? null;
        });
        break;
      case "Market":
        run(async () => {
          const all = await readMarkets(ctx.db, ctx.orgId);
          const byId = new Map(all.filter((m) => m.enabled).map((m) => [String(m.legacyId), { __typename: "Market", id: gid("Market", m.legacyId), handle: m.handle }]));
          for (const item of list) results[item.index] = byId.get(item.id) ?? null;
        });
        break;
      case "UrlRedirect":
        run(async () => {
          const found = await port.redirectsByLegacyIds(uniqueIds);
          const byId = new Map(found.map((r) => [r.legacyId, { __typename: "UrlRedirect", id: gid("UrlRedirect", r.legacyId), path: r.path, target: r.target, createdAt: iso(r.createdAt) }]));
          for (const item of list) results[item.index] = byId.get(item.id) ?? null;
        });
        break;
      default:
        break;
    }
  }

  await Promise.all(tasks);
  return results;
}

const lookupNode = async (ctx: Ctx, id: string): Promise<unknown> => (await lookupNodes(ctx, [id]))[0] ?? null;
const withType = (type: string, value: object | null) => (value ? { __typename: type, ...value } : null);

const QueryRoot = {
  publicApiVersions,
  shop: () => ({}),
  locations: (_r: unknown, a: LocationArgs, ctx: Ctx) => locationConnection(ctx, a),
  paymentSettings: (_r: unknown, _a: unknown, ctx: Ctx) => paymentSettings(ctx),
  localization: (_r: unknown, _a: unknown, ctx: Ctx) => localization(ctx),

  product: async (_r: unknown, a: any, ctx: Ctx) => {
    if (a.id) { const g = parseGid(a.id); if (g?.type !== "Product") return null; return (await catalog(ctx).products({ legacyIds: [g.id] }))[0] ?? null; }
    return a.handle ? loaders(ctx).productByHandle(a.handle) : null;
  },
  productByHandle: (_r: unknown, a: any, ctx: Ctx) => loaders(ctx).productByHandle(a.handle),
  products: (_r: unknown, a: any, ctx: Ctx) => productConnection(ctx, a, { ...parseProductQuery(a.query), sortKey: a.sortKey ?? "ID", reverse: a.reverse }),
  productRecommendations: (_r: unknown, a: { productId?: string; productHandle?: string; intent?: string }, ctx: Ctx) =>
    catalog(ctx).recommendations(a, a.intent === "COMPLEMENTARY" ? "complementary" : "related"),
  productTags: async (_r: unknown, a: any, ctx: Ctx) => {
    const all = (await catalog(ctx).distinctProductValues("tags")).map((v) => ({ legacyId: v, value: v }));
    return listConnection("Tag", all, { first: a.first }, (x) => x.value);
  },
  productTypes: async (_r: unknown, a: any, ctx: Ctx) => {
    const all = (await catalog(ctx).distinctProductValues("product_type")).map((v) => ({ legacyId: v, value: v }));
    return listConnection("Type", all, { first: a.first }, (x) => x.value);
  },

  collection: async (_r: unknown, a: any, ctx: Ctx) => {
    if (a.id) { const g = parseGid(a.id); return g?.type === "Collection" ? firstOf(catalog(ctx).collections({ legacyId: g.id })) : null; }
    return a.handle ? firstOf(catalog(ctx).collections({ handle: a.handle })) : null;
  },
  collectionByHandle: (_r: unknown, a: any, ctx: Ctx) => firstOf(catalog(ctx).collections({ handle: a.handle })),
  collections: async (_r: unknown, a: any, ctx: Ctx) => {
    let list = await catalog(ctx).collections({ query: a.query, relevance: a.sortKey === "RELEVANCE" });
    if (a.sortKey === "TITLE") list = [...list].sort((x, y) => x.title.localeCompare(y.title));
    if (a.sortKey === "UPDATED_AT") list = [...list].sort((x, y) => x.updatedAt.getTime() - y.updatedAt.getTime());
    if (a.sortKey === "CREATED_AT") list = [...list].sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
    return listConnection("Collection", list, a);
  },

  page: async (_r: unknown, a: any, ctx: Ctx) => {
    if (a.id) { const g = parseGid(a.id); return g && (g.type === "Page" || g.type === "OnlineStorePage") ? firstOf(catalog(ctx).pages({ legacyId: g.id })) : null; }
    return a.handle ? firstOf(catalog(ctx).pages({ handle: a.handle })) : null;
  },
  pageByHandle: (_r: unknown, a: any, ctx: Ctx) => firstOf(catalog(ctx).pages({ handle: a.handle })),
  pages: async (_r: unknown, a: any, ctx: Ctx) => {
    const by: Record<string, (x: Page, y: Page) => number> = {
      TITLE: (x, y) => x.title.localeCompare(y.title), UPDATED_AT: (x, y) => x.updatedAt.getTime() - y.updatedAt.getTime(), CREATED_AT: (x, y) => x.createdAt.getTime() - y.createdAt.getTime(),
    };
    const list = await catalog(ctx).pages({ query: a.query, relevance: a.sortKey === "RELEVANCE" });
    return listConnection("Page", by[a.sortKey] ? [...list].sort(by[a.sortKey]) : list, a);
  },
  blog: async (_r: unknown, a: any, ctx: Ctx) => {
    if (a.id) { const g = parseGid(a.id); return g?.type === "Blog" ? firstOf(catalog(ctx).blogs({ legacyId: g.id })) : null; }
    return a.handle ? firstOf(catalog(ctx).blogs({ handle: a.handle })) : null;
  },
  blogByHandle: (_r: unknown, a: any, ctx: Ctx) => firstOf(catalog(ctx).blogs({ handle: a.handle })),
  blogs: async (_r: unknown, a: any, ctx: Ctx) => {
    const list = await catalog(ctx).blogs({ query: a.query, relevance: a.sortKey === "RELEVANCE" });
    if (a.sortKey === "TITLE") list.sort((left, right) => left.title.localeCompare(right.title));
    if (a.sortKey === "HANDLE") list.sort((left, right) => left.handle.localeCompare(right.handle));
    return listConnection("Blog", list, a);
  },
  article: async (_r: unknown, a: any, ctx: Ctx) => { const g = parseGid(a.id); return g?.type === "Article" ? firstOf(catalog(ctx).articles({ legacyId: g.id })) : null; },
  articles: async (_r: unknown, a: any, ctx: Ctx) => articleConnection(await catalog(ctx).articles({ query: a.query, relevance: a.sortKey === "RELEVANCE" }), a),

  node: (_r: unknown, a: any, ctx: Ctx) => lookupNode(ctx, a.id),
  nodes: (_r: unknown, a: any, ctx: Ctx) => lookupNodes(ctx, a.ids as string[]),
  search: (_r: unknown, a: any, ctx: Ctx) => search(ctx, a),
  // The search box's suggestions: the first `limit` products a search finds, sold-out ones hidden, last or kept as `unavailableProducts` says
  // (HIDE by default), then the collections and pages whose title or handle, and articles whose title, starts a word with the term. Each hit carries Shopify's
  // `trackingParameters` (`_pos` is its place among its own kind). There are no query suggestions.
  predictiveSearch: async (_r: unknown, a: any, ctx: Ctx) => {
    const limit = Math.max(0, Math.min(a.limit ?? 10, 10));
    if (emptySearch(a.query) || limit === 0) return { articles: [], collections: [], pages: [], products: [], queries: [] };
    const port = catalog(ctx);
    const merchandising = !a.types?.length || a.types.includes("PRODUCT") ? await merchandise(ctx, a.query, "RELEVANCE", false) : {};
    // Only the first `limit` products can be shown, so SQL stops there.
    const find = async (count: number, available?: boolean) => {
      if (count <= 0) return [];
      const w = await port.listWindow({ search: a.query, sortKey: "RELEVANCE", ...merchandising, filters: available == null ? [] : [{ availableForSale: available }] }, { take: "start", count, total: false });
      return [...w.at.entries()].sort(([x], [y]) => x - y).map(([, ref]) => ref);
    };
    const mode = a.unavailableProducts ?? "HIDE";
    const wants = (type: string) => !a.types?.length || a.types.includes(type);
    const inStock = !wants("PRODUCT") || mode === "SHOW" ? [] : await find(limit, true);
    const refs = !wants("PRODUCT") ? [] : mode === "SHOW" ? await find(limit) : mode === "LAST" ? [...inStock, ...(await find(limit - inStock.length, false))] : inStock;
    const tokens = String(a.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    const matches = (...texts: string[]) => {
      const words = texts.join(" ").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
      return tokens.length > 0 && tokens.every((t) => words.some((w) => w.startsWith(t)));
    };
    const [collections, pages, articles] = await Promise.all([
      wants("COLLECTION") ? port.collections().then((l) => l.filter((c) => matches(c.title, c.handle))) : [],
      wants("PAGE") ? port.pages().then((l) => l.filter((x) => matches(x.title, x.handle))) : [],
      wants("ARTICLE") ? port.articles().then((l) => l.filter((x) => matches(x.title))) : [],
    ]);
    // limitScope EACH (the default) allows `limit` of every kind; ALL allows `limit` in all, products first.
    let room = a.limitScope === "ALL" ? limit : Infinity;
    const take = <T,>(list: T[]) => { const n = Math.min(list.length, a.limitScope === "ALL" ? room : limit); room -= n; return list.slice(0, n); };
    const kept = { products: take(refs), collections: take(collections), pages: take(pages), articles: take(articles) };
    const products = (await port.products({ ids: kept.products.map((r) => r.id) })).filter((x): x is Product => x != null);
    const psid = randomBytes(5).toString("hex").slice(0, 9);
    const track = <T extends object>(list: T[]) => list.map((item, i) => ({ ...item, trackingParameters: `_pos=${i + 1}&_psid=${psid}&_psq=${encodeURIComponent(a.query ?? "")}&_ss=e` }));
    return { articles: track(kept.articles), collections: track(kept.collections), pages: track(kept.pages), products: track(products), queries: [] };
  },
  sitemap: (_r: unknown, a: { type: SitemapType }) => ({ type: a.type }),
};

export const catalogResolvers: ResolverMap = {
  QueryRoot,
  Shop: ShopResolvers,
  Location: { id: (store: PickupStore) => locationGid(store.id) },
  Product: ProductResolvers,
  ProductVariant: VariantResolvers,
  ProductOption: OptionResolvers,
  ProductOptionValue: OptionValueResolvers,
  Collection: CollectionResolvers,
  Page: PageResolvers,
  Article: ArticleResolvers,
  Blog: BlogResolvers,
  Sitemap: SitemapResolvers,
};
