// EXPLAIN ANALYZE of one product list window query (src/catalog/port.ts, listWindow) on a shop seeded by scripts/catalog-bench/seed.ts.
// Usage: DATABASE_URL=... node scripts/catalog-bench/explain.ts '<ProductListQuery JSON>' '<ProductWindowRequest JSON>' [--org 1]
// A query may name its collection by handle: {"collection": "all"} reads that collection's id and sort order.
import pg from "pg";
import { createDb } from "../../src/db/client.ts";
import { createCatalogPort } from "../../src/catalog/port.ts";
import { seededOrgId } from "./seed.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const args = process.argv.slice(2);
const org = seededOrgId(Number(args.includes("--org") ? args[args.indexOf("--org") + 1] : 1));
const q = JSON.parse(args[0]);
const req = JSON.parse(args[1]);
const { pool, db } = createDb(url, 2);
if (typeof q.collection === "string") {
  const { rows: [c] } = await pool.query("select id, sort_order from base.cm__collections where org_id = $1 and handle = $2", [org, q.collection]);
  q.collection = { id: c.id, sortOrder: c.sort_order };
}
let captured: { text: string; values: unknown[] } | undefined;
const original = pg.Client.prototype.query as (...a: unknown[]) => unknown;
(pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown }).query = function (this: unknown, ...a: unknown[]) {
  const config = a[0] as { text?: string; values?: unknown[] } | string;
  const text = typeof config === "string" ? config : config?.text;
  if (text?.includes("from base.cm__products p") && text.includes(" as part")) captured = { text, values: ((typeof config === "string" ? undefined : config.values) ?? a[1]) as unknown[] };
  return original.apply(this, a);
};
await createCatalogPort(db, org).listWindow(q, req);
(pg.Client.prototype as unknown as { query: unknown }).query = original;
const { rows } = await pool.query(`explain (analyze, costs off) ${captured!.text}`, captured!.values);
console.log(rows.map((r: Record<string, string>) => r["QUERY PLAN"]).join("\n"));
await pool.end();
