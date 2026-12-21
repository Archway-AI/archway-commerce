// What one request costs in SQL, in-process (no port): runs one request per scenario through the real app, prints every statement with its
// timing and, with --explain, EXPLAIN (ANALYZE, BUFFERS) of each SELECT. Used to find the slow statements and the ones without an org_id index.
// Usage: DATABASE_URL=.../commerce_l_big node load/statements.ts [--only product_page,collection_filtered] [--explain] [--shop 0]
import pg from "pg";
import { createDb } from "../src/db/client.ts";
import { createApp } from "../src/server.ts";
import { FakeStripe, fakeDeps } from "../src/checkout/test-support.ts";
import { discover, scenarioRequests } from "./requests.ts";

const url = process.env.DATABASE_URL;
if (!url || !/\/commerce_l[^/]*$/.test(new URL(url).pathname)) throw new Error("Set DATABASE_URL to a commerce_l* database");
const args = process.argv.slice(2);
const flag = (n: string, d = "") => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const only = flag("only").split(",").filter(Boolean);
const shopN = Number(flag("shop", "0"));
const audit = args.includes("--audit");
const explain = args.includes("--explain") || audit;
const findings = new Map<string, Set<string>>();
const finding = (kind: string, detail: string) => { (findings.get(kind) ?? findings.set(kind, new Set()).get(kind)!).add(detail); };

type Seen = { text: string; values: unknown[]; ms: number };
let seen: Seen[] = [];
const original = pg.Client.prototype.query as (...a: any[]) => any;
// Pool queries reach Client.query with a callback; transaction statements and prepared ones return a promise. Both are timed here.
(pg.Client.prototype as any).query = function (this: unknown, ...a: any[]) {
  const text = typeof a[0] === "string" ? a[0] : a[0]?.text ?? "?";
  const values = (typeof a[0] === "string" ? a[1] : (a[0]?.values ?? a[1])) ?? [];
  const started = performance.now();
  const note = () => !/^\s*explain/i.test(text) && seen.push({ text, values: Array.isArray(values) ? values : [], ms: performance.now() - started });
  const last = a.length - 1;
  if (typeof a[last] === "function") { const cb = a[last]; a[last] = (...r: any[]) => { note(); cb(...r); }; return original.apply(this, a); }
  const out = original.apply(this, a);
  return out?.then ? out.then((r: unknown) => { note(); return r; }) : out;
};

const { db, pool } = createDb(url, 4);
const app = await createApp(db, fakeDeps(new FakeStripe()));
const shop = { token: `load-token-${shopN}` };
const call = async (query: string, variables: Record<string, unknown>) => (await app.fetch(new Request("http://x/api/2026-10/graphql.json", {
  method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": shop.token }, body: JSON.stringify({ query, variables: { country: "US", language: "EN", ...variables } }) }))).json();

const handles = await discover(call);
for (const [name, build] of Object.entries(scenarioRequests(handles, call))) {
  if (only.length && !only.includes(name)) continue;
  seen = [];
  const t = performance.now();
  const body = await call(...(await build()));
  const total = performance.now() - t;
  const mine = seen.slice();
  console.log(`\n=== ${name}: ${mine.length} statements, ${total.toFixed(1)} ms${body.errors ? "  ERRORS " + JSON.stringify(body.errors).slice(0, 200) : ""}`);
  for (const s of mine) {
    console.log(`  ${s.ms.toFixed(1).padStart(7)} ms  ${s.text.replace(/\s+/g, " ").slice(0, 260)}  ${JSON.stringify(s.values).slice(0, 120)}`);
    if (explain && /^\s*select/i.test(s.text)) {
      const plan = await pool.query(`explain (analyze, buffers, costs off) ${s.text}`, s.values as any[]).catch((e) => ({ rows: [{ "QUERY PLAN": `explain failed: ${e.message}` }] }));
      const lines = plan.rows.map((r: any) => String(r["QUERY PLAN"]));
      if (!audit) for (const l of lines) console.log(`           | ${l}`);
      if (audit) {
        const head = s.text.replace(/\s+/g, " ").slice(0, 90);
        if (!/org_id/.test(s.text) && !/storefront_token_sha256/.test(s.text)) finding("statement without org_id", `${name}: ${head}`);
        lines.forEach((l, i) => {
          const seq = /Seq Scan on (\w+)/.exec(l);
          if (seq && /cm__/.test(seq[1]) && !/rows=(0|1|2|3)\.?\d* /.test(l)) finding("seq scan of a cm__ table", `${name}: ${seq[1]} (${/actual time=[\d.]+\.\.([\d.]+) rows=([\d.]+)/.exec(l)?.slice(1).join(" ms, rows ")}) in: ${head}`);
          const idx = /(Index (?:Only )?Scan|Bitmap Index Scan) (?:using|on) (\w+)/.exec(l);
          if (idx) {
            const cond = lines.slice(i + 1, i + 4).find((x) => /(Index Cond|Recheck Cond):/.test(x));
            if (cond && !/org_id/.test(cond) && !/\bgin\b|search_ix/.test(idx[2])) finding("index condition without org_id", `${name}: ${idx[2]}  ${cond.trim()}`);
          }
        });
      }
    }
  }
}
if (audit) {
  console.log("\n=== audit: statements checked for org_id and index use ===");
  if (!findings.size) console.log("  none of the checks found anything");
  for (const [kind, list] of findings) { console.log(`  ${kind}: ${list.size}`); for (const d of list) console.log(`    - ${d.slice(0, 300)}`); }
}
await pool.end();
