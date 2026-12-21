// EXPLAIN ANALYZE of the statement a collections list sends for its first N collections (src/catalog/port.ts, listWindows), with jit as the
// server has it and with jit off: its total cost, execution time and JIT work.
// Usage: DATABASE_URL=... node scripts/catalog-bench/explain-batch.ts <N> <sortKey> [--org 1] (a shop seeded by scripts/catalog-bench/seed.ts --collections 50)
import pg from "pg";
import { createDb } from "../../src/db/client.ts";
import { createCatalogPort } from "../../src/catalog/port.ts";
import { seededOrgId } from "./seed.ts";
const [n, sortKey] = [Number(process.argv[2]), process.argv[3]];
const org = seededOrgId(Number(process.argv.includes("--org") ? process.argv[process.argv.indexOf("--org") + 1] : 1));
const { pool, db } = createDb(process.env.DATABASE_URL!, 2);
const { rows: cs } = await pool.query("select id, sort_order from base.cm__collections where org_id = $1 and handle <> 'tiny-price' order by legacy_id limit $2", [org, n]);
let captured: any;
const original = pg.Client.prototype.query as any;
(pg.Client.prototype as any).query = function (this: unknown, ...a: any[]) {
  const c = a[0]; const text = typeof c === "string" ? c : c?.text;
  if (text?.includes(" as part")) captured = { text, values: (typeof c === "string" ? undefined : c.values) ?? a[1] };
  return original.apply(this, a);
};
await createCatalogPort(db, org).listWindows(cs.map((c) => ({ q: { collection: { id: c.id, sortOrder: c.sort_order }, sortKey }, req: { take: "start" as const, count: 1 } })));
(pg.Client.prototype as any).query = original;
for (const jit of ["on", "off"]) {
  const c = await pool.connect();
  await c.query(`set jit = ${jit}`);
  const { rows } = await c.query(`explain (analyze, format json) ${captured.text}`, captured.values);
  const plan = rows[0]["QUERY PLAN"][0];
  console.log(JSON.stringify({ n, sortKey, jit, totalCost: plan.Plan["Total Cost"], execMs: plan["Execution Time"], planMs: plan["Planning Time"], jitInfo: plan.JIT && { functions: plan.JIT.Functions, options: plan.JIT.Options, ms: plan.JIT.Timing?.Total } }));
  await c.query("reset jit"); c.release();
}
await pool.end();
