// Times the storefront's product lists against a shop seeded by scripts/catalog-bench/seed.ts: every caller of the catalog port's list
// (products, collection products, search, predictive search, UCP search_catalog) with each sort key, a deep cursor, filters and a text query.
// Each scenario runs through the real app (GraphQL over app.request) or the real UCP function, so the figures include the resolvers.
//
// Per scenario: median and p95 wall time, statements sent to Postgres, rows they returned, and the JS heap still held right after the request
// (a GC first, so the figure is what the request itself allocated and kept until it returned).
//
// Usage: DATABASE_URL=... node --expose-gc scripts/catalog-bench/bench.ts [--runs 15] [--org 1] [--out result.json] [--only <regexp>]
// Against another checkout, interleaved: scripts/catalog-bench/compare.ts.
// --only runs the scenarios whose name matches. The collections scenarios need a shop seeded with --collections 50.
import { writeFileSync } from "node:fs";
import pg from "pg";
import { storefrontQueryByOp } from "../../conformance/lib/oracle.ts";
import { createDb } from "../../src/db/client.ts";
import { setLogSink } from "../../src/ops/log.ts";
import { createApp } from "../../src/server.ts";
import { atSupportedVersion } from "../../src/http/api-version.ts";
import { encodeCursor } from "../../src/format.ts";
import { searchCatalog } from "../../src/ucp/catalog.ts";
import { seededOrgId, seededToken } from "./seed.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL to a database seeded by scripts/catalog-bench/seed.ts");
const gc = (globalThis as { gc?: () => void }).gc;
if (!gc) throw new Error("Run with node --expose-gc");
const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const runs = Number(flag("runs") ?? 15);
const orgIndex = Number(flag("org") ?? 1);
const orgId = seededOrgId(orgIndex);

// Every statement and the rows it returned.
let statements = 0, rows = 0;
const original = pg.Client.prototype.query as (...a: unknown[]) => unknown;
type Res = { rows?: unknown[] } | undefined;
(pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown }).query = function (this: unknown, ...a: unknown[]) {
  statements++;
  const cb = a.findIndex((x) => typeof x === "function");
  if (cb >= 0) {
    const done = a[cb] as (err: unknown, res: Res) => void;
    a[cb] = (err: unknown, res: Res) => { rows += res?.rows?.length ?? 0; done(err, res); };
    return original.apply(this, a);
  }
  const out = original.apply(this, a);
  if (out && typeof (out as Promise<Res>).then === "function") (out as Promise<Res>).then((r) => { rows += r?.rows?.length ?? 0; }, () => {});
  return out;
};
setLogSink((line, level) => { if (level === "error") process.stderr.write(`${line}\n`); });

const { pool, db } = createDb(url, 10);
const app = await createApp(db);
const path = atSupportedVersion("/api/2026-10/graphql.json");

async function graphql(query: string, variables: Record<string, unknown> = {}) {
  const res = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": seededToken(orgIndex) },
    body: JSON.stringify({ query, variables }),
  });
  const json = (await res.json()) as { data?: any; errors?: unknown };
  if (res.status !== 200 || json.errors) throw new Error(`GraphQL failed: ${res.status} ${JSON.stringify(json.errors).slice(0, 500)}`);
  return json.data;
}

const PAGE = "edges { cursor node { id } } pageInfo { hasNextPage hasPreviousPage startCursor endCursor }";
const products = (argsText: string) => () => graphql(`{ products(${argsText}) { ${PAGE} } }`);
const collection = (handle: string, argsText: string) => () => graphql(`{ collection(handle: "${handle}") { products(${argsText}) { ${PAGE} } } }`);
// A collections list, each with its first product: one product list window per collection, asked in one turn.
const collections = (count: number, argsText: string) => () => graphql(`{ collections(first: ${count}) { nodes { products(${argsText}) { ${PAGE} } } } }`);
// The recorded storefront request src/catalog/query-count.test.ts holds to a statement ceiling: every collection with its first product.
const recorded = (op: string) => {
  const f = storefrontQueryByOp(op);
  return () => graphql(f.query, f.variables);
};

// A cursor deep in the ID order: the product at the middle of the visible list.
const { rows: [middle] } = await pool.query<{ legacy_id: string; n: string }>(`
  select legacy_id, (select count(*) from base.cm__products where org_id = $1 and status = 'active' and (published_at is null or published_at <= now())) / 2 as n
  from base.cm__products where org_id = $1 and status = 'active' and (published_at is null or published_at <= now())
  order by legacy_id offset (select count(*) from base.cm__products where org_id = $1 and status = 'active' and (published_at is null or published_at <= now())) / 2 - 1 limit 1`, [orgId]);
const deep = encodeCursor("Product", Number(middle.n), middle.legacy_id);

