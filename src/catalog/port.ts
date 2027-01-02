// Catalog data port: the only module that touches the database for storefront reads.
// It returns plain domain objects (camelCase, money in minor units as strings, ids as uuid + legacyId).
// Resolvers never see rows, so the port can later move behind another host without touching them.
import { and, asc, desc, eq, getTableColumns, gt, gte, ilike, inArray, isNotNull, isNull, lt, lte, not, or, sql } from "drizzle-orm";
import type { AnyColumn, SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Queryable } from "../db/client.ts";
import { prepared } from "../db/prepared.ts";
import { loadPresentment, marketOfCountry, packedMarkets, packedRates, rateMemo, readMarkets, unpackMarkets, type Market, type PackedMarkets, type PackedRates, type Presentment, type RateMemo } from "../markets/store.ts";
import { exponentsOf, marketUnitPrice } from "../markets/convert.ts";
import { minMinor, shareMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { storefrontTokenShops } from "../db/preorg.ts";
import * as cm from "../db/schema.ts";
import { articleBlogJoin, editorialQuery, publicArticle, publicBlog, publicPage } from "./editorial-query.ts";
import { productBatch, VARIANT_AVAILABLE, variantAvailable, variantSellable, type ProductBatch } from "./batch.ts";
import { excludedFromChannel, visibleOnlineProduct as visible } from "../channels/visibility.ts";
import { categoryIdOf } from "./taxonomy.ts";
import { standardTemplate } from "../content/standard-metafields.ts";
import { referencedGids } from "../content/values.ts";
import { gid, legacyIdFromString, parseGid, toMinor } from "../format.ts";
export { categoryIdOf } from "./taxonomy.ts";

// ---- domain types -------------------------------------------------------------------------

export type Shop = { moneyFormat: string; orgId: string; name: string; description: string | null; currency: string; country: string };

export type Media = {
  /** `legacyId` is this media row's own id; `imageLegacyId` is the Shopify ProductImage id that `Image.id` shows (null when unknown). */
  id: string; legacyId: string; imageLegacyId: string | null; position: number; kind: "image" | "video" | "external_video" | "model_3d";
  url: string; alt: string | null; width: number | null; height: number | null; mimeType: string | null;
  /** The still picture of a video or model. */
  previewUrl: string | null; previewWidth: number | null; previewHeight: number | null;
  /** The files of a video or model beside `url`, as stored (media-view.ts reads them). */
  sources: unknown;
};
export type OptionValue = { id: string; legacyId: string; name: string; position: number; swatchColor: string | null; swatchMediaId: string | null };
export type Option = { id: string; legacyId: string; name: string; position: number; values: OptionValue[] };
export type Variant = {
  id: string; legacyId: string;
  /** Product that owns the row. Differs from the listing product for a combined listing. */
  ownerId: string;
  title: string; sku: string | null; barcode: string | null; position: number;
  priceMinor: string; compareAtMinor: string | null; currency: string; mediaId: string | null;
  taxable: boolean; requiresShipping: boolean; weightGrams: number | null;
  available: boolean;
  /** Sellable stock; null when the variant does not track inventory. Never negative. */
  sellable: number | null;
  /** Sold out now but still sold: tracked, allowed to oversell, nothing sellable. */
  backorder: boolean;
  /** For a bundle variant: the variants it is made of. Empty for any other. */
  components: { variantId: string; quantity: number }[];
  /** For a variant that is a component: the bundle variants it is part of. */
  groupedBy: string[];
  /** Index of this variant's value inside each option's `values`, in option order. */
  valueIndexes: number[];
};
/** A taxonomy category with its ancestors, nearest parent first. */
export type Category = { id: string; name: string; ancestors: { id: string; name: string }[] };
export type Product = {
  id: string; legacyId: string; handle: string; title: string; description: string; descriptionHtml: string;
  vendor: string; productType: string; tags: string[]; isGiftCard: boolean; category: Category | null;
  seoTitle: string | null; seoDescription: string | null;
  publishedAt: Date | null; createdAt: Date; updatedAt: Date;
  /** The product whose combined listing this product is a child of; the child's own `variants` are only its own. */
  combinedListingParentId: string | null;
  media: Media[]; options: Option[]; variants: Variant[];
  /** Media a variant or swatch points at that is not in `media` (no product link). */
  extraMedia: Media[];
};
export type Collection = {
  id: string; legacyId: string; handle: string; title: string; description: string; descriptionHtml: string;
  image: { url: string; alt: string | null; width: number | null; height: number | null } | null;
  seoTitle: string | null; seoDescription: string | null; sortOrder: string; createdAt: Date; updatedAt: Date;
};
export type Page = {
  id: string; legacyId: string; handle: string; title: string; bodyHtml: string; bodySummary: string;
  seoTitle: string | null; seoDescription: string | null; createdAt: Date; updatedAt: Date;
};
export type Blog = { id: string; legacyId: string; handle: string; title: string; seoTitle: string | null; seoDescription: string | null; createdAt: Date; updatedAt: Date };
export type Article = {
  id: string; legacyId: string; blog: Blog; handle: string; title: string; authorName: string;
  contentHtml: string; excerpt: string; image: { id: string | null; url: string; altText: string | null; width: number | null; height: number | null } | null;
  seoTitle: string | null; seoDescription: string | null; tags: string[]; publishedAt: Date; createdAt: Date; updatedAt: Date;
};
export type Policy = { kind: string; legacyId: string; title: string; handle: string; bodyHtml: string };

export type ProductQueryComparator = "" | ">" | ">=" | "<" | "<=";
export type ProductQueryAtom =
  | { kind: "word"; value: string }
  | { kind: "vendor"; value: string }
  | { kind: "product_type"; value: string }
  | { kind: "tag"; value: string }
  | { kind: "title"; value: string }
  | { kind: "handle"; value: string }
  | { kind: "sku"; value: string }
  | { kind: "id"; op: ProductQueryComparator; value: string }
  | { kind: "available_for_sale"; value: boolean }
  | { kind: "price"; op: ProductQueryComparator; value: number }
  | { kind: "date"; field: "created_at" | "updated_at"; op: ProductQueryComparator; value: string }
  | { kind: "boolean"; value: boolean };
export type ProductQueryExpr =
  | { op: "and"; items: ProductQueryExpr[] }
  | { op: "or"; items: ProductQueryExpr[] }
  | { op: "not"; item: ProductQueryExpr }
  | { op: "atom"; atom: ProductQueryAtom };

export type ProductFilter = {
  available?: boolean | null; price?: { min?: number | null; max?: number | null } | null;
  productType?: string | null; productVendor?: string | null; tag?: string | null;
  variantOption?: { name: string; value: string } | null;
  category?: { id: string } | null;
  productMetafield?: MetafieldFilter | null; variantMetafield?: MetafieldFilter | null; taxonomyMetafield?: MetafieldFilter | null;
  /** Internal predicates parsed from `products(query:)` and `search(unavailableProducts:)` / `predictiveSearch(unavailableProducts:)`. */
  availableForSale?: boolean | null;
  queryExpr?: ProductQueryExpr | null;
};
export type MetafieldFilter = { namespace: string; key: string; value: string };
export type ProductListQuery = {
  collection?: { id: string; sortOrder: string };
  search?: string | null;
  filters?: ProductFilter[] | null;
  sortKey?: string | null;
  reverse?: boolean | null;
  /** Search merchandising (db/0891), set only by a search that a rule applies to. The synonym groups (normalized terms) a search word of the query falls in. */
  expansion?: string[][] | null;
  /** The product ids a boost rule pins, in order, to the top of a relevance-sorted search. They are listed whether or not they match the words, and are still visible and filtered. */
  pins?: string[] | null;
};
export type ProductRef = { id: string; legacyId: string };
export type SitemapType = "PRODUCT" | "COLLECTION" | "PAGE" | "BLOG" | "ARTICLE" | "METAOBJECT";
export type SitemapItem = { handle: string; updatedAt: Date };

export const SITEMAP_PAGE_SIZE = 250;

// Storefront token -> org. Runs before any request has an org (src/db/preorg.ts), so it lives outside the per-org port.
export async function findOrgByStorefrontToken(db: Queryable, tokenSha256: string, hostname?: string, catalog = false) {
  const rows = await storefrontTokenShops(db, tokenSha256, hostname, catalog);
  return rows.length === 1 ? rows[0] : undefined;
}

export type CatalogPort = ReturnType<typeof createCatalogPort>;

// ---- helpers ------------------------------------------------------------------------------

// `p` names cm__products in every query below, so the SQL fragments can refer to it by that name.
export const p = alias(cm.products, "p");

// The storefront shows a product that is active and published (no publish time, or one that has passed).
// A collection or page is shown from its publish time on (no time means now). `liveFrom` is that rule for any table with a `published_at` column.
export const liveFrom = (publishedAt: AnyColumn) => sql`(${publishedAt} is null or ${publishedAt} <= now())`;

const visibleCollection = sql`${liveFrom(cm.collections.publishedAt)} and not ${excludedFromChannel("online_store", cm.collections, false, "collection")}`;

export { visible };

// All plans that join listing children as c must price and count the same published variants.
export const visibleListingChild = visible(alias(cm.products, "c"));

export { VARIANT_AVAILABLE };

const byIds = productBatch<string[]>("products_by_id", sql`${visible(p, true)} and p.id = any($2::uuid[])`);
const shopByOrg = prepared<[orgId: string], {
  name: string;
  moneyFormat: string;
  currency: string;
  country: string;
  description: unknown;
  markets: PackedMarkets;
  rates: PackedRates;
}>(
  "catalog_shop",
  sql`select s.name, s.money_format as "moneyFormat", trim(s.currency) as currency, trim(s.country) as country,
    ss.settings->'onlineStore.metaDescription' as description,
    ${packedMarkets} as markets, ${packedRates(sql`s.currency`)} as rates
  from base.cm__shops s
  left join base.cm__shop_settings ss on ss.org_id = s.org_id
  where s.org_id = $1`,
);
const byRecommendationIds = productBatch<string[]>("recommendations_by_id", sql`${visible(p)} and p.id = any($2::uuid[])`);
const byHandles = productBatch<string[]>("products_by_handle", sql`${visible(p, true)} and p.handle = any($2::text[])`);
const byLegacyIds = productBatch<string[]>("products_by_legacy_id", sql`${visible(p, true)} and p.legacy_id = any($2::bigint[])`);
const byFamily = productBatch<string>("listing_family", sql`${visible(p)} and
  (p.handle = $2 or p.combined_listing_parent_id = (select id from base.cm__products where org_id = $1 and handle = $2))`);

/**
 * The variants a listing shows: the product's own and, for a combined listing, its children's (the seeded "hoodie" lists the
 * five soft-cotton-hoodie-in-* products' variants). Written as `= any (array(...))` so the planner
 * can use cm__variants_product_ix (org_id, product_id) once per product. The `or ... in (subquery)` form it replaces defeated that index and
 * ran a sequential scan of the shop's variants for every product (load/README.md, "Fixes").
 */
export const LISTED_VARIANT =
  sql`v.product_id = any (array(select p.id union all select c.id from base.cm__products c where c.org_id = p.org_id and c.combined_listing_parent_id = p.id and ${visibleListingChild}))`;

/**
 * True when some variant a listing shows (alias `v`, see LISTED_VARIANT) satisfies `cond`. `joins` adds tables after `base.cm__variants v`.
 * It is two `exists`, one for the product's own variants and one for its combined-listing children's, each on a plain `v.product_id = p.id`
 * equality: the planner can then probe cm__variants_product_ix per product. An `exists` over LISTED_VARIANT instead became a join on the
 * whole shop's matching variants, compared with every product (800k filter checks for one collection page; load/README.md, "Fixes").
 *
 * The planner may still run either `exists` as one hashed pass instead of a probe per product, and `v.org_id = p.org_id` does not bound that
 * pass: without the shop's id as a constant it reads every shop's variants. Keep `orgId` in every subquery over a shop table here.
 * `combined_listing_parent_id is not null` is implied by the equality beside it; written out, such a pass can start from the children
 * (cm__products_parent_ix) instead of checking the stock of every variant in the shop.
 */
export const listedVariantExists = (orgId: string, cond: SQL, joins: SQL = sql``): SQL => sql`(
  exists (select 1 from base.cm__variants v ${joins} where v.org_id = ${orgId} and v.org_id = p.org_id and v.product_id = p.id and ${cond})
  or exists (select 1 from base.cm__variants v join base.cm__products lc on lc.org_id = v.org_id and lc.id = v.product_id ${joins}
    where lc.org_id = ${orgId} and lc.org_id = p.org_id and lc.combined_listing_parent_id = p.id and lc.combined_listing_parent_id is not null
      and ${visible(alias(cm.products, "lc"))} and v.org_id = ${orgId} and v.org_id = p.org_id and ${cond}))`;

// A search word matches as a word prefix in the full-text column, or anywhere inside the product's text
// ("shirt" finds "sweatshirt", as the recorded storefront does).
export const wordMatch = (token: string) => {
  const like = `%${token}%`;
  return sql`p.search @@ to_tsquery('simple', ${`${token}:*`})
    or (p.title || ' ' || p.description || ' ' || p.vendor || ' ' || p.product_type || ' ' || array_to_string(p.tags, ' ')) ilike ${like}`;
};

// A legacy id arrives as text from the GraphQL layer. Compare it as the database's own bigint, not a JS number.
const legacyIs = (column: AnyColumn, id: string) => sql`${column} = ${id}`;
const validLegacyIds = (ids: readonly string[]): bigint[] => {
  const seen = new Set<bigint>();
  for (const id of ids) {
    const parsed = legacyIdFromString(id);
    if (parsed !== null) seen.add(parsed);
  }
  return [...seen];
};
const escapeLike = (value: string) => value.replace(/[\\%_]/g, "\\$&");
const containsLike = (value: string) => `%${escapeLike(value).replace(/\*/g, "%")}%`;
const wildcardLike = (value: string) => escapeLike(value).replace(/\*/g, "%");

/** The most words of a search text that are searched for. Our own figure: Shopify documents none. */
const MAX_SEARCH_WORDS = 100;

// Query text -> lowercase word tokens. "*" and empty mean "no text filter". A hyphenated word stays one token ("t-shirt" is not "t" and "shirt").
// Each word is a condition every product is tried against: 5,000 of them held a connection for 20 s and overran Postgres's stack. A repeated
// word adds nothing to the match, and words after the first 100 distinct ones are not searched for.
export function searchTokens(text: string | null | undefined): string[] {
  return [...new Set((text ?? "").toLowerCase().match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu))].slice(0, MAX_SEARCH_WORDS);
}

