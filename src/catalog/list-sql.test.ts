// The product lists as Postgres sorts and pages them (port.listWindow) answer exactly what the code before it answered: the old query, sort
// and slice are copied below as they were on origin/m1/v1 (b7c7249e), and both run on the same rows. Several random shops, seeded with the
// rows the order finds hardest (scripts/catalog-bench/seed.ts, hard: case and Unicode in titles, vendors and types, equal prices and times,
// times with microseconds, products with no variants, drafts, future publish dates, combined listings, equal collection positions), and many
// random pages of every caller: products, collection products, search (products, then articles, then pages), predictive search and UCP
// search_catalog. Each page is compared whole: the node ids, every cursor (byte for byte), pageInfo and totalCount. One shop's texts are long
// and share their first 512 characters, where the SQL key stops (db/0748), so the port orders them in JavaScript.
// TEST_DB_UTF8=1 runs it all on a UTF8 database (scripts/lib/test-templates.ts); without it the database is the server's template1 encoding.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { testDatabase } from "../checkout/test-support.ts";
import { createApp } from "../server.ts";
import { atSupportedVersion } from "../http/api-version.ts";
import { decodeCursor, encodeCursor, gid } from "../format.ts";
import { searchCatalog } from "../ucp/catalog.ts";
import { seedCatalog } from "../../scripts/catalog-bench/seed.ts";
import { LISTED_VARIANT, createCatalogPort, filterGroups, p, searchTokens, visible, wordMatch } from "./port.ts";
import type { ProductFilter, ProductListQuery, ProductRef, ProductWindowRequest } from "./port.ts";
import { pageRange, slice } from "./resolvers.ts";
import type { Entry, PageArgs } from "./resolvers.ts";

// ---- the code before: origin/m1/v1 src/catalog/port.ts listProducts and sortRows, src/catalog/resolvers.ts slice and parseProductQuery ----