const scenarios: [string, () => Promise<unknown>][] = [
  ["products ID first 24", products("first: 24")],
  ["products ID after middle cursor", products(`first: 24, after: "${deep}"`)],
  ["products ID last 24", products("last: 24")],
  ["products TITLE", products("first: 24, sortKey: TITLE")],
  ["products TITLE reverse", products("first: 24, sortKey: TITLE, reverse: true")],
  ["products PRICE", products("first: 24, sortKey: PRICE")],
  ["products CREATED_AT", products("first: 24, sortKey: CREATED_AT")],
  ["products UPDATED_AT", products("first: 24, sortKey: UPDATED_AT")],
  ["products VENDOR", products("first: 24, sortKey: VENDOR")],
  ["products PRODUCT_TYPE", products("first: 24, sortKey: PRODUCT_TYPE")],
  ["products BEST_SELLING", products("first: 24, sortKey: BEST_SELLING")],
  ["products query vendor", products(`first: 24, query: "vendor:\\"Vendor 3\\""`)],
  ["products query text", products(`first: 24, query: "canvas"`)],
  ["collection all default", collection("all", "first: 24")],
  ["collection all PRICE", collection("all", "first: 24, sortKey: PRICE")],
  ["collection all available", collection("all", "first: 24, filters: [{ available: true }]")],
  ["collection all price range", collection("all", "first: 24, filters: [{ price: { min: 10, max: 50 } }]")],
  ["collection 5 default", collection("collection-5", "first: 24")],
  ["collection tiny-price (5 products) PRICE", collection("tiny-price", "first: 24, sortKey: PRICE")],
  ["collection tiny-price (5 products) default", collection("tiny-price", "first: 24")],
  ["products vendor RareVendor (3 products) PRICE", products(`first: 24, sortKey: PRICE, query: "vendor:RareVendor"`)],
  ["collections(20) default, products(first: 1)", collections(20, "first: 1")],
  ["collections(20) PRICE, products(first: 1)", collections(20, "first: 1, sortKey: PRICE")],
  ["collections(20) TITLE, products(first: 1)", collections(20, "first: 1, sortKey: TITLE")],
  ["collections(50) default, products(first: 1)", collections(50, "first: 1")],
  ["collections(50) PRICE, products(first: 1)", collections(50, "first: 1, sortKey: PRICE")],
  ["collections(50) TITLE, products(first: 1)", collections(50, "first: 1, sortKey: TITLE")],
  ["recorded getCollectionsWithFeaturedImage (collections(first: 250))", recorded("getCollectionsWithFeaturedImage")],
  ["search canvas", () => graphql(`{ search(query: "canvas", first: 24) { totalCount ${PAGE.replace("node { id }", "node { ... on Product { id } }")} } }`)],
  ["search canvas wool, after 48", async () => {
    const first = await graphql(`{ search(query: "canvas wool", first: 48) { pageInfo { endCursor } } }`);
    return graphql(`{ search(query: "canvas wool", first: 24, after: "${first.search.pageInfo.endCursor}") { totalCount ${PAGE.replace("node { id }", "node { ... on Product { id } }")} } }`);
  }],
  ["predictive can HIDE", () => graphql(`{ predictiveSearch(query: "can", limit: 10) { products { id } } }`)],
  ["predictive can LAST", () => graphql(`{ predictiveSearch(query: "can", limit: 10, unavailableProducts: LAST) { products { id } } }`)],
  ["predictive can SHOW", () => graphql(`{ predictiveSearch(query: "can", limit: 10, unavailableProducts: SHOW) { products { id } } }`)],
  ["ucp search_catalog canvas", () => searchCatalog({ db, orgId, storefrontUrl: "https://bench.example" }, { catalog: { query: "canvas", pagination: { limit: 20 } } })],
];

type Result = { scenario: string; p50Ms: number; p95Ms: number; statements: number; rows: number; heapMb: number };
const results: Result[] = [];
const quantile = (xs: number[], q: number) => { const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const only = flag("only") == null ? null : new RegExp(flag("only")!);
for (const [name, run] of scenarios.filter(([name]) => !only || only.test(name))) {
  await run(); await run(); // warm: plans, the shop row, compile
  const times: number[] = [], heaps: number[] = [];
  let st = 0, rw = 0;
  for (let i = 0; i < runs; i++) {
    gc();
    const heap = process.memoryUsage().heapUsed;
    statements = 0; rows = 0;
    const t0 = performance.now();
    await run();
    times.push(performance.now() - t0);
    heaps.push((process.memoryUsage().heapUsed - heap) / 2 ** 20);
    st = statements; rw = rows;
  }
  const r = { scenario: name, p50Ms: +quantile(times, 0.5).toFixed(1), p95Ms: +quantile(times, 0.95).toFixed(1), statements: st, rows: rw, heapMb: +quantile(heaps, 0.5).toFixed(2) };
  results.push(r);
  console.error(`${name}: ${r.p50Ms} ms p50, ${r.p95Ms} ms p95, ${r.statements} statements, ${r.rows} rows, ${r.heapMb} MB heap`);
}

const { rows: [size] } = await pool.query<{ products: string; variants: string }>(
  "select (select count(*) from base.cm__products where org_id = $1) as products, (select count(*) from base.cm__variants where org_id = $1) as variants", [orgId]);
const report = { at: new Date().toISOString(), runs, products: Number(size.products), skus: Number(size.variants), results };
const out = flag("out");
if (out) writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
console.log(`| Scenario | p50 ms | p95 ms | statements | rows read | heap MB |\n|---|---|---|---|---|---|`);
for (const r of results) console.log(`| ${r.scenario} | ${r.p50Ms} | ${r.p95Ms} | ${r.statements} | ${r.rows} | ${r.heapMb} |`);
await pool.end();