/** The most alternatives one search word may be read as: the word itself, then the terms of its synonym groups. */
const MAX_ALTERNATIVES = 60;

/**
 * The most word conditions one whole search may emit, across every clause and every synonym alternative. The query's own words (at most
 * MAX_SEARCH_WORDS) always count first; synonym alternatives share what is left, and once it is spent a clause keeps only its plain words.
 */
export const MAX_TOTAL_WORD_CONDITIONS = 150;

/**
 * The search as clauses, every one of which a product must satisfy. A clause is its alternatives (any one is enough), each a list of words that all
 * must match. With no synonym groups it is one clause of one word each, the search as it always was. A group matches where one of its terms is the
 * run of words (the longest wins) at that place in the query; the clause is then every term of every group that holds that run, the run itself first.
 */
export function searchClauses(search: string | null | undefined, expansion?: string[][] | null): string[][][] {
  const words = searchTokens(search);
  if (!expansion?.length) return words.map((w) => [[w]]);
  const groups = expansion.map((terms) => terms.map((t) => searchTokens(t)).filter((t) => t.length > 0));
  const clauses: string[][][] = [];
  let budget = MAX_TOTAL_WORD_CONDITIONS - words.length; // the plain words are always kept; extras spend what is left
  for (let i = 0; i < words.length;) {
    let span = 1;
    const at = (term: string[], from: number) => term.every((w, k) => words[from + k] === w);
    for (const g of groups) for (const term of g) if (term.length > span && i + term.length <= words.length && at(term, i)) span = term.length;
    const run = words.slice(i, i + span);
    const holding = groups.filter((g) => g.some((term) => term.length === span && at(term, i)));
    const alternatives = new Map<string, string[]>([[run.join(" "), run]]);
    for (const g of holding) for (const term of g) {
      const key = term.join(" ");
      if (alternatives.size < MAX_ALTERNATIVES && !alternatives.has(key) && term.length <= budget) {
        alternatives.set(key, term);
        budget -= term.length;
      }
    }
    clauses.push([...alternatives.values()]);
    i += span;
  }
  return clauses;
}

/**
 * The conditions a product satisfies to be in a search (each ANDed by the caller): every clause of the words, or, for a product a boost rule pins,
 * the pin alone, which is still held to the visibility and the filters of the list.
 */
export function searchConditions(q: Pick<ProductListQuery, "search" | "expansion" | "pins">): SQL[] {
  const clauses = searchClauses(q.search, q.expansion).map((alternatives) =>
    sql`(${sql.join(alternatives.map((words) => sql`(${sql.join(words.map((w) => sql`(${wordMatch(w)})`), sql` and `)})`), sql` or `)})`);
  if (!clauses.length || !q.pins?.length) return clauses;
  return [sql`(${sql.join(clauses, sql` and `)} or p.id = any (${pinArray(q.pins)}))`];
}

const pinArray = (ids: string[]) => sql`${`{${ids.join(",")}}`}::uuid[]`;

const cmp = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);

// ---- list order -----------------------------------------------------------------------------
// The list order is the storefront's: a sort key, ties by legacy id, the whole list turned round for `reverse`. Postgres sorts and pages it.
// A key is a tuple of SQL values compared in order. Numbers and timestamps are exact in SQL: a timestamp counts in whole milliseconds, as a
// JS Date does, so two products created in the same millisecond tie and fall to the legacy id. Text keys (title, vendor, type) are ordered
// as JS orders `toLowerCase()` strings, by UTF-16 code unit, whatever the database's encoding and collation. SQL orders them by
// `base.cm__list_text_key` (db/0748): the lower-cased ASCII start of the text (at most 512 bytes), then one byte above ASCII when more
// follows. That key never disagrees with the JS order. For text that is all ASCII and at most 512 characters the key ends with the legacy id,
// so it is the whole order; other texts that share a key (a group) can be in any order in SQL, so the port puts each group in order by the JS rule.

const createdMs = sql`floor(extract(epoch from p.created_at) * 1000)`;
const updatedMs = sql`floor(extract(epoch from p.updated_at) * 1000)`;

// `key` names the sort key the order came from: two lists with the same `key` (and both in a collection, or neither) order alike.
type ListOrder = { key: string } & (
  | { kind: "numeric"; keys: SQL[] } // the last key is the legacy id, so the tuple is unique
  | { kind: "price" } // the lowest listed price, then the legacy id: read from the variants of the list's products (windowQuery)
  | { kind: "text"; column: "title" | "vendor" | "product_type" });

/** The order a list query asks for: the storefront's sort key, with the collection's default and Shopify's fallbacks applied. */
export function listOrder(q: ProductListQuery): ListOrder {
  let key = q.sortKey ?? "RELEVANCE";
  if (key === "COLLECTION_DEFAULT" || key === "MANUAL" || (key === "RELEVANCE" && !q.search && q.collection)) {
    const order = key === "MANUAL" ? "manual" : (q.collection?.sortOrder ?? "manual");
    key = ({ manual: "POSITION", best_selling: "CREATED_DESC", title: "TITLE", price: "PRICE", created: "CREATED_DESC" } as Record<string, string>)[order] ?? "POSITION";
  }
  // No sales data yet. Shopify then lists the newest product first (captured: conformance/events fixtures 003, 014, 015).
  if (key === "BEST_SELLING") key = "CREATED_DESC";
  // The recorded relevance order for text queries is oldest product first; there is no text ranking yet. A boost rule's products come first, in its order.
  if (key === "RELEVANCE" && q.search && q.pins?.length) {
    return { key: "RELEVANCE_PINNED", kind: "numeric", keys: [sql`coalesce(array_position(${pinArray(q.pins)}, p.id), ${q.pins.length + 1})::bigint`, sql`p.legacy_id`] };
  }
  if (key === "RELEVANCE") key = q.search || q.filters?.some((f) => f.queryExpr && queryExprHasPositiveWord(f.queryExpr)) ? "ID" : "POSITION";
  const id = sql`p.legacy_id`;
  switch (key) {
    // Outside a collection no product has a position, so all tie and the creation time decides.
    case "POSITION": return { key, kind: "numeric", keys: [...(q.collection ? [sql`cp.position`] : []), createdMs, id] };
    case "TITLE": return { key, kind: "text", column: "title" };
    case "VENDOR": return { key, kind: "text", column: "vendor" };
    case "PRODUCT_TYPE": return { key, kind: "text", column: "product_type" };
    // The lowest price among the variants a listing shows (its own and its combined-listing children's); a product with none sorts as 0.
    case "PRICE": return { key, kind: "price" };
    case "CREATED": case "CREATED_AT": return { key: "CREATED_AT", kind: "numeric", keys: [createdMs, id] };
    case "CREATED_DESC": return { key, kind: "numeric", keys: [sql`-${createdMs}`, id] };
    case "UPDATED_AT": return { key, kind: "numeric", keys: [updatedMs, id] };
    default: return { key: "ID", kind: "numeric", keys: [id] };
  }
}

/** The SQL keys of an order, `k0`, `k1`, ...: a price is 0 here and is joined from the statement's prices (listWindows). */
const orderKeys = (order: ListOrder): SQL[] => order.kind === "numeric" ? order.keys
  : order.kind === "price" ? [sql`0::bigint`, sql`p.legacy_id`]
  : [sql`base.cm__list_text_key(${sql.raw(`p.${order.column}`)}, p.legacy_id)`];

/**
 * Which products of a list to read. A cursor names a product by its legacy id (`decodeCursor(...).i`); one that is not in the list is
 * ignored, as the storefront has always done. `take` reads `count` products from the start of the window (just after `after`, or the
 * list's start) or from its end (just before `before`, or the list's end); `skip` skips that many first (no cursors, numeric orders).
 * `total: false` leaves the list uncounted, so a filter is checked only until the products asked for are found.
 */
export type ProductWindowRequest = { after?: number | null; before?: number | null; take: "start" | "end"; count: number; skip?: number; total?: boolean };
/** A list's products at their 0-based places in the whole list, with the list's length and the places of the cursors' products. */
export type ProductWindow = { total: number | null; afterPos: number | null; beforePos: number | null; at: Map<number, ProductRef> };

type WindowRow = { part: "n" | "a" | "b" | "p"; id: string | null; legacy_id: string | null; r: string | null; ord: string | null; total: string | null; a_lt: string | null; b_lt: string | null };
type MarketPriceRow = { id: string; legacy_id: string; fixed_min: string | null; fx_shop_min: string | null };
const cmpBig = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

function placeMarketPriceWindow(reverse: boolean, req: ProductWindowRequest, rows: MarketPriceRow[], presentment: Presentment): ProductWindow {
  const ex = exponentsOf(presentment.shopCurrency, presentment.currency);
  const priceOf = (shopMinor: bigint) => marketUnitPrice(shopMinor, presentment.rate, presentment.adjustmentBp, presentment.rounding, ex);
  const items = rows.map((r) => {
    const fixed = r.fixed_min == null ? null : BigInt(r.fixed_min);
    const fx = r.fx_shop_min == null ? null : priceOf(BigInt(r.fx_shop_min));
    const price = fixed != null && fx != null ? minMinor(fixed, fx) : (fixed ?? fx ?? 0n);
    return { id: r.id, legacyId: r.legacy_id, legacyBig: BigInt(r.legacy_id), price };
  });
  const sign = reverse ? -1 : 1;
  items.sort((a, b) => sign * (cmpBig(a.price, b.price) || cmpBig(a.legacyBig, b.legacyBig)));
  const total = items.length;
  const after = cursorId(req.after), beforeId = cursorId(req.before);
  const find = (legacy: number | null) => {
    if (legacy == null) return null;
    const i = items.findIndex((x) => Number(x.legacyId) === legacy);
    return i < 0 ? null : i;
  };
  const afterPos = find(after);
  const beforePos = find(beforeId);
  const start = afterPos != null ? afterPos + 1 : (req.skip ?? 0);
  const end = beforePos ?? total;
  const clampedEnd = Math.max(start, end);
  const count = Math.max(0, Math.floor(req.count));
  const from = req.take === "start" ? start : Math.max(start, clampedEnd - count);
  const to = req.take === "start" ? Math.min(clampedEnd, start + count) : clampedEnd;
  const at = new Map<number, ProductRef>();
  for (let i = from; i < to; i++) at.set(i, { id: items[i].id, legacyId: items[i].legacyId });
  return { total, afterPos, beforePos, at };
}

/** A cursor's legacy id as the list can match it: list ids are below 2^53 (cm__shop_counters.next_legacy_id), so any other number names no product. */
const cursorId = (n: number | null | undefined) => (n != null && Number.isSafeInteger(n) ? n : null);