const cmp = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);
type ListRow = { id: string; legacyId: string; handle: string; title: string; vendor: string; productType: string; createdAt: Date; updatedAt: Date; minPrice: number; position: number | null };
type ListQueryRow = { id: string; legacy_id: string; handle: string; title: string; vendor: string; product_type: string; created_at: string; updated_at: string; min_price: string | null; position?: number | null };
const toListRow = (r: ListQueryRow): ListRow => ({
  id: r.id, legacyId: r.legacy_id, handle: r.handle, title: r.title, vendor: r.vendor, productType: r.product_type,
  createdAt: new Date(r.created_at), updatedAt: new Date(r.updated_at), minPrice: Number(r.min_price ?? 0),
  position: r.position == null ? null : Number(r.position),
});
function sortRows(rows: ListQueryRow[], q: ProductListQuery): ProductRef[] {
  let key = q.sortKey ?? "RELEVANCE";
  if (key === "COLLECTION_DEFAULT" || key === "MANUAL" || (key === "RELEVANCE" && !q.search && q.collection)) {
    const order = key === "MANUAL" ? "manual" : (q.collection?.sortOrder ?? "manual");
    key = ({ manual: "POSITION", best_selling: "CREATED_DESC", title: "TITLE", price: "PRICE", created: "CREATED_DESC" } as Record<string, string>)[order] ?? "POSITION";
  }
  if (key === "BEST_SELLING") key = "CREATED_DESC";
  if (key === "RELEVANCE") key = q.search ? "ID" : "POSITION";
  const byId = (a: ListRow, b: ListRow) => cmp(Number(a.legacyId), Number(b.legacyId));
  const by: Record<string, (a: ListRow, b: ListRow) => number> = {
    POSITION: (a, b) => cmp(a.position ?? Number.MAX_SAFE_INTEGER, b.position ?? Number.MAX_SAFE_INTEGER) || cmp(a.createdAt.getTime(), b.createdAt.getTime()),
    TITLE: (a, b) => cmp(a.title.toLowerCase(), b.title.toLowerCase()),
    PRICE: (a, b) => cmp(a.minPrice, b.minPrice),
    CREATED: (a, b) => cmp(a.createdAt.getTime(), b.createdAt.getTime()),
    CREATED_AT: (a, b) => cmp(a.createdAt.getTime(), b.createdAt.getTime()),
    CREATED_DESC: (a, b) => cmp(b.createdAt.getTime(), a.createdAt.getTime()),
    UPDATED_AT: (a, b) => cmp(a.updatedAt.getTime(), b.updatedAt.getTime()),
    VENDOR: (a, b) => cmp(a.vendor.toLowerCase(), b.vendor.toLowerCase()),
    PRODUCT_TYPE: (a, b) => cmp(a.productType.toLowerCase(), b.productType.toLowerCase()),
    ID: byId,
  };
  const primary = by[key] ?? by.ID;
  const list = rows.map(toListRow).sort((a, b) => primary(a, b) || byId(a, b));
  if (q.reverse) list.reverse();
  return list.map((r) => ({ id: r.id, legacyId: r.legacyId }));
}
async function oldListProducts(db: Parameters<typeof createCatalogPort>[0], orgId: string, q: ProductListQuery): Promise<ProductRef[]> {
  const tokens = searchTokens(q.search);
  const where: SQL[] = [];
  for (const frags of filterGroups(orgId, q.filters, "USD").values()) where.push(sql`(${sql.join(frags, sql` or `)})`);
  const extra = sql.join([sql`true`, ...where], sql` and `);
  const { rows } = await db.execute<ListQueryRow>(sql`
    select p.id, p.legacy_id, p.handle, p.title, p.vendor, p.product_type, p.created_at, p.updated_at,
      (select min(v.price_minor) from base.cm__variants v where v.org_id = p.org_id and ${LISTED_VARIANT}) as min_price
      ${q.collection ? sql`, cp.position as position` : sql``}
    from base.cm__products p
    ${q.collection ? sql`join base.cm__collection_products cp on cp.org_id = p.org_id and cp.product_id = p.id and cp.collection_id = ${q.collection.id}` : sql``}
    where p.org_id = ${orgId} and ${visible(p)}
      ${sql.join(tokens.map((t) => sql`and (${wordMatch(t)})`), sql` `)}
      and ${extra}`);
  return sortRows(rows, q);
}
function oldSlice<T>(all: Entry<T>[], args: PageArgs) {
  const list = args.reverse ? [...all].reverse() : all;
  const find = (cursor: string) => {
    const c = decodeCursor(cursor);
    return c ? list.findIndex((x) => x.kind === c.c && Number(x.legacyId) === c.i) : -1;
  };
  let start = 0;
  let end = list.length;
  if (args.after) { const i = find(args.after); if (i >= 0) start = i + 1; }
  if (args.before) { const i = find(args.before); if (i >= 0) end = i; }
  let items = list.slice(start, end);
  let hasNextPage = end < list.length;
  let hasPreviousPage = start > 0;
  const first = args.first ?? (args.last == null ? 250 : null);
  if (first != null && items.length > first) { items = items.slice(0, Math.max(0, first)); hasNextPage = true; }
  if (args.last != null && items.length > args.last) { items = items.slice(items.length - Math.max(0, args.last)); hasPreviousPage = true; }
  const cursors = items.map((x) => encodeCursor(x.kind, list.indexOf(x) + 1, x.legacyId));
  return { items, cursors, pageInfo: { hasNextPage, hasPreviousPage, startCursor: cursors[0] ?? null, endCursor: cursors[cursors.length - 1] ?? null } };
}
function parseProductQuery(query: string | null | undefined): Pick<ProductListQuery, "search" | "filters"> {
  const filters: ProductFilter[] = [];
  const words: string[] = [];
  for (const m of (query ?? "").matchAll(/(?:(\w+):)?("[^"]*"|\S+)/g)) {
    const value = m[2].replace(/^"|"$/g, "");
    if (m[1] === "vendor") filters.push({ productVendor: value });
    else if (m[1] === "product_type") filters.push({ productType: value });
    else if (m[1] === "tag") filters.push({ tag: value });
    else words.push(value);
  }
  return { search: words.join(" ") || null, filters };
}

// ---- the shops and the random cases ----

type Shop = { index: number; orgId: string; token: string; collections: { handle: string; id: string; sortOrder: string }[]; pages: { legacyId: string }[]; hidden: string[] };
const SHOPS = [
  { index: 41, products: 140, variants: 2, collections: 6, seed: 11, hard: true },
  { index: 42, products: 60, variants: 3, collections: 5, seed: 12, hard: true },
  { index: 43, products: 260, variants: 2, collections: 6, seed: 13, hard: true },
  { index: 44, products: 90, variants: 2, collections: 5, seed: 14, hard: false },
  { index: 45, products: 48, variants: 2, collections: 3, seed: 15, hard: false, long: true },
  // Every title, vendor and type starts with a letter above ASCII: each text list is one group in SQL, which JavaScript orders.
  { index: 46, products: 120, variants: 2, collections: 5, seed: 16, hard: false, nonAscii: true },
];

// Texts at, below and above the 512 characters the SQL key holds (db/0748), most sharing that prefix: they tie in SQL and JavaScript orders them.
const BOUND = 512;
const PREFIX = (() => {
  let state = 5;
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 -_\\'";
  return Array.from({ length: BOUND }, () => chars[(state = (Math.imul(state, 1103515245) + 12345) >>> 0) % chars.length]).join("");
})();
const LONG_TEXTS = [
  PREFIX.slice(0, BOUND - 1), PREFIX.slice(0, BOUND - 1) + "a", PREFIX.slice(0, BOUND - 1) + "\\", PREFIX.slice(0, BOUND - 1) + "é",
  PREFIX, PREFIX.toUpperCase(), PREFIX.toLowerCase(), PREFIX + "a", PREFIX + "A", PREFIX + "b", PREFIX + "B", PREFIX + " ", PREFIX + "\x01",
  PREFIX + "é", PREFIX + "İ", PREFIX + "\u212a", PREFIX + "a" + "x".repeat(3000), PREFIX.toUpperCase() + "a", PREFIX + "Σ",
  PREFIX.slice(0, 500) + "é" + "z".repeat(100), "a".repeat(4000), "A".repeat(4000), "a".repeat(BOUND), "a".repeat(BOUND + 1), "A".repeat(BOUND + 1),
  "a".repeat(BOUND - 1) + "é", "Canvas", "canvas", "zebra",
];
const CASES = Number(process.env.LIST_SQL_CASES ?? 120);
const WORDS = ["", "canvas", "wool", "CANVAS wool", "shirt", "t-shirt", "sweat", "é", "Σ", "ı", "a", "z", "harbor summit", "nothing-matches"];
const PRODUCT_SORTS = [null, "ID", "TITLE", "PRICE", "CREATED_AT", "UPDATED_AT", "VENDOR", "PRODUCT_TYPE", "BEST_SELLING", "RELEVANCE"];
const COLLECTION_SORTS = [null, "COLLECTION_DEFAULT", "MANUAL", "BEST_SELLING", "TITLE", "PRICE", "CREATED", "ID", "RELEVANCE"];

const PAGE = "edges { cursor node { id } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor }";
const PRODUCTS = `query($first: Int, $last: Int, $after: String, $before: String, $sortKey: ProductSortKeys, $reverse: Boolean, $query: String) {
  products(first: $first, last: $last, after: $after, before: $before, sortKey: $sortKey, reverse: $reverse, query: $query) { ${PAGE} } }`;
const COLLECTION = `query($handle: String, $first: Int, $last: Int, $after: String, $before: String, $sortKey: ProductCollectionSortKeys, $reverse: Boolean, $filters: [ProductFilter!]) {
  collection(handle: $handle) { products(first: $first, last: $last, after: $after, before: $before, sortKey: $sortKey, reverse: $reverse, filters: $filters) { ${PAGE} } } }`;
const SEARCH = `query($query: String!, $first: Int, $last: Int, $after: String, $before: String, $sortKey: SearchSortKeys, $reverse: Boolean, $types: [SearchType!], $productFilters: [ProductFilter!]) {
  search(query: $query, first: $first, last: $last, after: $after, before: $before, sortKey: $sortKey, reverse: $reverse, types: $types, productFilters: $productFilters) {
    totalCount edges { cursor node { __typename ... on Product { id } ... on Article { id } ... on Page { id } } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor } } }`;
const PREDICTIVE = `query($query: String!, $limit: Int, $limitScope: PredictiveSearchLimitScope, $types: [PredictiveSearchType!], $unavailableProducts: SearchUnavailableProductsType) {
  predictiveSearch(query: $query, limit: $limit, limitScope: $limitScope, types: $types, unavailableProducts: $unavailableProducts) { products { id } pages { id } collections { id } } }`;

describe("product lists paged in SQL answer what the in-memory lists answered", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let app: Awaited<ReturnType<typeof createApp>>;
  const shops: Shop[] = [];

  before(async () => {
    t = await testDatabase("listsql");
    for (const s of SHOPS) {
      const seeded = await seedCatalog(t.pool, { orgIndex: s.index, products: s.products, variantsPerProduct: s.variants, collections: s.collections, seed: s.seed, hard: s.hard, nonAscii: "nonAscii" in s });
      // Pages for search: they follow the products in its list, so cursors of another kind and windows across the seam are exercised.
      for (let k = 0; k < 4; k++) {
        await t.pool.query("insert into base.cm__pages (org_id, id, legacy_id, handle, title, body_html) values ($1, gen_random_uuid(), $2, $3, $4, $5)",
          [seeded.orgId, 600_000 + s.index * 10 + k, `page-${k}`, ["Canvas care", "Wool notes", "About shirts", "Harbor summit story"][k], "canvas wool shirt"]);
      }
      await t.pool.query("update base.cm__pages set published = true where org_id = $1", [seeded.orgId]);
      // Articles for search: they sit between the products and the pages.
      const blog = await t.pool.query("insert into base.cm__blogs (org_id, id, legacy_id, handle, title, published_at) values ($1, gen_random_uuid(), $2, 'news', 'News', now() - interval '1 day') returning id",
        [seeded.orgId, 700_000 + s.index]);
      for (let k = 0; k < 3; k++) {
        await t.pool.query(`insert into base.cm__articles (org_id, id, legacy_id, blog_id, handle, title, content_html, published_at)
          values ($1, gen_random_uuid(), $2, $3, $4, $5, $6, now() - interval '1 hour')`,
        [seeded.orgId, 710_000 + s.index * 10 + k, blog.rows[0].id, `article-${k}`, ["Canvas journal", "Wool diary", "Shirt and summit"][k], "canvas wool shirt harbor"]);
      }
      if ("long" in s) {
        // Every product's title, vendor and type from LONG_TEXTS, each column in another rotation so each order has its own ties.
        await t.pool.query(`update base.cm__products p set title = ($2::text[])[1 + x.n % $3], vendor = ($2::text[])[1 + (x.n * 7 + 3) % $3], product_type = ($2::text[])[1 + (x.n * 5 + 1) % $3]
          from (select id, (row_number() over (order by legacy_id))::int as n from base.cm__products where org_id = $1) x where p.org_id = $1 and p.id = x.id`,
        [seeded.orgId, LONG_TEXTS, LONG_TEXTS.length]);
        await t.pool.query("update base.cm__collections set sort_order = 'title' where org_id = $1", [seeded.orgId]);
      }
      const { rows: collections } = await t.pool.query("select handle, id, sort_order from base.cm__collections where org_id = $1 order by legacy_id", [seeded.orgId]);
      const { rows: pages } = await t.pool.query("select legacy_id from base.cm__pages where org_id = $1 order by legacy_id", [seeded.orgId]);
      const { rows: hidden } = await t.pool.query("select legacy_id from base.cm__products where org_id = $1 and (status <> 'active' or published_at > now())", [seeded.orgId]);
      shops.push({
        index: s.index, orgId: seeded.orgId, token: seeded.token,
        collections: collections.map((c) => ({ handle: c.handle, id: c.id, sortOrder: c.sort_order })),
        pages: pages.map((r) => ({ legacyId: String(r.legacy_id) })), hidden: hidden.map((r) => String(r.legacy_id)),
      });
    }
    await t.pool.query("analyze");
    app = await createApp(t.db);
  });
  after(() => t.drop());
  const t_db = () => t.db, t_pool = () => t.pool;

  async function graphql(shop: Shop, query: string, variables: Record<string, unknown>) {
    const res = await app.request(atSupportedVersion("/api/2026-10/graphql.json"), {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": shop.token },
      body: JSON.stringify({ query, variables }),
    });
    const json = (await res.json()) as { data?: any; errors?: unknown };
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data;
  }

  const expectedConnection = (s: ReturnType<typeof oldSlice<unknown>>, node: (e: Entry<unknown>) => object) => ({
    edges: s.items.map((e, i) => ({ cursor: s.cursors[i], node: node(e) })), pageInfo: s.pageInfo,
  });

  for (const spec of SHOPS) {
    test(`shop ${spec.index}: ${CASES} random pages of every list match the old lists`, async () => {
      const shop = shops.find((s) => s.index === spec.index)!;
      let state = spec.seed * 7919;
      const rand = () => ((state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32);
      const int = (n: number) => Math.floor(rand() * n);
      const pick = <T>(list: readonly T[]) => list[int(list.length)];
      const maybe = <T>(value: T, chance = 0.5) => (rand() < chance ? value : null);
      const port = createCatalogPort(t.db, shop.orgId);
      const filters = (): ProductFilter[] => Array.from({ length: int(3) }, () => pick<ProductFilter>([
        { available: true }, { available: false }, { price: { min: 5, max: 25 } }, { price: { min: null, max: 10 } }, { price: { min: 0.01 } },
        { productType: "shirt" }, { productVendor: "Vendor 1" }, { tag: "sale" }, { tag: "WINTER" },
      ]));
      // Page arguments: cursors from the list (valid), of a hidden product (stale), of another kind, of garbage; every first/last/after/before mix.
      const pageArgs = (list: Entry<unknown>[]): PageArgs => {
        // An entry of a kind picked first, so the few articles and pages of a search are named as often as its many products.
        const kinds = [...new Set(list.map((e) => e.kind))];
        const cursorAt = () => {
          const roll = rand();
          if (list.length && roll < 0.7) { const kind = pick(kinds); const e = pick(list.filter((x) => x.kind === kind)); return encodeCursor(e.kind, 1 + int(9), e.legacyId); }
          if (roll < 0.8 && shop.hidden.length) return encodeCursor("Product", 1, pick(shop.hidden));
          if (roll < 0.87) return encodeCursor("Collection", 1, list.length ? pick(list).legacyId : "1");
          if (roll < 0.93) return pick(["", "not-a-cursor", Buffer.from(JSON.stringify({ c: "Product", i: 1.5 })).toString("base64url")]);
          return encodeCursor("Product", 1, "999999999999");
        };
        const size = () => pick([0, 1, 2, 3, 5, 10, 25, 250]); // the route refuses the rest (src/http/storefront-limits.test.ts)
        switch (int(8)) {
          case 0: return {};
          case 1: return { first: size() };
          case 2: return { last: size() };
          case 3: return { first: size(), after: cursorAt() };
          case 4: return { last: size(), before: cursorAt() };
          case 5: return { first: maybe(size()), last: maybe(size()), after: maybe(cursorAt()), before: maybe(cursorAt()) };
          case 6: return { first: maybe(size()), last: maybe(size()), after: cursorAt(), before: cursorAt() };
          default: return { first: size(), last: size(), after: cursorAt() };
        }
      };
      const productNode = (e: Entry<unknown>) => ({ id: gid("Product", e.legacyId) });
      const entries = (refs: ProductRef[]): Entry<unknown>[] => refs.map((value) => ({ kind: "Product", legacyId: value.legacyId, value }));
      let compared = 0;

      for (let n = 0; n < CASES; n++) {
        const kind = pick(["products", "products", "collection", "collection", "search", "predictive", "ucp", "walk"]);
        const label = `shop ${spec.index} case ${n} (${kind})`;
        if (kind === "products" || kind === "walk") {
          const query = pick([...WORDS, `vendor:"Vendor 1"`, "product_type:Shirt", "tag:sale", "canvas tag:core"]);
          const sortKey = pick(PRODUCT_SORTS), reverse = maybe(rand() < 0.5);
          const q: ProductListQuery = { ...parseProductQuery(query), sortKey: sortKey ?? "ID", reverse };
          const list = entries(await oldListProducts(t.db, shop.orgId, q));
          if (kind === "walk") {
            // Every page in turn, forward by endCursor and back by startCursor, as a storefront pages.
            const size = 1 + int(30), back = rand() < 0.5;
            let cursor: string | null = null, pages = 0;
            do {
              const args: PageArgs = back ? { last: size, before: cursor } : { first: size, after: cursor };
              const got = (await graphql(shop, PRODUCTS, { ...args, sortKey, reverse, query })).products;
              assert.deepEqual(got, expectedConnection(oldSlice(list, args), productNode), `${label} ${JSON.stringify({ q, args })}`);
              cursor = back ? (got.pageInfo.hasPreviousPage ? got.pageInfo.startCursor : null) : (got.pageInfo.hasNextPage ? got.pageInfo.endCursor : null);
              compared++;
            } while (cursor && ++pages < 400);
            continue;
          }
          const args = pageArgs(list);
          const got = (await graphql(shop, PRODUCTS, { ...args, sortKey, reverse, query })).products;
          assert.deepEqual(got, expectedConnection(oldSlice(list, args), productNode), `${label} ${JSON.stringify({ q, args })}`);
        } else if (kind === "collection") {
          const c = pick(shop.collections);
          const sortKey = pick(COLLECTION_SORTS), reverse = maybe(rand() < 0.5), f = rand() < 0.5 ? filters() : null;
          const q: ProductListQuery = { collection: { id: c.id, sortOrder: c.sortOrder }, filters: f, sortKey: sortKey ?? "COLLECTION_DEFAULT", reverse };
          const list = entries(await oldListProducts(t.db, shop.orgId, q));
          const args = pageArgs(list);
          const got = (await graphql(shop, COLLECTION, { handle: c.handle, ...args, sortKey, reverse, filters: f })).collection.products;
          assert.deepEqual(got, expectedConnection(oldSlice(list, args), productNode), `${label} ${JSON.stringify({ q, args })}`);
        } else if (kind === "search") {
          const query = pick(WORDS.filter(Boolean)), sortKey = pick([null, "RELEVANCE", "PRICE"]), reverse = maybe(rand() < 0.5);
          const types = pick([null, ["PRODUCT"], ["PAGE"], ["PRODUCT", "PAGE"], ["PAGE", "PRODUCT", "ARTICLE"]]);
          const productFilters = rand() < 0.4 ? filters() : null;
          const all = types ?? ["PRODUCT", "ARTICLE", "PAGE"];
          const list: Entry<unknown>[] = [];
          if (all.includes("PRODUCT")) list.push(...entries(await oldListProducts(t.db, shop.orgId, { search: query, filters: productFilters, sortKey: sortKey ?? "RELEVANCE", reverse })));
          if (all.includes("ARTICLE") || all.includes("PAGE")) {
            const found = await port.searchContent(query, { page: all.includes("PAGE"), article: all.includes("ARTICLE") });
            for (const x of found.articles) list.push({ kind: "Article", legacyId: x.legacyId, value: x });
            for (const x of found.pages) list.push({ kind: "Page", legacyId: x.legacyId, value: x });
          }
          const args = pageArgs(list);
          // One cursor on an article or page and the other on a product, either way round: the product window still needs both.
          const content = list.filter((e) => e.kind !== "Product"), products = list.filter((e) => e.kind === "Product");
          if (content.length && products.length && rand() < 0.3) {
            const [a, b] = rand() < 0.5 ? [content, products] : [products, content];
            const x = pick(a), y = pick(b);
            Object.assign(args, { after: encodeCursor(x.kind, 1, x.legacyId), before: encodeCursor(y.kind, 1, y.legacyId) });
          }
          const got = (await graphql(shop, SEARCH, { query, ...args, sortKey, reverse, types, productFilters })).search;
          const s = oldSlice(list, { ...args, reverse: false });
          assert.deepEqual(got, {
            totalCount: list.length,
            ...expectedConnection(s, (e) => ({ __typename: e.kind, id: gid(e.kind, e.legacyId) })),
          }, `${label} ${JSON.stringify({ query, sortKey, reverse, types, productFilters, args })}`);
        } else if (kind === "predictive") {
          const query = pick(WORDS.filter(Boolean)), limit = pick([null, 1, 3, 10]);
          const limitScope = pick([null, "EACH", "ALL"]), unavailableProducts = pick([null, "HIDE", "LAST", "SHOW"]);
          const types = pick([null, ["PRODUCT"], ["PRODUCT", "PAGE", "COLLECTION"], ["PAGE"]]);
          const got = (await graphql(shop, PREDICTIVE, { query, limit, limitScope, types, unavailableProducts })).predictiveSearch;
          const find = (available?: boolean) => oldListProducts(t.db, shop.orgId, { search: query, sortKey: "RELEVANCE", filters: available == null ? [] : [{ availableForSale: available }] });
          const mode = unavailableProducts ?? "HIDE";
          const wants = (type: string) => !types?.length || types.includes(type);
          const refs = !wants("PRODUCT") ? [] : mode === "SHOW" ? await find() : mode === "LAST" ? [...(await find(true)), ...(await find(false))] : await find(true);
          const lim = limit ?? 10;
          const room = limitScope === "ALL" ? lim : Infinity;
          const n = Math.min(refs.length, limitScope === "ALL" ? room : lim);
          assert.deepEqual(got.products, refs.slice(0, n).map((r) => ({ id: gid("Product", r.legacyId) })), `${label} ${JSON.stringify({ query, limit, limitScope, types, unavailableProducts })}`);
        } else {
          const query = pick(WORDS.filter(Boolean)), size = 1 + int(30);
          const raw: Record<string, unknown> = rand() < 0.3 ? pick([{ available: true }, { available: false }, { product_type: "shirt" }, { vendor: "Vendor 1", tag: "sale" }]) : {};
          const refs = await oldListProducts(t.db, shop.orgId, { search: query, filters: filtersOf(raw) });
          const offset = pick([0, 0, size, 2 * size, refs.length, refs.length + 5, int(refs.length + 1)]);
          const cursor = offset === 0 ? undefined : Buffer.from(JSON.stringify({ o: offset })).toString("base64");
          const got = await searchCatalog({ db: t.db, orgId: shop.orgId, storefrontUrl: "https://shop.example" }, { catalog: { query, ...(Object.keys(raw).length ? { filters: raw } : {}), pagination: { limit: size, ...(cursor ? { cursor } : {}) } } });
          const more = offset + size < refs.length;
          assert.deepEqual(
            { ids: (got as any).products.map((x: any) => x.id), pagination: (got as any).pagination },
            { ids: refs.slice(offset, offset + size).map((r) => gid("Product", r.legacyId)), pagination: { has_next_page: more, ...(more ? { cursor: Buffer.from(JSON.stringify({ o: offset + size })).toString("base64") } : {}), total_count: refs.length } },
            `${label} ${JSON.stringify({ query, raw, size, offset })}`,
          );
        }
        compared++;
      }
      assert.ok(compared >= CASES);
    });
  }

  test("the seeded rows reach the cases the order finds hardest", async () => {
    const one = async (query: string) => Number((await t.pool.query(query)).rows[0].n);
    // Text groups: titles with more than ASCII that share a key, so the port must order them in JS.
    assert.ok(await one(`select count(*) as n from (select org_id, base.cm__list_text_key(title, legacy_id) k from base.cm__products
      group by 1, 2 having count(*) > 1 and position('\\x80'::bytea in base.cm__list_text_key(title, legacy_id)) > 0) g`) > 10);
    // Titles equal under toLowerCase() but not as written (case ties fall to the legacy id).
    assert.ok(await one("select count(*) as n from (select org_id, lower(title) from base.cm__products where title !~ '[^\\x01-\\x7f]' group by 1, 2 having count(distinct title) > 1) g") > 5);
    // The same millisecond with different microseconds, products with no variants, equal positions in a collection.
    assert.ok(await one("select count(*) as n from (select org_id, date_trunc('milliseconds', created_at) from base.cm__products group by 1, 2 having count(distinct created_at) > 1) g") > 5);
    assert.ok(await one("select count(*) as n from base.cm__products p where not exists (select 1 from base.cm__variants v where v.org_id = p.org_id and v.product_id = p.id)") > 10);
    assert.ok(await one("select count(*) as n from (select collection_id, position from base.cm__collection_products group by 1, 2 having count(*) > 1) g") > 10);
  });

  test("texts that share the first 512 characters, the key's bound, page as before in every text order, forward and back", async (t) => {
    const shop = shops.find((s) => "long" in SHOPS.find((x) => x.index === s.index)!)!;
    t.diagnostic(`database encoding ${(await t_pool().query("select pg_encoding_to_char(encoding) as e from pg_database where datname = current_database()")).rows[0].e}`);
    // The texts the bound puts in one group are many, so JavaScript decides their order inside the SQL page.
    const { rows: [g] } = await t_pool().query(`select count(*) as n from base.cm__products where org_id = $1
      and octet_length(base.cm__list_text_key(title, legacy_id)) = $2 + 1 and get_byte(base.cm__list_text_key(title, legacy_id), $2) = 128`, [shop.orgId, BOUND]);
    assert.ok(Number(g.n) >= 8, `${g.n} titles in groups at the bound`);
    const collection = shop.collections[0];
    let walks = 0;
    for (const sortKey of ["TITLE", "VENDOR", "PRODUCT_TYPE"]) {
      for (const reverse of [false, true]) {
        for (const size of [2, 5]) {
          for (const back of [false, true]) {
            const lists: [string, ProductListQuery, (args: PageArgs) => Promise<any>][] = [
              ["products", { sortKey, reverse }, async (args) => (await graphql(shop, PRODUCTS, { ...args, sortKey, reverse })).products],
              ...(sortKey === "TITLE" ? [["collection", { collection: { id: collection.id, sortOrder: collection.sortOrder }, sortKey: "COLLECTION_DEFAULT", reverse },
                async (args: PageArgs) => (await graphql(shop, COLLECTION, { handle: collection.handle, ...args, reverse })).collection.products] as [string, ProductListQuery, (args: PageArgs) => Promise<any>]] : []),
            ];
            for (const [name, q, fetch] of lists) {
              const list = (await oldListProducts(t_db(), shop.orgId, q)).map((value) => ({ kind: "Product", legacyId: value.legacyId, value }));
              let cursor: string | null = null, pages = 0;
              do {
                const args: PageArgs = back ? { last: size, before: cursor } : { first: size, after: cursor };
                const got = await fetch(args);
                assert.deepEqual(got, {
                  edges: oldSlice(list, args).items.map((e, i) => ({ cursor: oldSlice(list, args).cursors[i], node: { id: gid("Product", e.legacyId) } })),
                  pageInfo: oldSlice(list, args).pageInfo,
                }, `${name} ${JSON.stringify({ sortKey, reverse, size, back, args })}`);
                cursor = back ? (got.pageInfo.hasPreviousPage ? got.pageInfo.startCursor : null) : (got.pageInfo.hasNextPage ? got.pageInfo.endCursor : null);
              } while (cursor && ++pages < 100);
              walks++;
            }
          }
        }
      }
    }
    assert.equal(walks, 32);
  });

  test("UCP search_catalog: a cursor past the largest safe offset answers an empty last page, as before", async () => {
    const shop = shops[0];
    const refs = await oldListProducts(t_db(), shop.orgId, { search: "canvas" });
    assert.ok(refs.length > 0);
    for (const o of [refs.length, Number.MAX_SAFE_INTEGER, 2 ** 53, 9.3e18, 2 ** 63, 1e21, 1e300]) {
      const cursor = Buffer.from(JSON.stringify({ o })).toString("base64");
      const got = await searchCatalog({ db: t_db(), orgId: shop.orgId, storefrontUrl: "https://shop.example" }, { catalog: { query: "canvas", pagination: { limit: 5, cursor } } });
      assert.deepEqual({ ids: (got as any).products, pagination: (got as any).pagination }, { ids: [], pagination: { has_next_page: false, total_count: refs.length } }, `offset ${o}`);
    }
  });

  test("a collections list, its windows read in one pass, pages every collection as the old lists in every order", async () => {
    let checked = 0;
    for (const shop of shops) {
      const port = createCatalogPort(t.db, shop.orgId);
      for (const sortKey of ["COLLECTION_DEFAULT", "TITLE", "PRICE", "CREATED", "BEST_SELLING", "ID", "MANUAL"]) {
        for (const reverse of [false, true]) {
          for (const [take, count] of [["start", 0], ["start", 1], ["start", 3], ["end", 1], ["end", 4], ["start", 250]] as const) {
            // Every collection twice, the second time in other words (no filters), as a storefront may alias one list.
            const asks = [...shop.collections, ...shop.collections].map((c, i) => ({
              q: { collection: { id: c.id, sortOrder: c.sortOrder }, sortKey, reverse, ...(i < shop.collections.length ? {} : { filters: [] }) } as ProductListQuery,
              req: { take, count },
            }));
            const got = await port.listWindows(asks);
            for (const [i, { q }] of asks.entries()) {
              const old = await oldListProducts(t.db, shop.orgId, q);
              const label = `shop ${shop.index} ${shop.collections[i % shop.collections.length].handle} ask ${i} ${JSON.stringify({ sortKey, reverse, take, count })}`;
              assert.equal(got[i].total, old.length, label);
              const from = take === "start" ? 0 : Math.max(0, old.length - count), to = take === "start" ? Math.min(count, old.length) : old.length;
              for (let at = from; at < to; at++) assert.deepEqual(got[i].at.get(at), old[at], `${label} place ${at}`);
              checked++;
            }
          }
        }
      }
    }
    assert.ok(checked > 2000, `${checked} windows`);
  });

  // The sort key that names a collection's default order.
  const DEFAULT_KEY: Record<string, string> = { manual: "MANUAL", best_selling: "BEST_SELLING", title: "TITLE", price: "PRICE", created: "BEST_SELLING" };

  test("one collection asked several times in one statement answers every ask", async () => {
    let checked = 0;
    for (const shop of shops) {
      const port = createCatalogPort(t.db, shop.orgId);
      for (const c of shop.collections) {
        const collection = { id: c.id, sortOrder: c.sortOrder };
        const asks: { q: ProductListQuery; req: ProductWindowRequest }[] = [
          { q: { collection }, req: { take: "start", count: 3 } },
          { q: { collection, sortKey: DEFAULT_KEY[c.sortOrder] }, req: { take: "start", count: 3 } },
          { q: { collection, sortKey: "COLLECTION_DEFAULT" }, req: { take: "start", count: 3 } },
          { q: { collection, filters: [] }, req: { take: "start", count: 3 } },
          { q: { collection, sortKey: "PRICE", reverse: true }, req: { take: "end", count: 2 } },
          { q: { collection, sortKey: "PRICE", reverse: true }, req: { take: "end", count: 2 } },
        ];
        const got = await port.listWindows(asks);
        for (const [i, ask] of asks.entries()) {
          const label = `shop ${shop.index} ${c.handle} ask ${i}`;
          assert.deepEqual(got[i], await port.listWindow(ask.q, ask.req), label);
          const old = await oldListProducts(t.db, shop.orgId, ask.q);
          assert.equal(got[i].total, old.length, label);
          checked++;
        }
      }
    }
    assert.ok(checked > 100, `${checked} windows`);
  });

  test("GraphQL: a collection's products asked under several aliases, and a collections list asking each collection twice, page as before", async () => {
    for (const shop of shops) {
      for (const c of shop.collections) {
        // e's cursor names no product (not a safe integer), so it is ignored; d and e also ask for the facets, which a's count decides.
        const ignored = Buffer.from(JSON.stringify({ c: "Product", v: 1, i: 1.5 })).toString("base64url");
        const facets = "filters { id label values { label count input } }";
        const data = await graphql(shop, `query($h: String) { collection(handle: $h) {
          a: products(first: 3) { nodes { id } ${facets} } b: products(first: 3, sortKey: ${DEFAULT_KEY[c.sortOrder]}) { nodes { id } }
          c: products(first: 3, sortKey: COLLECTION_DEFAULT) { nodes { id } } d: products(first: 3, filters: []) { nodes { id } ${facets} }
          e: products(first: 3, after: "${ignored}") { nodes { id } ${facets} pageInfo { hasNextPage } } } }`, { h: c.handle });
        const all = await oldListProducts(t.db, shop.orgId, { collection: { id: c.id, sortOrder: c.sortOrder }, sortKey: "COLLECTION_DEFAULT" });
        const want = { nodes: all.slice(0, 3).map((r) => ({ id: gid("Product", r.legacyId) })) };
        const { filters } = data.collection.a;
        assert.ok(all.length === 0 || filters.length > 0, `shop ${shop.index} ${c.handle} facets`);
        assert.deepEqual(data.collection, { a: { ...want, filters }, b: want, c: want, d: { ...want, filters }, e: { ...want, filters, pageInfo: { hasNextPage: all.length > 3 } } }, `shop ${shop.index} ${c.handle}`);
      }
      const data = await graphql(shop, `{ collections(first: 250) { nodes { handle products(first: 2) { nodes { id } } p: products(first: 2, sortKey: PRICE) { nodes { id } } } } }`, {});
      for (const node of data.collections.nodes) {
        const c = shop.collections.find((x) => x.handle === node.handle)!;
        const collection = { id: c.id, sortOrder: c.sortOrder };
        const ids = async (q: ProductListQuery) => ({ nodes: (await oldListProducts(t.db, shop.orgId, q)).slice(0, 2).map((r) => ({ id: gid("Product", r.legacyId) })) });
        assert.deepEqual(node, { handle: c.handle, products: await ids({ collection, sortKey: "COLLECTION_DEFAULT" }), p: await ids({ collection, sortKey: "PRICE" }) }, `shop ${shop.index} ${c.handle}`);
      }
    }
  });

  test("a list sorted by price pages as before at every size the statement prices it by: a few, some, many (FEW_TO_PRICE in port.ts)", async () => {
    // Its own shop of 4,400 products, combined listings and products with no variants among them.
    const seeded = await seedCatalog(t.pool, { orgIndex: 47, products: 4400, variantsPerProduct: 2, collections: 1, seed: 17, hard: true });
    const sizes = [150, 200, 201, 1100, 4000, 4001, 4300];
    for (const size of sizes) {
      await t.pool.query(`with c as (insert into base.cm__collections (org_id, id, legacy_id, handle, title, sort_order) values ($1, gen_random_uuid(), $2, $3, $3, 'price') returning id)
        insert into base.cm__collection_products (org_id, collection_id, product_id, position)
        select $1, c.id, p.id, row_number() over (order by md5(p.legacy_id::text)) from c, (select id, legacy_id from base.cm__products where org_id = $1 order by md5(legacy_id::text) limit $4) p`,
      [seeded.orgId, 820_000 + size, `size-${size}`, size]);
    }
    await t.pool.query("analyze");
    const { rows } = await t.pool.query("select id, handle from base.cm__collections where org_id = $1 and handle like 'size-%' order by legacy_id", [seeded.orgId]);
    const asks: { q: ProductListQuery; req: ProductWindowRequest }[] = rows.flatMap((c) => [false, true].flatMap((reverse) => (
      [["start", 5], ["end", 3], ["start", 250]] as const).map(([take, count]) => ({ q: { collection: { id: c.id, sortOrder: "price" }, reverse }, req: { take, count } }))));
    // Each window alone, and the windows of one page shape read together (their products priced at once).
    const port = createCatalogPort(t.db, seeded.orgId);
    const together = await port.listWindows(asks);
    for (const [i, ask] of asks.entries()) {
      const old = await oldListProducts(t.db, seeded.orgId, ask.q);
      const label = `${rows[Math.floor(i / 6)].handle} ${JSON.stringify(ask)}`;
      for (const got of [together[i], await port.listWindow(ask.q, ask.req)]) {
        assert.equal(got.total, old.length, label);
        const from = ask.req.take === "start" ? 0 : Math.max(0, old.length - ask.req.count), to = ask.req.take === "start" ? Math.min(ask.req.count, old.length) : old.length;
        assert.deepEqual([...got.at.entries()].sort(([a], [b]) => a - b), old.slice(from, to).map((r, k) => [from + k, r]), label);
      }
    }
    assert.deepEqual(rows.length, sizes.length);
  });

  test("an error in one window is reported at its own field, and the windows beside it still read", async () => {
    const shop = shops[0];
    const c = shop.collections[1];
    // PostgreSQL refuses a text value that holds a NUL, so the window that asks for one fails in the database.
    const res = await app.request(atSupportedVersion("/api/2026-10/graphql.json"), {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": shop.token },
      body: JSON.stringify({ query: `query($h: String) { collection(handle: $h) { good: products(first: 2) { nodes { id } } bad: products(first: 2, filters: [{ productVendor: "\\u0000" }]) { nodes { id } } } }`, variables: { h: c.handle } }),
    });
    const json = (await res.json()) as { errors?: { path?: unknown[] }[] };
    assert.deepEqual(json.errors?.map((e) => e.path), [["collection", "bad"]]);
    const port = createCatalogPort(t.db, shop.orgId);
    const settled = await port.settleWindows([
      { q: { collection: { id: c.id, sortOrder: c.sortOrder } }, req: { take: "start", count: 2 } },
      { q: { collection: { id: c.id, sortOrder: c.sortOrder }, filters: [{ productVendor: "\u0000" }] }, req: { take: "start", count: 2 } },
    ]);
    assert.deepEqual(settled.map((s) => s.status), ["fulfilled", "rejected"]);
  });

  test("a plain collections list sends as many statements for two collections as for all of them", async () => {
    const shop = shops.find((s) => s.collections.length >= 5)!;
    const count = async (first: number) => {
      const original = pg.Client.prototype.query;
      let statements = 0;
      (pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }).query = function (this: unknown, ...args: unknown[]) {
        statements++;
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      };
      try {
        const data = await graphql(shop, `query($first: Int) { collections(first: $first) { nodes { handle
          products(first: 2) { nodes { id } } p: products(first: 1, sortKey: PRICE) { nodes { id } } t: products(last: 3, sortKey: TITLE, reverse: true) { nodes { id } } } } }`, { first });
        assert.equal(data.collections.nodes.length, first);
      } finally {
        pg.Client.prototype.query = original;
      }
      return statements;
    };
    await count(2);
    assert.equal(await count(shop.collections.length), await count(2));
  });

  test("several windows in one statement answer what each answers alone", async () => {
    const shop = shops[0];
    const port = createCatalogPort(t.db, shop.orgId);
    const asks = shop.collections.flatMap((c): { q: ProductListQuery; req: ProductWindowRequest }[] => [
      { q: { collection: { id: c.id, sortOrder: c.sortOrder }, sortKey: "COLLECTION_DEFAULT" }, req: { take: "start" as const, count: 7 } },
      { q: { collection: { id: c.id, sortOrder: c.sortOrder }, sortKey: "TITLE", reverse: true }, req: { take: "end" as const, count: 3 } },
      // Windows sorted by price share the statement's prices.
      { q: { collection: { id: c.id, sortOrder: c.sortOrder }, sortKey: "PRICE" }, req: { take: "start" as const, count: 5 } },
      { q: { collection: { id: c.id, sortOrder: c.sortOrder }, sortKey: "PRICE", reverse: true, filters: [{ available: true }] }, req: { take: "end" as const, count: 4 } },
    ]).concat([{ q: { sortKey: "PRICE", search: "canvas" }, req: { take: "start", count: 9 } }]);
    const together = await port.listWindows(asks);
    for (const [i, ask] of asks.entries()) assert.deepEqual(together[i], await port.listWindow(ask.q, ask.req));
  });
});