/**
 * How a list statement prices its products (listWindows): up to FEW_TO_PRICE one by one by index; more, up to SOME_TO_PRICE, by an index
 * read per product in a lateral join; more still, in one pass over the shop's variants. At 25,000 products the pass cost 30 to 35 ms before
 * it priced anything and the lateral reads 4.4 µs a product, so they crossed near 5,000; the lateral reads beat the one-by-one probes from
 * about 1,000 products, so a smaller shop pays no more than it did when every product was probed.
 */
const FEW_TO_PRICE = 200;
const SOME_TO_PRICE = 4000;
/**
 * How many statements the plain windows of one read (`settleWindows`) are dealt into. More run at once and each reads fewer products: for
 * 20 collections of 5 to 500 products, 5 statements took at most 1.07 times as long as a statement per window, 4 up to 1.16 times. The
 * storefront's collections query may send 14 statements (query-count.test.ts), 4 more than with one statement for its windows.
 */
const SHARED_STATEMENTS = 5;
/** Up to this many memberships, a shared statement reads its collections' products one by one by key, past it in one pass over the shop. */
const FEW_MEMBERS = 2000;


/**
 * Puts the rows of one window query at their places in the list. The SQL returns the counts, each cursor's group (the rows whose key
 * equals the cursor's) and a page that ends on a whole group; within a group the JS rule decides.
 */
function placeWindow(kind: ListOrder["kind"], reverse: boolean, req: ProductWindowRequest, rows: WindowRow[]): ProductWindow {
  const sign = reverse ? -1 : 1;
  // Each text is lower-cased once, not at every comparison: a group can hold a whole list.
  const lower = new Map<WindowRow, string>();
  const low = (r: WindowRow) => { let l = lower.get(r); if (l === undefined) lower.set(r, (l = r.r!.toLowerCase())); return l; };
  const inGroup = kind === "text"
    ? (a: WindowRow, b: WindowRow) => sign * (cmp(low(a), low(b)) || cmp(Number(a.legacy_id), Number(b.legacy_id)))
    : () => 0;
  const parts = Map.groupBy(rows, (r) => r.part);
  const part = (name: WindowRow["part"]) => parts.get(name) ?? [];
  const counts = part("n")[0];
  const total = counts ? Number(counts.total) : null;
  const place = (group: WindowRow[], before: number, legacyId: number | null) => {
    const i = group.sort(inGroup).findIndex((r) => Number(r.legacy_id) === legacyId);
    return i < 0 ? null : before + i;
  };
  const after = cursorId(req.after), beforeId = cursorId(req.before);
  const groupA = part("a"), groupB = part("b");
  const afterPos = place(groupA, Number(counts?.a_lt ?? 0), after);
  const beforePos = place(groupB, Number(counts?.b_lt ?? 0), beforeId);
  const at = new Map<number, ProductRef>();
  const put = (pos: number, r: WindowRow) => at.set(pos, { id: r.id!, legacyId: r.legacy_id! });
  if (afterPos != null) groupA.forEach((r, i) => put(Number(counts!.a_lt) + i, r));
  if (beforePos != null) groupB.forEach((r, i) => put(Number(counts!.b_lt) + i, r));
  const page = part("p").sort((a, b) => Number(a.ord) - Number(b.ord) || inGroup(a, b));
  // The page is the run of whole groups just after the `after` group (or from the start), or just before the `before` group (or the end).
  const first = req.take === "start"
    ? (afterPos != null ? Number(counts!.a_lt) + groupA.length : (req.skip ?? 0))
    : (beforePos != null ? Number(counts!.b_lt) : total!) - page.length;
  page.forEach((r, i) => put(first + i, r));
  return { total, afterPos, beforePos, at };
}

/** The row value `left` comes before (`<`) or after (`>`) `right`, a one-row subquery, in a list read forward or (`reverse`) backward. */
const compare = (left: SQL, rel: "<" | ">", right: SQL, reverse: boolean) => sql`${left} ${sql.raw(reverse === (rel === "<") ? ">" : "<")} ${right}`;

/** A metafield value matches a filter value, without regard to case: a list type matches when any item is equal, any other type when the whole value is. */
const metafieldMatches = (m: string, value: string) =>
  sql`case when ${sql.raw(m)}.type like 'list.%'
    then exists (select 1 from jsonb_array_elements_text(${sql.raw(m)}.value::jsonb) e where lower(e) = lower(${value}))
    else lower(${sql.raw(m)}.value) = lower(${value}) end`;

const MAX_BIGINT = 9223372036854775807n;
const MIN_BIGINT = -9223372036854775808n;

/** A price filter's bound in minor units, held to what a bigint column can: no price is past that, so the clamped bound selects the same products. */
export function priceBound(major: number, currency: string): bigint {
  const minor = toMinor(major, currency);
  return minor >= 2 ** 63 ? MAX_BIGINT : minor <= -(2 ** 63) ? MIN_BIGINT : BigInt(minor);
}

/** The price filter's bounds in minor units (null: open on that side), or null for none. Only the first price range applied counts. */
export function priceRange(filters: ProductFilter[] | null | undefined, currency: string): { min: bigint | null; max: bigint | null } | null {
  const range = filters?.find((f) => f.price)?.price;
  return range ? { min: range.min == null ? null : priceBound(range.min, currency), max: range.max == null ? null : priceBound(range.max, currency) } : null;
}

function lowerShopBound(priceOf: (shopMinor: bigint) => bigint, minMarket: bigint): bigint | null {
  if (priceOf(MAX_BIGINT) < minMarket) return null;
  if (priceOf(MIN_BIGINT) >= minMarket) return MIN_BIGINT;
  let lo = MIN_BIGINT;
  let hi = MAX_BIGINT;
  while (lo < hi) {
    const mid = sumMinor([lo, shareMinor(subtractMinor(hi, lo), 1n, 2n)]);
    if (priceOf(mid) >= minMarket) hi = mid;
    else lo = sumMinor([mid, 1n]);
  }
  return lo;
}

function upperShopBound(priceOf: (shopMinor: bigint) => bigint, maxMarket: bigint): bigint | null {
  if (priceOf(MIN_BIGINT) > maxMarket) return null;
  if (priceOf(MAX_BIGINT) <= maxMarket) return MAX_BIGINT;
  let lo = MIN_BIGINT;
  let hi = MAX_BIGINT;
  while (lo < hi) {
    const mid = sumMinor([lo, shareMinor(sumMinor([subtractMinor(hi, lo), 1n]), 1n, 2n)]);
    if (priceOf(mid) <= maxMarket) lo = mid;
    else hi = subtractMinor(mid, 1n);
  }
  return lo;
}

export function marketPriceCondition(fixedCol: SQL, shopCol: SQL, range: { min: bigint | null; max: bigint | null }, presentment: Presentment | null): SQL {
  if (!presentment) {
    return sql`(${range.min == null ? sql`true` : sql`${shopCol} >= ${range.min}`} and ${range.max == null ? sql`true` : sql`${shopCol} <= ${range.max}`})`;
  }
  const ex = exponentsOf(presentment.shopCurrency, presentment.currency);
  const priceOf = (shopMinor: bigint) => marketUnitPrice(shopMinor, presentment.rate, presentment.adjustmentBp, presentment.rounding, ex);
  const shopMin = range.min == null ? null : lowerShopBound(priceOf, range.min);
  const shopMax = range.max == null ? null : upperShopBound(priceOf, range.max);
  const fixedCond = sql`(${fixedCol} is not null ${range.min == null ? sql`` : sql`and ${fixedCol} >= ${range.min}`} ${range.max == null ? sql`` : sql`and ${fixedCol} <= ${range.max}`})`;
  const fxEmpty = (range.min != null && shopMin == null) || (range.max != null && shopMax == null) || (shopMin != null && shopMax != null && shopMin > shopMax);
  const fxCond = fxEmpty
    ? sql`false`
    : sql`(${fixedCol} is null ${shopMin == null ? sql`` : sql`and ${shopCol} >= ${shopMin}`} ${shopMax == null ? sql`` : sql`and ${shopCol} <= ${shopMax}`})`;
  return sql`(${fixedCond} or ${fxCond})`;
}

function priceFilterSql(orgId: string, range: { min: bigint | null; max: bigint | null }, presentment: Presentment | null): SQL {
  if (!presentment) {
    return listedVariantExists(orgId, marketPriceCondition(sql`null::bigint`, sql`v.price_minor`, range, null));
  }
  return listedVariantExists(
    orgId,
    marketPriceCondition(sql`mp.price_minor`, sql`v.price_minor`, range, presentment),
    sql`left join base.cm__market_prices mp on mp.org_id = ${orgId} and mp.org_id = v.org_id and mp.market_id = ${presentment.marketId} and mp.variant_id = v.id`,
  );
}

const queryComparators = { ">": gt, ">=": gte, "<": lt, "<=": lte, "": eq } as const;

export function parseProductQueryDate(raw: string): { date: Date; bareDay: boolean } | null {
  if (!raw || /^[=<>]/.test(raw)) return null;
  const bareDay = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const date = new Date(bareDay ? `${raw}T00:00:00.000Z` : raw);
  // PostgreSQL rejects year 0 and 5+ digit ISO years with 22008.
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) return null;
  if (bareDay && date.toISOString().slice(0, 10) !== raw) return null;
  return { date, bareDay };
}

function queryExprHasPrice(expr: ProductQueryExpr): boolean {
  switch (expr.op) {
    case "atom": return expr.atom.kind === "price";
    case "not": return queryExprHasPrice(expr.item);
    case "and": case "or": return expr.items.some(queryExprHasPrice);
  }
}

function queryExprHasPositiveWord(expr: ProductQueryExpr, negated = false): boolean {
  switch (expr.op) {
    case "atom": return !negated && expr.atom.kind === "word";
    case "not": return queryExprHasPositiveWord(expr.item, !negated);
    case "and": case "or": return expr.items.some((item) => queryExprHasPositiveWord(item, negated));
  }
}

function queryAtomSql(orgId: string, atom: ProductQueryAtom, currency: string, presentment: Presentment | null): SQL {
  switch (atom.kind) {
    case "boolean":
      return atom.value ? sql`true` : sql`false`;
    case "word": {
      const tokens = searchTokens(atom.value);
      return tokens.length ? sql`(${sql.join(tokens.map((t) => sql`(${wordMatch(t)})`), sql` and `)})` : sql`true`;
    }
    case "vendor":
      return atom.value.includes("*") ? ilike(p.vendor, wildcardLike(atom.value)) : sql`lower(p.vendor) = lower(${atom.value})`;
    case "product_type":
      return atom.value.includes("*") ? ilike(p.productType, wildcardLike(atom.value)) : sql`lower(p.product_type) = lower(${atom.value})`;
    case "tag":
      return atom.value.includes("*")
        ? sql`exists (select 1 from unnest(p.tags) t where t ilike ${wildcardLike(atom.value)})`
        : sql`exists (select 1 from unnest(p.tags) t where lower(t) = lower(${atom.value}))`;
    case "title":
      return ilike(p.title, containsLike(atom.value));
    case "handle":
      return atom.value.includes("*") ? ilike(p.handle, wildcardLike(atom.value)) : sql`lower(p.handle) = lower(${atom.value})`;
    case "sku":
      return listedVariantExists(
        orgId,
        atom.value.includes("*")
          ? sql`v.sku is not null and v.sku ilike ${wildcardLike(atom.value)}`
          : sql`v.sku is not null and lower(v.sku) = lower(${atom.value})`,
      );
    case "available_for_sale": {
      const hasAvailable = listedVariantExists(orgId, variantAvailable(orgId));
      return atom.value ? hasAvailable : sql`not ${hasAvailable}`;
    }
    case "id": {
      const parsedGid = parseGid(atom.value);
      if (parsedGid && parsedGid.type !== "Product") return sql`false`;
      const legacyId = legacyIdFromString(parsedGid ? parsedGid.id : atom.value);
      if (legacyId === null) return sql`false`;
      return queryComparators[atom.op](p.legacyId, legacyId);
    }
    case "price": {
      const minor = priceBound(atom.value, presentment?.currency ?? currency);
      if (atom.op === ">") {
        if (minor === MAX_BIGINT) return sql`false`;
        return priceFilterSql(orgId, { min: sumMinor([minor, 1n]), max: null }, presentment);
      }
      if (atom.op === "<") {
        if (minor === MIN_BIGINT) return sql`false`;
        return priceFilterSql(orgId, { min: null, max: subtractMinor(minor, 1n) }, presentment);
      }
      const range = atom.op === ">="
        ? { min: minor, max: null }
        : atom.op === "<="
          ? { min: null, max: minor }
          : { min: minor, max: minor };
      return priceFilterSql(orgId, range, presentment);
    }
    case "date": {
      const parsed = parseProductQueryDate(atom.value);
      if (!parsed) return sql`false`;
      const column = atom.field === "created_at" ? p.createdAt : p.updatedAt;
      if (parsed.bareDay) {
        const start = sql`${parsed.date.toISOString()}::timestamptz`;
        const nextDay = sql`${start} + interval '24 hours'`;
        switch (atom.op) {
          case "": return and(sql`${column} >= ${start}`, sql`${column} < ${nextDay}`)!;
          case "<=": return sql`${column} < ${nextDay}`;
          case ">": return sql`${column} >= ${nextDay}`;
          case ">=": return sql`${column} >= ${start}`;
          case "<": return sql`${column} < ${start}`;
        }
      }
      return queryComparators[atom.op](column, parsed.date);
    }
  }
}

function productQuerySql(orgId: string, expr: ProductQueryExpr, currency: string, presentment: Presentment | null): SQL {
  switch (expr.op) {
    case "atom": return queryAtomSql(orgId, expr.atom, currency, presentment);
    case "not": return not(productQuerySql(orgId, expr.item, currency, presentment));
    case "and": return expr.items.length ? and(...expr.items.map((x) => productQuerySql(orgId, x, currency, presentment)))! : sql`true`;
    case "or": return expr.items.length ? or(...expr.items.map((x) => productQuerySql(orgId, x, currency, presentment)))! : sql`false`;
  }
}

/**
 * The SQL of each product filter, grouped the way Shopify combines them: values of one kind (one option name, one metafield) are alternatives,
 * different kinds all have to hold, and only the first price range counts. The keys name the facet a group belongs to, so a facet can
 * leave its own group out of its counts.
 */
export function filterGroups(orgId: string, filters: ProductFilter[] | null | undefined, currency: string, presentment?: Presentment | null): Map<string, SQL[]> {
  const groups = new Map<string, SQL[]>();
  const add = (kind: string, frag: SQL) => groups.set(kind, [...(groups.get(kind) ?? []), frag]);
  for (const [idx, f] of (filters ?? []).entries()) {
    if (f.available != null) {
      // Shopify: out of stock means a variant that cannot be bought, so a product with one sold-out size is listed too.
      const available = variantAvailable(orgId);
      add("available", listedVariantExists(orgId, f.available ? available : sql`not ${available}`));
    }
    if (f.availableForSale != null) {
      // Product-level availability (`search(unavailableProducts:)` and `predictiveSearch(unavailableProducts:)`): a product is available iff at least one listed variant is available.
      const hasAvailable = listedVariantExists(orgId, variantAvailable(orgId));
      add(`availableForSale:${f.availableForSale}`, f.availableForSale ? hasAvailable : sql`not ${hasAvailable}`);
    }
    if (f.price && !groups.has("price")) {
      const range = priceRange(filters, presentment?.currency ?? currency)!;
      add("price", priceFilterSql(orgId, range, presentment ?? null));
    }
    if (f.productType != null) add("productType", sql`lower(p.product_type) = lower(${f.productType})`);
    if (f.productVendor != null) add("productVendor", sql`lower(p.vendor) = lower(${f.productVendor})`);
    if (f.tag != null) add("tag", sql`exists (select 1 from unnest(p.tags) t where lower(t) = lower(${f.tag}))`);
    if (f.queryExpr != null) add(`queryExpr:${idx}`, productQuerySql(orgId, f.queryExpr, currency, presentment ?? null));
    if (f.variantOption) {
      add(`variantOption:${f.variantOption.name.toLowerCase()}`, listedVariantExists(orgId,
        sql`lower(o.name) = lower(${f.variantOption.name}) and lower(ov.name) = lower(${f.variantOption.value})`,
        sql`join base.cm__variant_option_values vov on vov.org_id = v.org_id and vov.variant_id = v.id
          join base.cm__product_options o on o.org_id = vov.org_id and o.id = vov.option_id
          join base.cm__product_option_values ov on ov.org_id = vov.org_id and ov.id = vov.option_value_id`));
    }
    if (f.category) {
      // The category and everything below it.
      add("category", sql`p.category_id in (
        with recursive d as (
          select c.id from base.cm__taxonomy_categories c where c.org_id = ${orgId} and c.id = ${categoryIdOf(f.category.id)}
          union all select c.id from base.cm__taxonomy_categories c join d on c.parent_id = d.id where c.org_id = ${orgId}
        ) select id from d)`);
    }
    for (const mf of [f.productMetafield, f.taxonomyMetafield]) {
      if (mf) add(`productMetafield:${mf.namespace}.${mf.key}`, sql`exists (select 1 from base.cm__metafields m where m.org_id = ${orgId} and m.org_id = p.org_id and m.owner_type = 'PRODUCT' and m.owner_id = p.id
        and m.namespace = ${mf.namespace} and m.key = ${mf.key} and ${metafieldMatches("m", mf.value)})`);
    }
    if (f.variantMetafield) {
      const mf = f.variantMetafield;
      add(`variantMetafield:${mf.namespace}.${mf.key}`, listedVariantExists(orgId,
        sql`m.namespace = ${mf.namespace} and m.key = ${mf.key} and ${metafieldMatches("m", mf.value)}`,
        sql`join base.cm__metafields m on m.org_id = v.org_id and m.owner_type = 'PRODUCTVARIANT' and m.owner_id = v.id`));
    }
  }
  return groups;
}

// ---- the port -----------------------------------------------------------------------------

const relatedProducts = standardTemplate("14")!;
const relatedDisplay = standardTemplate("15")!;
const complementaryProducts = standardTemplate("17")!;
const recommendationLimit = 10;

function recommendationId(value: string): bigint | null {
  const parsed = parseGid(value);
  return parsed?.type === "Product" ? legacyIdFromString(parsed.id) : null;
}

function recommendationIds(value: string): bigint[] {
  const ids = new Set<bigint>();
  for (const reference of referencedGids("list.product_reference", value)) {
    const id = recommendationId(reference);
    if (id !== null) ids.add(id);
  }
  return [...ids];
}