// The filters UCP sends, as src/ucp/catalog.ts builds them from its request.
function filtersOf(raw: Record<string, unknown>): ProductFilter[] {
  const out: ProductFilter[] = [];
  if (raw.available !== undefined) out.push({ available: Boolean(raw.available) });
  if (typeof raw.product_type === "string") out.push({ productType: raw.product_type });
  if (typeof raw.vendor === "string") out.push({ productVendor: raw.vendor });
  if (typeof raw.tag === "string") out.push({ tag: raw.tag });
  return out;
}

describe("slice and pageRange", () => {
  test("slice pages any list exactly as before, cursors included", () => {
    let state = 99;
    const rand = () => ((state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32);
    const int = (n: number) => Math.floor(rand() * n);
    for (let n = 0; n < 5000; n++) {
      const all: Entry<number>[] = Array.from({ length: int(12) }, (_, i) => ({ kind: int(4) ? "A" : "B", legacyId: String(int(8)), value: i }));
      const cursor = () => (rand() < 0.2 ? null : rand() < 0.1 ? "junk" : encodeCursor(int(4) ? "A" : "B", 1, int(9)));
      const size = () => (rand() < 0.3 ? null : int(14) - 2);
      const args: PageArgs = { first: size(), last: size(), after: cursor(), before: cursor(), reverse: rand() < 0.3 };
      assert.deepEqual(slice(all, args), oldSlice(all, args), JSON.stringify({ all, args }));
    }
  });

  test("pageRange: an empty window still reports the pages around it", () => {
    assert.deepEqual(pageRange(10, 6, 3, {}), { from: 7, to: 7, hasNextPage: true, hasPreviousPage: true });
    assert.deepEqual(pageRange(10, null, null, { first: -1 }), { from: 0, to: 0, hasNextPage: true, hasPreviousPage: false });
  });
});