/** `ownReads` is told how many product lists are about to be read by a statement of their own, and may throw to refuse them. */
export function createCatalogPort(db: Queryable, orgId: string, ownReads?: (n: number) => void, country?: string | null) {
  let shopCache: Promise<Shop> | undefined;
  let markets: Market[] | undefined;
  let marketsRead: Promise<Market[]> | undefined;
  let rates: RateMemo | undefined;
  const market = async () => {
    if (markets) return marketOfCountry(db, orgId, country, markets);
    marketsRead ??= readMarkets(db, orgId).then((loaded) => (markets = loaded));
    return marketOfCountry(db, orgId, country, await marketsRead);
  };
  let presentmentCache: Promise<Presentment | null> | undefined;
  const presentment = (): Promise<Presentment | null> => (presentmentCache ??= (async () => {
    const s = await shop();
    const m = await market();
    if (!m || m.isPrimary) return null;
    return loadPresentment(db, orgId, m, s.currency, [], undefined, rates);
  })());

  async function shop(): Promise<Shop> {
    shopCache ??= shopByOrg(db, orgId).then(([r]) => {
      markets ??= unpackMarkets(r.markets);
      rates ??= rateMemo(r.currency, r.rates);
      return {
        name: r.name, moneyFormat: r.moneyFormat, orgId,
        description: typeof r.description === "string" ? r.description : null,
        currency: r.currency, country: r.country,
      };
    });
    return shopCache;
  }

  function hydrate(batch: ProductBatch): Product[] {
    if (batch.markets) markets ??= unpackMarkets(batch.markets);
    const { products: productRows, categories: categoryRows, media: mediaRows, options: optionRows,
      values: valueRows, choices: vovRows, variants: variantRows } = batch;
    const categories = new Map<string, Category>();
    for (const r of categoryRows) {
      if (r.depth === 0) categories.set(r.leaf, { id: r.id, name: r.name, ancestors: [] });
      else categories.get(r.leaf)!.ancestors.push({ id: r.id, name: r.name });
    }
    const valuesByOption = new Map<string, OptionValue[]>();
    for (const r of valueRows) {
      const list = valuesByOption.get(r.optionId) ?? [];
      list.push({ id: r.id, legacyId: String(r.legacyId), name: r.name, position: r.position, swatchColor: r.swatchColor, swatchMediaId: r.swatchMediaId });
      valuesByOption.set(r.optionId, list);
    }
    const optionsByProduct = new Map<string, Option[]>();
    for (const r of optionRows) {
      const list = optionsByProduct.get(r.productId) ?? [];
      list.push({ id: r.id, legacyId: String(r.legacyId), name: r.name, position: r.position, values: valuesByOption.get(r.id) ?? [] });
      optionsByProduct.set(r.productId, list);
    }
    const valueByVariantOption = new Map<string, string>(); // `${variantId}|${optionId}` -> option value id
    for (const r of vovRows) valueByVariantOption.set(`${r.variantId}|${r.optionId}`, r.optionValueId);
    const mediaByProduct = new Map<string, Media[]>();
    const extraMedia = mediaRows.map(({ productId, ...media }) => {
      if (productId) {
        const list = mediaByProduct.get(productId) ?? [];
        list.push(media);
        mediaByProduct.set(productId, list);
      }
      return media;
    });
    const variantsByProduct = new Map<string, Variant[]>();
    for (const r of variantRows) {
      const options = optionsByProduct.get(r.listing_id) ?? [];
      const valueIndexes = options.map((o) => o.values.findIndex((v) => v.id === valueByVariantOption.get(`${r.id}|${o.id}`)));
      const list = variantsByProduct.get(r.listing_id) ?? [];
      list.push({
        id: r.id, legacyId: String(r.legacy_id), ownerId: r.owner_id, title: r.title, sku: r.sku, barcode: r.barcode, position: r.position,
        priceMinor: String(r.price_minor), compareAtMinor: r.compare_at_minor == null ? null : String(r.compare_at_minor),
        currency: String(r.currency).trim(), mediaId: r.media_id, taxable: r.taxable, requiresShipping: r.requires_shipping,
        weightGrams: r.weight_grams, available: r.available,
        sellable: r.sellable == null ? null : Number(r.sellable), backorder: r.sellable != null && Number(r.sellable) === 0 && r.inventory_policy === "continue",
        components: r.components, groupedBy: r.grouped_by, valueIndexes,
      });
      variantsByProduct.set(r.listing_id, list);
    }
    return productRows.map((r) => ({
      id: r.id, legacyId: String(r.legacyId), handle: r.handle, title: r.title, description: r.description, descriptionHtml: r.descriptionHtml,
      vendor: r.vendor, productType: r.productType, tags: r.tags, isGiftCard: r.isGiftCard,
      category: r.categoryId == null ? null : (categories.get(r.categoryId) ?? null),
      seoTitle: r.seoTitle, seoDescription: r.seoDescription, publishedAt: r.publishedAt ? new Date(r.publishedAt) : null, createdAt: new Date(r.createdAt), updatedAt: new Date(r.updatedAt),
      combinedListingParentId: r.combinedListingParentId,
      media: mediaByProduct.get(r.id) ?? [], extraMedia, options: optionsByProduct.get(r.id) ?? [], variants: variantsByProduct.get(r.id) ?? [],
    }));
  }

  async function products(by: { handles?: string[]; legacyIds?: string[]; ids?: string[] }, listedOnly = false): Promise<(Product | null)[]> {
    const wanted = by.handles ?? by.legacyIds ?? by.ids ?? [];
    if (!wanted.length) return [];
    const queryIds = by.legacyIds ? wanted.filter((id) => legacyIdFromString(id) !== null) : wanted;
    if (!queryIds.length) return wanted.map(() => null);
    const read = by.handles ? byHandles : by.legacyIds ? byLegacyIds : listedOnly ? byRecommendationIds : byIds;
    const hydrated = hydrate((await read(db, orgId, queryIds, !markets))[0]);
    const byKey = new Map(hydrated.map((x) => [by.handles ? x.handle : by.legacyIds ? x.legacyId : x.id, x]));
    return wanted.map((w) => byKey.get(w) ?? null);
  }

  async function listingFamily(handle: string): Promise<Product[]> {
    return hydrate((await byFamily(db, orgId, handle, !markets))[0]);
  }

  // Variant uuid -> the product that owns it (not a combined listing that merely shows it).
  async function productsByVariantIds(variantIds: string[]): Promise<Map<string, Product>> {
    if (!variantIds.length) return new Map();
    const rows = await db.select({ id: cm.variants.id, productId: cm.variants.productId }).from(cm.variants)
      .where(and(eq(cm.variants.orgId, orgId), inArray(cm.variants.id, variantIds)));
    const owners = await products({ ids: [...new Set(rows.map((r) => r.productId))] });
    const byId = new Map(owners.filter((o): o is Product => o != null).map((o) => [o.id, o]));
    return new Map(rows.flatMap((r) => (byId.has(r.productId) ? [[r.id, byId.get(r.productId)!] as const] : [])));
  }

  async function productsByVariantLegacyIds(legacyIds: string[]): Promise<Map<string, Product>> {
    const parsed = validLegacyIds(legacyIds);
    if (!parsed.length) return new Map();
    const rows = await db.select({ legacyId: cm.variants.legacyId, productId: cm.variants.productId }).from(cm.variants)
      .where(and(eq(cm.variants.orgId, orgId), inArray(cm.variants.legacyId, parsed)));
    if (!rows.length) return new Map();
    const owners = await products({ ids: [...new Set(rows.map((r) => r.productId))] });
    const byId = new Map(owners.filter((o): o is Product => o != null).map((o) => [o.id, o]));
    return new Map(rows.flatMap((r) => (byId.has(r.productId) ? [[String(r.legacyId), byId.get(r.productId)!] as const] : [])));
  }

  async function productByVariantLegacyId(legacyId: string): Promise<Product | null> {
    return (await productsByVariantLegacyIds([legacyId])).get(legacyId) ?? null;
  }

  /**
   * One window of the ordered, filtered product list of a collection, a search, or the whole catalog: the products a page shows, at their
   * places in the whole list. One statement: Postgres filters, counts, finds the cursors' products and reads only the page (keyset).
   */
  async function listWindow(q: ProductListQuery, req: ProductWindowRequest): Promise<ProductWindow> {
    return (await listWindows([{ q, req }]))[0];
  }

  /** Several list windows (`settleWindows`); the first that fails, in the order asked, fails them all. */
  async function listWindows(asks: { q: ProductListQuery; req: ProductWindowRequest }[]): Promise<ProductWindow[]> {
    return (await settleWindows(asks)).map((r) => { if (r.status === "rejected") throw r.reason; return r.value; });
  }

  /**
   * Several list windows (a collections list asks one per collection), each settled on its own. Windows that only name a collection (no
   * cursor, filter or search) are dealt round into SHARED_STATEMENTS statements (`sharedWindows`), so a collections list costs the same
   * statements however long it is: each statement reads its windows' products once, where each window of its own would scan the shop again
   * for its count and for its page, and the statements run at once on the pool's connections. One statement for them all read every product
   * and price on one connection, which took 20 collections of 5 to 500 products half as long again as a statement per window. Every
   * other window is a statement of its own, run at once with the rest: one statement would read them one after another, which took a
   * collections list with a filter three times as long. A window that fails fails only the windows of its statement.
   */
  async function settleWindows(asks: { q: ProductListQuery; req: ProductWindowRequest }[]): Promise<PromiseSettledResult<ProductWindow>[]> {
    if (!asks.length) return [];
    const hasPriceFilter = asks.some(({ q }) => q.filters?.some((f) => f.price || (f.queryExpr && queryExprHasPrice(f.queryExpr))));
    const hasPriceSort = asks.some(({ q }) => listOrder(q).kind === "price");
    const activePresentment = (hasPriceFilter || hasPriceSort) ? await presentment() : null;
    const currency = hasPriceFilter ? (activePresentment?.currency ?? (await shop()).currency) : "";
    const isMarketPrice = (q: ProductListQuery) => activePresentment != null && listOrder(q).kind === "price";
    const sets = new Map<string, number[]>();
    const alone: number[] = [];
    // A plain window that repeats an earlier one (its collection, order and page, perhaps in other words) takes that window's answer, so a
    // shared read holds each collection once.
    const firstAsk = new Map<string, number>();
    const repeats = new Map<number, number>();
    asks.forEach(({ q, req }, n) => {
      const plain = asks.length > 1 && q.collection && !searchTokens(q.search).length && !filterGroups(orgId, q.filters, currency, activePresentment).size
        && cursorId(req.after) == null && cursorId(req.before) == null && req.total !== false && !req.skip;
      if (!plain) return alone.push(n);
      const sig = JSON.stringify([listOrder(q).key, !!q.reverse, req.take, Math.max(0, Math.floor(req.count))]);
      const same = JSON.stringify([sig, q.collection!.id]);
      const first = firstAsk.get(same);
      if (first != null) return void repeats.set(n, first);
      firstAsk.set(same, n);
      sets.set(sig, [...(sets.get(sig) ?? []), n]);
    });
    const shared = [...sets.values()];
    if (shared.length === 1 && shared[0].length === 1) alone.push(...shared.splice(0)[0]);
    ownReads?.(alone.length);
    const deal = (groups: number[][]) => {
      const statements: number[][][] = Array.from({ length: Math.min(SHARED_STATEMENTS, groups.flat().length) }, () => []);
      let dealt = 0;
      groups.forEach((ns, set) => { for (const n of ns) (statements[dealt++ % statements.length][set] ??= []).push(n); });
      return statements.map((g) => g.filter(Boolean));
    };
    const plainShared = shared.filter((ns) => !isMarketPrice(asks[ns[0]].q));
    const marketShared = shared.filter((ns) => isMarketPrice(asks[ns[0]].q));
    const plainAlone = alone.filter((n) => !isMarketPrice(asks[n].q));
    const marketAlone = alone.filter((n) => isMarketPrice(asks[n].q));
    type Rows = (WindowRow & { n: number })[];
    type MarketRows = (MarketPriceRow & { n: number })[];
    const read = async (parts: Part[]): Promise<Map<number, Rows>> => Map.groupBy((await db.execute<WindowRow & { n: number }>(withPrices(parts))).rows, (r) => r.n);
    const readMarket = async (parts: Part[]): Promise<Map<number, MarketRows>> =>
      Map.groupBy((await db.execute<MarketPriceRow & { n: number }>(withPrices(parts, activePresentment!))).rows, (r) => r.n);
    const plainReads = [
      ...plainAlone.map((n) => ({ ns: [n], rows: read([windowQuery(n, asks[n].q, asks[n].req, currency, activePresentment)]) })),
      ...deal(plainShared).map((sets) => ({
        ns: sets.flat(),
        rows: read(sets.map((ns, g) => sharedWindows(g, ns.map((n) => ({ n, collectionId: asks[n].q.collection!.id })), asks[ns[0]].q, asks[ns[0]].req))),
      })),
    ];
    const marketReads = [
      ...marketAlone.map((n) => ({ ns: [n], rows: readMarket([marketWindowQuery(n, asks[n].q, currency, activePresentment!)]) })),
      ...deal(marketShared).map((sets) => ({
        ns: sets.flat(),
        rows: readMarket(sets.map((ns, g) => marketSharedWindows(g, ns.map((n) => ({ n, collectionId: asks[n].q.collection!.id }))))),
      })),
    ];
    const [plainSettled, marketSettled] = await Promise.all([
      Promise.allSettled(plainReads.map((r) => r.rows)),
      Promise.allSettled(marketReads.map((r) => r.rows)),
    ]);
    const byWindow = new Map<number, PromiseSettledResult<Map<number, Rows>>>();
    plainReads.forEach(({ ns }, i) => { for (const n of ns) byWindow.set(n, plainSettled[i]); });
    const byMarketWindow = new Map<number, PromiseSettledResult<Map<number, MarketRows>>>();
    marketReads.forEach(({ ns }, i) => { for (const n of ns) byMarketWindow.set(n, marketSettled[i]); });
    return asks.map(({ q, req }, n): PromiseSettledResult<ProductWindow> => {
      const own = repeats.get(n) ?? n;
      if (isMarketPrice(q)) {
        const got = byMarketWindow.get(own)!;
        return got.status === "rejected" ? got : { status: "fulfilled", value: placeMarketPriceWindow(!!q.reverse, req, got.value.get(own) ?? [], activePresentment!) };
      }
      const got = byWindow.get(own)!;
      return got.status === "rejected" ? got : { status: "fulfilled", value: placeWindow(listOrder(q).kind, !!q.reverse, req, got.value.get(own) ?? []) };
    });
  }

  function collectionMembersCte(
    g: number,
    members: { n: number; collectionId: string }[],
    options: { products?: SQL; direct?: SQL; columns?: SQL; visibleInLarge?: boolean } = {},
  ): { m: string; list: SQL; ns: SQL } {
    const m = `m${g}`;
    const z = `z${g}`;
    const ns = sql`${`{${members.map((x) => x.n).join(",")}}`}::int[]`;
    const ids = sql`${`{${members.map((x) => x.collectionId).join(",")}}`}::uuid[]`;
    const member = sql`(${ns})[array_position(${ids}, cp.collection_id)] as n, p.id, p.legacy_id`;
    const products = options.products ?? sql`base.cm__products p`;
    const directSelect = options.direct ? sql`${member}, ${options.direct}` : member;
    const largeSelect = options.columns ? sql`${member}, ${options.columns}` : member;
    const visibleInLarge = options.visibleInLarge ?? true;
    const list = sql`${sql.raw(z)} as materialized (select count(*) as n from base.cm__collection_products cp where cp.org_id = ${orgId} and cp.collection_id = any (${ids})),
      ${sql.raw(m)} as materialized (select ${directSelect}
        from base.cm__collection_products cp cross join lateral (select p.* from base.cm__products p where p.org_id = cp.org_id and p.id = cp.product_id offset 0) p
        where cp.org_id = ${orgId} and cp.collection_id = any (${ids}) and ${visible(p)} and (select n from ${sql.raw(z)}) <= ${FEW_MEMBERS}
      union all
      select ${largeSelect}
        from base.cm__collection_products cp join ${products} on p.org_id = cp.org_id and p.id = cp.product_id
        where cp.org_id = ${orgId} and cp.collection_id = any (${ids}) ${visibleInLarge ? sql`and ${visible(p)}` : sql``} and (select n from ${sql.raw(z)}) > ${FEW_MEMBERS})`;
    return { m, list, ns };
  }

  function marketSharedWindows(g: number, members: { n: number; collectionId: string }[]): Part {
    const { m, list } = collectionMembersCte(g, members);
    const body = sql`(select m.n, m.id, m.legacy_id::text as legacy_id, pr.fixed_min::text as fixed_min, pr.fx_shop_min::text as fx_shop_min
      from ${sql.raw(m)} m join prices pr on pr.id = m.id)`;
    return { body, ctes: [list], priced: [m] };
  }

  function marketWindowQuery(n: number, q: ProductListQuery, currency: string, activePresentment: Presentment): Part {
    const conditions = searchConditions(q);
    const groups = [...filterGroups(orgId, q.filters, currency, activePresentment).values()].map((frags) => sql`and (${sql.join(frags, sql` or `)})`);
    const scan = sql`select p.id, p.legacy_id
      from base.cm__products p
      ${q.collection ? sql`join base.cm__collection_products cp on cp.org_id = p.org_id and cp.product_id = p.id and cp.collection_id = ${q.collection.id}` : sql``}
      where p.org_id = ${orgId} and ${visible(p)} ${sql.join(conditions.map((c) => sql`and ${c}`), sql` `)} ${sql.join(groups, sql` `)}`;
    const body = sql`(select ${n}::int as n, s.id, s.legacy_id::text as legacy_id, pr.fixed_min::text as fixed_min, pr.fx_shop_min::text as fx_shop_min
      from ${sql.raw(`s${n}`)} s join prices pr on pr.id = s.id)`;
    return { body, ctes: [sql`${sql.raw(`s${n}`)} as materialized (${scan})`], priced: [`s${n}`] };
  }

  /**
   * The statement of some parts. The products of the lists sorted by price, then the lowest price of each product any of them holds (its own
   * variants and its combined-listing children's; none is 0), are read once for the statement: the lists of a collections list share most
   * products. How is chosen by how many products there are (FEW_TO_PRICE), once they are known (`how`, checked before any branch runs). The planner chose between those itself, and a small list it misjudged (a collection it guessed at thousands of
   * products) hashed every variant of the shop. The LIMITs, which never cut (each branch runs for that many products at most), keep the
   * planner from costing an index read per product of a large list: that estimate took a one-window statement past jit_above_cost, and
   * compiling it cost a second.
   */
  function withPrices(parts: Part[], activePresentment?: Presentment): SQL {
    const priced = parts.flatMap((part) => part.priced ?? []);
    // One list from windowQuery holds each product once; the products of several lists, or of a shared read, are made distinct.
    const one = priced.length === 1 && priced[0].startsWith("s");
    const mpJoin = activePresentment
      ? sql`left join base.cm__market_prices mp on mp.org_id = ${orgId} and mp.market_id = ${activePresentment.marketId} and mp.variant_id = v.id`
      : sql``;
    const fewBranch = activePresentment
      ? sql`select p.id, pr.fixed_min, pr.fx_shop_min
          from (select u.id, ${orgId}::uuid as org_id from u limit ${FEW_TO_PRICE}) p
          left join lateral (
            select min(mp.price_minor) as fixed_min, min(v.price_minor) filter (where mp.variant_id is null) as fx_shop_min
            from base.cm__variants v ${mpJoin}
            where v.org_id = p.org_id and ${LISTED_VARIANT}
          ) pr on true
          where (select how from how) = 'few'`
      : sql`select p.id, coalesce((select min(v.price_minor) from base.cm__variants v where v.org_id = p.org_id and ${LISTED_VARIANT}), 0) as price
          from (select u.id, ${orgId}::uuid as org_id from u limit ${FEW_TO_PRICE}) p where (select how from how) = 'few'`;
    const someOuterCols = activePresentment ? sql`min(m.fixed_min), min(m.fx_shop_min)` : sql`coalesce(min(m.price), 0)`;
    const someInnerCols = activePresentment
      ? sql`min(mp.price_minor) as fixed_min, min(v.price_minor) filter (where mp.variant_id is null) as fx_shop_min`
      : sql`min(v.price_minor) as price`;
    const manyCols = activePresentment
      ? sql`min(mp.price_minor), min(v.price_minor) filter (where mp.variant_id is null)`
      : sql`coalesce(min(v.price_minor), 0)`;
    const prices = sql`u as materialized (${one ? sql.raw(`select id from ${priced[0]}`) : sql`select distinct id from (${sql.join(priced.map((name) => sql.raw(`select id from ${name}`)), sql` union all `)}) l`}),
      how as materialized (select case when u.n <= ${FEW_TO_PRICE} then 'few' when u.n <= ${SOME_TO_PRICE} then 'some' else 'many' end as how
          from (select count(*) as n from u) u),
      prices as materialized (
        ${fewBranch}
        union all
        select l.id, ${someOuterCols} from (select s.id, s.id as listed from (select id from u limit ${SOME_TO_PRICE}) s union all
            select s.id, c.id from (select id from u limit ${SOME_TO_PRICE}) s join base.cm__products c on c.org_id = ${orgId} and c.combined_listing_parent_id = s.id
              and ${visibleListingChild}) l
          left join lateral (select ${someInnerCols} from base.cm__variants v ${mpJoin} where v.org_id = ${orgId} and v.product_id = l.listed) m on true
          where (select how from how) = 'some' group by l.id
        union all
        select l.id, ${manyCols} from (select u.id, u.id as listed from u union all
            select u.id, c.id from u join base.cm__products c on c.org_id = ${orgId} and c.combined_listing_parent_id = u.id
              and ${visibleListingChild}) l
          left join base.cm__variants v on v.org_id = ${orgId} and v.product_id = l.listed
          ${mpJoin}
          where (select how from how) = 'many' group by l.id)`;
    const ctes = [...parts.flatMap((part) => part.ctes ?? []), ...(priced.length ? [prices] : [])];
    return sql`${ctes.length ? sql`with ${sql.join(ctes, sql`, `)} ` : sql``}select * from (${sql.join(parts.map((part) => part.body), sql` union all `)}) windows`;
  }

  /** A part of the list statement: rows of the windows it answers, the CTEs it reads, and the CTEs whose products the statement prices. */
  type Part = { body: SQL; ctes?: SQL[]; priced?: string[] };

  /**
   * The windows of several collections in one order, each the first or last `count` products of its collection, with no cursor, and each
   * collection once (`array_position` names a row's window by its collection). Their
   * products are read once (`m<g>`), and window functions over each collection's rows give its count and its page as `windowQuery`
   * gives them: the same rows, `ord` the place of each key in list order.
   */
  function sharedWindows(g: number, members: { n: number; collectionId: string }[], q: ProductListQuery, req: ProductWindowRequest): Part {
    const order = listOrder(q);
    const reverse = !!q.reverse;
    const count = Math.max(0, Math.floor(req.count));
    // From the end, the page is read in the opposite direction; the rows still come back in list order (`ord`).
    const desc = req.take === "end" ? !reverse : reverse;
    const keys = orderKeys(order);
    const names = keys.map((_, i) => `k${i}`);
    const by = (dir: boolean) => sql.raw(names.map((k) => `x.${k} ${dir ? "desc" : "asc"}`).join(", "));
    const ids = sql`${`{${members.map((x) => x.collectionId).join(",")}}`}::uuid[]`;
    // `= any` and not a join to the list of collections: the planner then estimates each collection's size, and reads the shop's products in
    // one pass for a large set (a join from unnest() was guessed at a tenth of the rows and probed the products once per membership).
    // A text key is worked out once per product (a product is in many of the collections), in a subquery the planner keeps apart (OFFSET 0).
    const products = order.kind === "text"
      ? sql`(select p.id, p.org_id, p.legacy_id, ${sql.raw(`p.${order.column}`)} as r, ${keys[0]} as k0 from base.cm__products p
          where p.org_id = ${orgId} and ${visible(p)}
            and p.id in (select cp.product_id from base.cm__collection_products cp where cp.org_id = ${orgId} and cp.collection_id = any (${ids})) offset 0) p`
      : sql`base.cm__products p`;
    const columns = order.kind === "text" ? sql`p.r, p.k0` : sql`null::text as r, ${sql.join(keys.map((k, i) => sql`${k} as ${sql.raw(names[i])}`), sql`, `)}`;
    const direct = order.kind === "text" ? sql`${sql.raw(`p.${order.column}`)} as r, ${keys[0]} as k0` : columns;
    // How many memberships the collections hold (`z<g>`, counted from the index) picks how their products are read: up to FEW_MEMBERS one
    // by one by key, more in one pass over the shop's products. A pass cost about as much as 2,000 to 2,500 lookups; the planner, which
    // chose the pass for 20 collections of 5 products, cannot know the count before the statement runs.
    const { m, list, ns } = collectionMembersCte(g, members, { products, direct, columns, visibleInLarge: order.kind !== "text" });
    const rows = order.kind === "price"
      ? sql.raw(`select m.n, m.id, m.legacy_id, m.r, pr.price as k0, m.k1 from ${m} m join prices pr on pr.id = m.id`)
      : sql.raw(`select * from ${m}`);
    // A text page ends on a whole group: every row whose key is not past the count-th row's key (all rows when there are fewer).
    const inPage = count === 0 ? sql`false` : order.kind === "text" ? sql.raw(`x.k0 ${desc ? ">=" : "<="} x.bound`) : sql`x.rn <= ${count}`;
    const body = sql`(with x as (select x.*, row_number() over (partition by x.n order by ${by(desc)}) as rn from (${rows}) x),
        b as (select x.*, ${sql.raw(desc ? "min" : "max")}(x.k0) filter (where x.rn <= ${count}) over (partition by x.n) as bound from x)
      select c.n, 'n'::text as part, null::uuid as id, null::text as legacy_id, null::text as r, null::bigint as ord, coalesce(t.total, 0)::bigint as total,
        null::bigint as a_lt, null::bigint as b_lt
      from unnest(${ns}) as c(n) left join (select n, count(*) as total from ${sql.raw(m)} group by n) t on t.n = c.n
      union all
      select x.n, 'p'::text, x.id, x.legacy_id::text, x.r, dense_rank() over (partition by x.n order by ${by(reverse)}), null::bigint, null::bigint, null::bigint
      from b x where ${inPage})`;
    return { body, ctes: [list], priced: order.kind === "price" ? [m] : undefined };
  }

  /** One window's part of the statement: its rows, and for a list sorted by price the list's products, which the statement prices (`s<n>`). */
  function windowQuery(n: number, q: ProductListQuery, req: ProductWindowRequest, currency: string, activePresentment: Presentment | null): Part {
    const tokens = searchTokens(q.search);
    const conditions = searchConditions(q);
    const groups = [...filterGroups(orgId, q.filters, currency, activePresentment).values()].map((frags) => sql`and (${sql.join(frags, sql` or `)})`);
    const order = listOrder(q);
    const reverse = !!q.reverse;
    const after = cursorId(req.after), beforeId = cursorId(req.before);
    const count = Math.max(0, Math.floor(req.count));
    // A list holds fewer than 2^53 products, so a larger skip (a UCP cursor can name any offset) reads the same empty page and fits a bigint.
    const skip = Math.min(req.skip ?? 0, Number.MAX_SAFE_INTEGER);
    const lazy = req.total === false;
    if ((lazy || req.skip) && (order.kind !== "numeric" || after != null || beforeId != null || req.take !== "start")) {
      throw new Error("listWindow: an uncounted or skipping window reads from the start of a numeric order, with no cursors");
    }
    const keys = orderKeys(order);
    const names = keys.map((_, i) => `k${i}`);
    const row = (alias: string) => sql.raw(`(${names.map((k) => `${alias}.${k}`).join(", ")})`);
    const of = (from: string) => sql.raw(`(select ${names.join(", ")} from ${from})`);
    const by = (alias: string, desc: boolean) => sql.raw(names.map((k) => `${alias ? `${alias}.` : ""}${k} ${desc ? "desc" : "asc"}`).join(", "));
    // `filtered` keeps the columns the filters read, for a query that applies them to the scan's rows (predictive search).
    const scan = (where: SQL, filtered = false) => sql`select p.id, p.legacy_id, ${order.kind === "text" ? sql.raw(`p.${order.column}`) : sql`null::text`} as r,
          ${sql.join(keys.map((k, i) => sql`${k} as ${sql.raw(names[i])}`), sql`, `)}${filtered ? sql`, p.org_id, p.product_type, p.vendor, p.tags, p.category_id` : sql``}
        from base.cm__products p
        ${q.collection ? sql`join base.cm__collection_products cp on cp.org_id = p.org_id and cp.product_id = p.id and cp.collection_id = ${q.collection.id}` : sql``}
        where p.org_id = ${orgId} and ${visible(p)} ${sql.join(conditions.map((c) => sql`and ${c}`), sql` `)} ${where}`;
    const out = (part: string, ord: SQL, from: SQL) => sql`select ${n}::int as n, ${part}::text as part, x.id, x.legacy_id::text as legacy_id, x.r, ${ord} as ord,
      null::bigint as total, null::bigint as a_lt, null::bigint as b_lt from ${from}`;

    if (lazy) {
      // Predictive search: no count, so the filters (stock above all) are checked in list order, only until `count` products pass. In a
      // plain WHERE the planner turned the stock check into one pass over every variant of the shop; a LATERAL fenced by OFFSET 0 keeps it per product.
      const listed = sql`select p.* from (${scan(sql``, true)} order by ${by("", reverse)} offset 0) p
        cross join lateral (select 1 where true ${sql.join(groups, sql` `)} offset 0) passes
        order by ${by("p", reverse)} limit ${count} offset ${skip}`;
      return { body: sql`(${out("p", sql`row_number() over (order by ${by("x", reverse)})`, sql`(${listed}) x`)})` };
    }

    // From the end, the page is read in the opposite direction; the rows still come back in list order (`ord`).
    const desc = req.take === "end" ? !reverse : reverse;
    const page = count === 0 ? sql`select * from w where false`
      : order.kind !== "text"
        ? sql`select * from w order by ${by("w", desc)} limit ${count} offset ${skip}`
        // A text page ends on a whole group: every row whose key is not past the key of the count-th row. With fewer rows than that, the
        // bound is a key past every key (keys start with a byte up to 0x80), so the range can come from an index.
        : sql`select * from w where w.k0 ${sql.raw(desc ? ">=" : "<=")} coalesce((select k0 from w order by ${by("w", desc)} limit 1 offset ${count - 1}),
            ${sql.raw(desc ? "'\\x'" : "'\\xff'")}::bytea)`;
    const window = [
      ...(after != null ? [sql`${compare(row("f"), ">", of("ca"), reverse)}`] : []),
      ...(beforeId != null ? [sql`${compare(row("f"), "<", of("cb"), reverse)}`] : []),
    ];
    // Filters and search words are worth checking once: the rows that pass are kept for the count and the page. So is a collection in a
    // numeric order: its page sorts every product of the collection anyway, and the count would read them all again.
    const heavy = groups.length > 0 || tokens.length > 0 || (!!q.collection && order.kind !== "text");
    const priced = order.kind === "price" ? scan(sql.join(groups, sql` `)) : undefined;
    const list = priced
      ? sql`f as materialized (select s.id, s.legacy_id, s.r, pr.price as k0, s.k1
          from ${sql.raw(`s${n}`)} s join prices pr on pr.id = s.id)`
      : sql`f as ${sql.raw(heavy ? "materialized" : "not materialized")} (${scan(sql.join(groups, sql` `))})`;
    const body = sql`(with ${list},
      ca as (select * from f where f.legacy_id = ${after}),
      cb as (select * from f where f.legacy_id = ${beforeId}),
      w as not materialized (select * from f where true ${sql.join(window.map((c) => sql`and coalesce(${c}, true)`), sql` `)})
      select ${n}::int as n, 'n'::text as part, null::uuid as id, null::text as legacy_id, null::text as r, null::bigint as ord, (select count(*) from f) as total,
        ${after != null ? sql`(select count(*) from f where ${compare(row("f"), "<", of("ca"), reverse)})` : sql`null::bigint`} as a_lt,
        ${beforeId != null ? sql`(select count(*) from f where ${compare(row("f"), "<", of("cb"), reverse)})` : sql`null::bigint`} as b_lt
      ${after != null ? sql`union all ${out("a", sql`null::bigint`, sql`f x where ${row("x")} = ${of("ca")}`)}` : sql``}
      ${beforeId != null ? sql`union all ${out("b", sql`null::bigint`, sql`f x where ${row("x")} = ${of("cb")}`)}` : sql``}
      union all ${out("p", sql`dense_rank() over (order by ${by("x", reverse)})`, sql`(${page}) x`)})`;
    return { body, ctes: priced ? [sql`${sql.raw(`s${n}`)} as materialized (${priced})`] : [], priced: priced ? [`s${n}`] : undefined };
  }

  // Read activation and source together. A deleted definition can leave old, unstructured
  // values behind. Only the linked standard definitions control recommendations.
  async function recommendations(source: { productId?: string; productHandle?: string }, intent: "related" | "complementary") {
    const legacy = source.productId != null ? recommendationId(source.productId) : null;
    if (legacy === null && (source.productId != null || !source.productHandle)) return null;
    const selector = legacy !== null ? sql`p.legacy_id = ${legacy}` : sql`p.handle = ${source.productHandle}`;
    const related = intent === "related";
    const list = related ? relatedProducts : complementaryProducts;
    const keys = related ? [list.key, relatedDisplay.key] : [list.key];
    const settings = await db.execute<{ id: string; template: string | null; value: string | null }>(sql`
      select p.id, d.standard_template_id as template, m.value
      from base.cm__products p
      left join base.cm__metafield_definitions d on d.org_id = p.org_id and d.owner_type = 'PRODUCT'
        and d.namespace = ${list.namespace} and d.key = any(${sql.param(keys)}::text[]) and d.standard_template_id is not null
      left join base.cm__metafields m on m.org_id = p.org_id and m.owner_type = d.owner_type and m.owner_id = p.id
        and m.namespace = d.namespace and m.key = d.key and m.type = d.type
      where p.org_id = ${orgId} and ${selector} and ${visible(p, true)}`);
    if (!settings.rows.length) return null;
    const productId = settings.rows[0].id;
    const manual = settings.rows.find(row => row.template === list.id)?.value;
    const display = settings.rows.find(row => row.template === relatedDisplay.id)?.value;
    const stock = related ? variantAvailable(orgId) : sql`(not v.inventory_tracked or ${variantSellable(orgId)} > 0)`;
    const eligible = sql`p.org_id = ${orgId} and p.id <> ${productId} and ${visible(p)}
      and not p.is_gift_card and ${listedVariantExists(orgId, sql`v.price_minor > 0 and ${stock}`)}`;

    // An explicit list (including an empty one) replaces the older curated rows.
    const candidates = manual != null
      ? sql`unnest(${sql.param(recommendationIds(manual))}::bigint[]) with ordinality rec(legacy_id, position)
          join base.cm__products p on p.legacy_id = rec.legacy_id`
      : sql`base.cm__product_recommendations rec join base.cm__products p
          on p.org_id = rec.org_id and p.id = rec.recommended_product_id
          and rec.org_id = ${orgId} and rec.product_id = ${productId} and rec.intent = ${intent}`;
    const curated = await db.execute<{ id: string }>(sql`
      select p.id from ${candidates} where ${eligible} order by rec.position, p.legacy_id limit ${recommendationLimit}`);
    const ids = curated.rows.map(row => row.id);
    const onlyManual = display === "only manual" || (display == null && manual == null && ids.length > 0);
    if (related && !onlyManual && ids.length < recommendationLimit) {
      const automatic = await db.execute<{ id: string }>(sql`
        select p.id from base.cm__collection_products cp
          join base.cm__collection_products cp2 on cp2.org_id = cp.org_id and cp2.collection_id = cp.collection_id
          join base.cm__products p on p.org_id = cp2.org_id and p.id = cp2.product_id
        where cp.org_id = ${orgId} and cp.product_id = ${productId} and ${eligible}
          and p.id <> all(${sql.param(ids)}::uuid[])
          and not exists (select 1 from base.cm__products child
            where child.org_id = ${orgId} and child.combined_listing_parent_id = p.id)
        group by p.id, p.legacy_id order by count(*) desc, p.legacy_id desc limit ${recommendationLimit - ids.length}`);
      ids.push(...automatic.rows.map(row => row.id));
    }
    return (await products({ ids }, true)).filter((row): row is Product => row !== null);
  }

  async function productCollectionsByProductIds(productIds: string[]): Promise<Map<string, Collection[]>> {
    const out = new Map<string, Collection[]>();
    if (!productIds.length) return out;
    for (const id of productIds) out.set(id, []);
    const c = cm.collections, cp = cm.collectionProducts;
    const rows = await db.select({ productId: cp.productId, collection: getTableColumns(c) }).from(cp)
      .innerJoin(c, and(eq(c.orgId, cp.orgId), eq(c.id, cp.collectionId)))
      .where(and(eq(cp.orgId, orgId), inArray(cp.productId, productIds), visibleCollection))
      .orderBy(asc(c.legacyId));
    for (const row of rows) out.get(row.productId)!.push(toCollection(row.collection));
    return out;
  }

  async function productCollections(productId: string): Promise<Collection[]> {
    return (await productCollectionsByProductIds([productId])).get(productId) ?? [];
  }

  const toCollection = (r: typeof cm.collections.$inferSelect): Collection => ({
    id: r.id, legacyId: String(r.legacyId), handle: r.handle, title: r.title, description: r.description, descriptionHtml: r.descriptionHtml,
    image: r.imageUrl ? { url: r.imageUrl, alt: r.imageAlt, width: r.imageWidth, height: r.imageHeight } : null,
    seoTitle: r.seoTitle, seoDescription: r.seoDescription, sortOrder: r.sortOrder, createdAt: r.createdAt, updatedAt: r.updatedAt,
  });

  function collectionQuery(query: string | null | undefined, relevance = false) {
    const c = cm.collections;
    const filters: SQL[] = [];
    const scores: SQL[] = [];
    let negateNext = false;
    let terms = 0;
    const tokens = /-(?=\S)|NOT(?=\s)|(?:(\w+):)?(?:"((?:\\.|[^"\\])*)"|'((?:\\.|[^'\\])*)'|((?:\\.|[^\s\\])+))/g;
    for (const m of (query ?? "").matchAll(tokens)) {
      if (m[0] === "AND") continue;
      if (m[0] === "-" || m[0] === "NOT") { negateNext = !negateNext; continue; }
      if (++terms > MAX_SEARCH_WORDS) break;
      const [, rawField, quoted, single, bare] = m;
      const field = rawField?.toLowerCase();
      const value = (quoted ?? single ?? bare ?? "").replace(/\\(.)/g, "$1");
      const negated = negateNext;
      negateNext = false;
      if (!value) continue;
      const pattern = containsLike(value);
      const literal = value.replace(/\*/g, "");
      if (relevance && !negated && (!field || field === "title" || field === "handle") && literal) {
        scores.push(sql`case when lower(${c.title}) = lower(${literal}) then 4
          when ${c.title} ilike ${pattern} then 3
          when lower(${c.handle}) = lower(${literal}) then 2
          when ${c.handle} ilike ${pattern} then 1 else 0 end`);
      }
      const match = field === "title"
        ? ilike(c.title, pattern)
        : field === "handle"
          ? ilike(c.handle, pattern)
          : or(ilike(c.title, pattern), ilike(c.handle, pattern))!;
      filters.push(negated ? not(match) : match);
    }
    const where = filters.length ? and(...filters) : undefined;
    const orderBy = scores.length ? [desc(sql.join(scores, sql` + `)), asc(c.legacyId)] : [asc(c.legacyId)];
    return { where, orderBy };
  }

  async function collections(by: { handle?: string; legacyId?: string; legacyIds?: string[]; query?: string | null; relevance?: boolean } = {}): Promise<Collection[]> {
    const c = cm.collections;
    let idCond: SQL | undefined;
    if (by.legacyIds !== undefined) {
      const ids = validLegacyIds(by.legacyIds);
      if (!ids.length) return [];
      idCond = inArray(c.legacyId, ids);
    } else if (by.legacyId != null) {
      if (legacyIdFromString(by.legacyId) === null) return [];
      idCond = legacyIs(c.legacyId, by.legacyId);
    }
    const search = by.query ? collectionQuery(by.query, by.relevance) : { where: undefined, orderBy: [asc(c.legacyId)] };
    const rows = await db.select().from(c)
      .where(and(eq(c.orgId, orgId), visibleCollection, search.where, by.handle != null ? eq(c.handle, by.handle) : undefined, idCond))
      .orderBy(...search.orderBy);
    return rows.map(toCollection);
  }

  // ---- content ----

  const toPage = (r: typeof cm.pages.$inferSelect): Page => ({
    id: r.id, legacyId: String(r.legacyId), handle: r.handle, title: r.title, bodyHtml: r.bodyHtml, bodySummary: r.bodySummary,
    seoTitle: r.seoTitle, seoDescription: r.seoDescription, createdAt: r.createdAt, updatedAt: r.updatedAt,
  });
  async function pages(by: { query?: string | null; relevance?: boolean; handle?: string; legacyId?: string; legacyIds?: string[] } = {}): Promise<Page[]> {
    const t = cm.pages;
    let idCond: SQL | undefined;
    if (by.legacyIds !== undefined) {
      const ids = validLegacyIds(by.legacyIds);
      if (!ids.length) return [];
      idCond = inArray(t.legacyId, ids);
    } else if (by.legacyId != null) {
      if (legacyIdFromString(by.legacyId) === null) return [];
      idCond = legacyIs(t.legacyId, by.legacyId);
    }
    const search = editorialQuery("page", by.query, by.relevance);
    const rows = await db.select().from(t)
      .where(and(eq(t.orgId, orgId), publicPage, search.where, by.handle != null ? eq(t.handle, by.handle) : undefined, idCond))
      .orderBy(...search.orderBy);
    return rows.map(toPage);
  }

  const toBlog = (r: typeof cm.blogs.$inferSelect): Blog => ({
    id: r.id, legacyId: String(r.legacyId), handle: r.handle, title: r.title, seoTitle: r.seoTitle, seoDescription: r.seoDescription, createdAt: r.createdAt, updatedAt: r.updatedAt,
  });
  async function blogs(by: { query?: string | null; relevance?: boolean; handle?: string; legacyId?: string; legacyIds?: string[] } = {}): Promise<Blog[]> {
    const t = cm.blogs;
    let idCond: SQL | undefined;
    if (by.legacyIds !== undefined) {
      const ids = validLegacyIds(by.legacyIds);
      if (!ids.length) return [];
      idCond = inArray(t.legacyId, ids);
    } else if (by.legacyId != null) {
      if (legacyIdFromString(by.legacyId) === null) return [];
      idCond = legacyIs(t.legacyId, by.legacyId);
    }
    const search = editorialQuery("blog", by.query, by.relevance);
    const rows = await db.select().from(t)
      .where(and(eq(t.orgId, orgId), publicBlog, search.where, by.handle != null ? eq(t.handle, by.handle) : undefined, idCond))
      .orderBy(...search.orderBy);
    return rows.map(toBlog);
  }

  type ArticleRow = { article: typeof cm.articles.$inferSelect; blog: typeof cm.blogs.$inferSelect };
  const toArticle = ({ article: r, blog }: ArticleRow): Article => ({
    id: r.id, legacyId: String(r.legacyId), blog: toBlog(blog), handle: r.handle, title: r.title, authorName: r.authorName,
    contentHtml: r.contentHtml, excerpt: r.excerpt, tags: r.tags, seoTitle: r.seoTitle, seoDescription: r.seoDescription,
    image: r.imageUrl ? { id: r.imageLegacyId ? gid("Image", r.imageLegacyId) : null, url: r.imageUrl, altText: r.imageAlt, width: r.imageWidth, height: r.imageHeight } : null,
    publishedAt: r.publishedAt!, createdAt: r.createdAt, updatedAt: r.updatedAt,
  });
  const publishedArticles = (extra: (SQL | undefined)[], orderBy = [asc(cm.articles.legacyId)]) => {
    const a = cm.articles, b = cm.blogs;
    return db.select({ article: a, blog: b }).from(a)
      .innerJoin(b, articleBlogJoin)
      .where(and(eq(a.orgId, orgId), publicArticle, ...extra))
      .orderBy(...orderBy);
  };
  async function articles(by: { query?: string | null; relevance?: boolean; blogId?: string; legacyId?: string; legacyIds?: string[]; blogHandle?: string; handle?: string } = {}): Promise<Article[]> {
    const a = cm.articles;
    let idCond: SQL | undefined;
    if (by.legacyIds !== undefined) {
      const ids = validLegacyIds(by.legacyIds);
      if (!ids.length) return [];
      idCond = inArray(a.legacyId, ids);
    } else if (by.legacyId != null) {
      if (legacyIdFromString(by.legacyId) === null) return [];
      idCond = legacyIs(a.legacyId, by.legacyId);
    }
    const search = editorialQuery("article", by.query, by.relevance);
    const rows = await publishedArticles([
      search.where,
      by.blogId != null ? eq(a.blogId, by.blogId) : undefined,
      idCond,
      by.blogHandle != null ? eq(cm.blogs.handle, by.blogHandle) : undefined,
      by.handle != null ? eq(a.handle, by.handle) : undefined,
    ], search.orderBy);
    return rows.map(toArticle);
  }

  async function articlesByBlogIds(blogIds: string[], opts: { query?: string | null; relevance?: boolean } = {}): Promise<Map<string, Article[]>> {
    const out = new Map<string, Article[]>();
    if (!blogIds.length) return out;
    for (const id of blogIds) out.set(id, []);
    const a = cm.articles;
    const search = editorialQuery("article", opts.query, opts.relevance);
    const rows = await publishedArticles([search.where, inArray(a.blogId, blogIds)], search.orderBy);
    for (const row of rows) out.get(row.article.blogId)?.push(toArticle(row));
    return out;
  }

  async function redirectsByLegacyIds(legacyIds: string[]): Promise<{ id: string; legacyId: string; path: string; target: string; createdAt: Date }[]> {
    const ids = validLegacyIds(legacyIds);
    if (!ids.length) return [];
    const t = cm.urlRedirects;
    const rows = await db.select().from(t).where(and(eq(t.orgId, orgId), inArray(t.legacyId, ids))).orderBy(asc(t.legacyId));
    return rows.map((r) => ({ id: r.id, legacyId: String(r.legacyId), path: r.path, target: r.target, createdAt: r.createdAt }));
  }

  async function policies(): Promise<Policy[]> {
    const t = cm.shopPolicies;
    const rows = await db.select().from(t).where(eq(t.orgId, orgId)).orderBy(asc(t.legacyId));
    return rows.map((r) => ({ kind: r.kind, legacyId: String(r.legacyId), title: r.title, handle: r.handle, bodyHtml: r.bodyHtml }));
  }

  // Page/article/blog/collection/product text search used by `search(types: ...)` beyond products.
  async function searchContent(text: string | null | undefined, types: { page: boolean; article: boolean }) {
    const needle = (text ?? "").trim();
    const like = needle === "" || needle === "*" ? "%" : `%${needle.replace(/[\\%_]/g, "\\$&")}%`;
    const pageList = types.page
      ? await db.select().from(cm.pages)
        .where(and(eq(cm.pages.orgId, orgId), publicPage, or(ilike(cm.pages.title, like), ilike(cm.pages.bodyHtml, like))))
        .orderBy(asc(cm.pages.legacyId))
      : [];
    const articleList = types.article
      ? await publishedArticles([or(ilike(cm.articles.title, like), ilike(cm.articles.contentHtml, like))])
      : [];
    return { pages: pageList.map(toPage), articles: articleList.map(toArticle) };
  }

  async function sitemapIndex() {
    const { products, collections, pages, blogs, articles, shops, shopSettingsRows } = cm;
    const [row] = await db.select({
      origin: sql<unknown>`${shopSettingsRows.settings}->'urls.storefrontOrigin'`,
      PRODUCT: db.$count(products, and(eq(products.orgId, orgId), visible(products))),
      COLLECTION: db.$count(collections, and(eq(collections.orgId, orgId), visibleCollection)),
      PAGE: db.$count(pages, and(eq(pages.orgId, orgId), publicPage)),
      BLOG: db.$count(blogs, and(eq(blogs.orgId, orgId), publicBlog)),
      ARTICLE: db.$count(sql`${articles} join ${blogs} on ${articleBlogJoin}`, and(eq(articles.orgId, orgId), publicArticle)),
    }).from(shops)
      .leftJoin(shopSettingsRows, eq(shopSettingsRows.orgId, shops.orgId))
      .where(and(eq(shops.orgId, orgId), isNull(shops.disabledAt)));
    return row;
  }

  async function sitemapItems(type: SitemapType, page?: { limit?: number; offset?: number }): Promise<SitemapItem[]> {
    const limit = page?.limit != null ? Math.floor(page.limit) : undefined;
    const offset = page?.offset != null ? Math.max(0, Math.floor(page.offset)) : undefined;
    if (limit !== undefined && limit <= 0) return [];
    const paginate = <Q extends { limit: (n: number) => Q; offset: (n: number) => Q }>(q: Q) => {
      let query = q;
      if (limit !== undefined) query = query.limit(limit);
      if (offset !== undefined && offset > 0) query = query.offset(offset);
      return query;
    };
    switch (type) {
      case "PRODUCT":
        return paginate(db.select({ handle: p.handle, updatedAt: p.updatedAt }).from(p)
          .where(and(eq(p.orgId, orgId), visible(p))).orderBy(sql`lower(${p.title})`, asc(p.legacyId)).$dynamic()); // Shopify lists the product sitemap by title
      case "COLLECTION":
        return paginate(db.select({ handle: cm.collections.handle, updatedAt: cm.collections.updatedAt }).from(cm.collections)
          .where(and(eq(cm.collections.orgId, orgId), visibleCollection)).orderBy(asc(cm.collections.legacyId)).$dynamic());
      case "PAGE":
        return paginate(db.select({ handle: cm.pages.handle, updatedAt: cm.pages.updatedAt }).from(cm.pages)
          .where(and(eq(cm.pages.orgId, orgId), publicPage)).orderBy(asc(cm.pages.legacyId)).$dynamic());
      case "BLOG":
        return paginate(db.select({ handle: cm.blogs.handle, updatedAt: cm.blogs.updatedAt }).from(cm.blogs)
          .where(and(eq(cm.blogs.orgId, orgId), publicBlog)).orderBy(asc(cm.blogs.legacyId)).$dynamic());
      case "ARTICLE":
        return paginate(db.select({ handle: sql<string>`${cm.blogs.handle} || '/' || ${cm.articles.handle}`, updatedAt: cm.articles.updatedAt })
          .from(cm.articles).innerJoin(cm.blogs, articleBlogJoin)
          .where(and(eq(cm.articles.orgId, orgId), publicArticle)).orderBy(asc(cm.articles.legacyId)).$dynamic());
      default: return [];
    }
  }

  /** Shop payment provider metadata for Storefront `paymentSettings` (never reads secret ciphertext). */
  async function paymentProviders() {
    const { rows } = await db.execute<{
      defaultProvider: string | null;
      walletProvider: string | null;
      captureMethod: string;
      settings: Record<string, unknown> | null;
      accounts: { provider: string; authMode: string }[] | null;
      secretNames: string[] | null;
    }>(sql`
      select s.default_payment_provider as "defaultProvider",
        s.wallet_payment_provider as "walletProvider",
        s.capture_method as "captureMethod",
        ss.settings as settings,
        (select coalesce(json_agg(json_build_object('provider', pa.payment_provider, 'authMode', pa.auth_mode)), '[]'::json)
         from base.cm__payment_accounts pa
         where pa.org_id = s.org_id and pa.retired_at is null and pa.accepting
           and (pa.auth_mode not in ('connect_standard', 'oauth_partner') or pa.charges_enabled is true)) as accounts,
        (select coalesce(array_agg(sk.name), '{}'::text[])
         from base.cm__shop_secrets sk
         where sk.org_id = s.org_id) as "secretNames"
      from base.cm__shops s
      left join base.cm__shop_settings ss on ss.org_id = s.org_id
      where s.org_id = ${orgId}
      limit 1`);
    const row = rows[0];
    return {
      defaultProvider: row?.defaultProvider ?? null,
      walletProvider: row?.walletProvider ?? null,
      captureMethod: row?.captureMethod ?? "automatic",
      settings: (row?.settings && typeof row.settings === "object" ? row.settings : {}) as Record<string, unknown>,
      accounts: Array.isArray(row?.accounts) ? row.accounts : [],
      secretNames: Array.isArray(row?.secretNames) ? row.secretNames : [],
    };
  }

  async function distinctProductValues(column: "product_type" | "tags"): Promise<string[]> {
    const { rows } = column === "tags"
      ? await db.execute<{ v: string }>(sql`select distinct t as v from base.cm__products p, unnest(p.tags) t where p.org_id = ${orgId} and ${visible(p)} order by 1`)
      : await db.execute<{ v: string }>(sql`select distinct p.product_type as v from base.cm__products p where p.org_id = ${orgId} and ${visible(p)} and p.product_type <> '' order by 1`);
    return rows.map((r) => r.v);
  }

  async function mediaByLegacyIds(requests: { legacyId: string; kind: Media["kind"] }[]): Promise<Media[]> {
    const valid = requests.flatMap((r) => {
      const id = legacyIdFromString(r.legacyId);
      return id === null ? [] : [{ id, kind: r.kind }];
    });
    if (!valid.length) return [];
    const uniqueIds = [...new Set(valid.map((v) => v.id))];
    const uniqueKinds = [...new Set(valid.map((v) => v.kind))];
    const m = cm.media;
    const lp = alias(cm.products, "lp");
    const vp = alias(cm.products, "vp");
    const sp = alias(cm.products, "sp");
    const rows = await db.select(getTableColumns(m)).from(m)
      .where(and(
        eq(m.orgId, orgId),
        inArray(m.legacyId, uniqueIds),
        inArray(m.kind, uniqueKinds),
        or(
          sql`exists (select 1 from base.cm__products lp where lp.org_id = ${m.orgId} and lp.id = ${m.productId} and ${visible(lp, true)})`,
          and(
            isNull(m.productId),
            or(
              sql`exists (select 1 from base.cm__variants v join base.cm__products vp on vp.org_id = v.org_id and vp.id = v.product_id where v.org_id = ${m.orgId} and v.media_id = ${m.id} and ${visible(vp, true)})`,
              sql`exists (select 1 from base.cm__product_option_values ov join base.cm__product_options o on o.org_id = ov.org_id and o.id = ov.option_id join base.cm__products sp on sp.org_id = o.org_id and sp.id = o.product_id where ov.org_id = ${m.orgId} and ov.swatch_media_id = ${m.id} and ${visible(sp, true)})`,
            ),
          ),
        ),
      ));
    return rows.map((row) => ({
      id: row.id, legacyId: String(row.legacyId), imageLegacyId: row.imageLegacyId == null ? null : String(row.imageLegacyId),
      position: row.position, kind: row.kind, url: row.url, alt: row.alt, width: row.width, height: row.height,
      mimeType: row.mimeType, previewUrl: row.previewUrl, previewWidth: row.previewWidth, previewHeight: row.previewHeight,
      sources: row.sources,
    }));
  }

  async function mediaByLegacyId(legacyId: string, kind: Media["kind"]): Promise<Media | null> {
    return (await mediaByLegacyIds([{ legacyId, kind }]))[0] ?? null;
  }

  return { shop, market, presentment, products, listingFamily, productsByVariantIds, productsByVariantLegacyIds, productByVariantLegacyId, mediaByLegacyId, mediaByLegacyIds, listWindow, listWindows, settleWindows, recommendations, productCollections, productCollectionsByProductIds, collections, pages, blogs, articles, articlesByBlogIds, redirectsByLegacyIds, policies, searchContent, sitemapIndex, sitemapItems, paymentProviders, distinctProductValues };
}
