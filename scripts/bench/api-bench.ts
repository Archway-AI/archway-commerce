// L15 local API bench: every conformance fixture (catalog reads and cart operations) at concurrency 1, 10 and 50,
// plus a database query count per operation. Needs scripts/bench/server.ts running (it serves /__bench/stats).
// Usage: node scripts/bench/api-bench.ts --base http://127.0.0.1:4620 --out <dir> [--only regex] [--n1 300] [--n10 1000] [--n50 1500]
import os from "node:os";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { listConformanceFixtures } from "../../conformance/lib/oracle.ts";
import { loadFixtures, makeAgent, post, postJson, runLoad, variantLabel, f1 } from "./lib.ts";
import type { Fixture, LoadResult, Target } from "./lib.ts";

const arg = (name: string, d: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : d; };
const base = new URL(arg("base", "http://127.0.0.1:4620"));
const outDir = arg("out", "./out");
const only = new RegExp(arg("only", "."));
const COUNTS: Record<number, number> = { 1: Number(arg("n1", "300")), 10: Number(arg("n10", "1000")), 50: Number(arg("n50", "1500")) };
const WARMUP = Number(arg("warmup", "60"));
const target: Target = { base, headers: { "X-Shopify-Storefront-Access-Token": "prototype-not-a-secret" } };
mkdirSync(outDir, { recursive: true });

const fixtures = loadFixtures();
const byOp = (op: string) => fixtures.find((f) => f.op === op)!;
const API = byOp("CartCreate").path;
const agent = makeAgent(base, 10);

// ---- variant ids from the recorded responses (every variant the fixtures mention) ----------------------------------
const variantIds = (() => {
  const set = new Set<string>();
  const dir = fileURLToPath(new URL("../../conformance/fixtures/", import.meta.url));
  for (const { fullPath } of listConformanceFixtures(dir, "conformance/fixtures")) {
    for (const m of readFileSync(fullPath, "utf8").matchAll(/gid:\/\/shopify\/ProductVariant\/\d+/g)) set.add(m[0]);
  }
  for (const f of fixtures) {
    for (const m of JSON.stringify(f.variables).matchAll(/gid:\/\/shopify\/ProductVariant\/\d+/g)) set.add(m[0]);
  }
  return [...set];
})();

// ---- cart helpers -----------------------------------------------------------------------------------------------------
const CTX = { country: "US", language: "EN" };
async function createCart(lines: { merchandiseId: string; quantity: number }[]): Promise<{ id: string; lineIds: string[] }> {
  const f = byOp("CartCreate");
  const r = await postJson(target, agent, API, { query: f.query, variables: { ...f.variables, input: { lines } } });
  const cart = r?.data?.cartCreate?.cart;
  if (!cart) throw new Error(`cartCreate failed: ${JSON.stringify(r).slice(0, 300)}`);
  return { id: cart.id, lineIds: cart.lines.nodes.map((n: any) => n.id) };
}
async function mapLimit<T>(n: number, limit: number, fn: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(n); let next = 0;
  await Promise.all(Array.from({ length: limit }, async () => { for (;;) { const i = next++; if (i >= n) return; out[i] = await fn(i); } }));
  return out;
}
const body = (f: Fixture, variables: Record<string, unknown>) => JSON.stringify({ query: f.query, variables });
const baseLine = () => [{ merchandiseId: byOp("CartCreate").variables.input.lines[0].merchandiseId, quantity: 1 }];

/** n request bodies for fixture f. Cart mutations each get a fresh prepared cart, so every request does the same first-time work. */
async function prepare(f: Fixture, n: number): Promise<string[]> {
  if (!f.isCart) return Array(n).fill(body(f, f.variables));
  switch (f.op) {
    case "CartCreate": return Array(n).fill(body(f, f.variables));
    case "Cart": { const c = await createCart(baseLine()); return Array(n).fill(body(f, { ...f.variables, id: c.id })); }
    case "CartLinesAdd": return mapLimit(n, 10, async () => { const c = await createCart(baseLine()); return body(f, { ...f.variables, cartId: c.id }); });
    case "CartLinesUpdate": return mapLimit(n, 10, async () => { const c = await createCart(baseLine()); return body(f, { ...f.variables, cartId: c.id, lines: [{ ...f.variables.lines[0], id: c.lineIds[0] }] }); });
    case "CartLinesRemove": return mapLimit(n, 10, async () => {
      const c = await createCart([{ merchandiseId: variantIds[0], quantity: 1 }, { merchandiseId: variantIds[1], quantity: 1 }]);
      return body(f, { ...f.variables, cartId: c.id, lineIds: [c.lineIds[0]] });
    });
    case "CartDiscountCodesUpdate": return mapLimit(n, 10, async () => { const c = await createCart(baseLine()); return body(f, { ...f.variables, cartId: c.id }); });
  }
  throw new Error(`no preparer for ${f.op}`);
}

// ---- query counts -------------------------------------------------------------------------------------------------------
type Counts = { count: number; dbMs: number; statements: string[] };
async function getJson(path: string) { const r = await fetch(new URL(path, base)); return r.json() as Promise<any>; }
const norm = (s: string) => s.replace(/\s+/g, " ").replace(/\$\d+/g, "$n").slice(0, 160);

async function countFor(requestBody: string): Promise<Counts> {
  await getJson("/__bench/reset");
  const s = await post(target, agent, API, requestBody);
  if (!s.ok) throw new Error(`count request failed (status ${s.status})`);
  const st = await getJson("/__bench/stats");
  return { count: st.count, dbMs: st.dbMs, statements: st.statements.map((x: any) => norm(x.text)) };
}

async function countsForFixture(f: Fixture) {
  const ref = (await prepare(f, 1))[0];
  await countFor(ref); // first call may prime caches
  const [a] = await prepare(f, 1);
  const res = await countFor(a);
  const extra: Record<string, Counts> = {};
  if (!f.isCart && typeof f.variables.first === "number" && f.variables.first > 1) {
    extra[`first=1`] = await countFor(body(f, { ...f.variables, first: 1 }));
  }
  return { ...res, extra };
}

// ---- main -----------------------------------------------------------------------------------------------------------------
const results: any = { startedAt: new Date().toISOString(), host: { cpus: os.cpus().length, loadavgStart: os.loadavg(), node: process.version }, counts: {}, cells: [], scaling: {} };
const save = () => writeFileSync(`${outDir}/local-api.json`, JSON.stringify(results, null, 1));

// Scaling probes for N+1: cart reads and writes with 1, 5, 15 lines.
async function scalingProbes() {
  const ok: string[] = [];
  for (const v of variantIds) { try { await createCart([{ merchandiseId: v, quantity: 1 }]); ok.push(v); } catch { /* unavailable variant */ } if (ok.length >= 16) break; }
  const cartF = byOp("Cart"), addF = byOp("CartLinesAdd"), remF = byOp("CartLinesRemove");
  for (const k of [1, 5, 15]) {
    const c = await createCart(ok.slice(0, k).map((m) => ({ merchandiseId: m, quantity: 1 })));
    await countFor(body(cartF, { ...cartF.variables, id: c.id }));
    const cart = await countFor(body(cartF, { ...cartF.variables, id: c.id }));
    const c2 = await createCart(ok.slice(0, k).map((m) => ({ merchandiseId: m, quantity: 1 })));
    const add = await countFor(body(addF, { ...addF.variables, cartId: c2.id, lines: [{ merchandiseId: ok[15] ?? ok[k], quantity: 1 }] }));
    const c3 = await createCart(ok.slice(0, Math.max(k, 2)).map((m) => ({ merchandiseId: m, quantity: 1 })));
    const rem = await countFor(body(remF, { ...remF.variables, cartId: c3.id, lineIds: [c3.lineIds[0]] }));
    results.scaling[`lines=${k}`] = { cartQuery: cart.count, cartLinesAdd: add.count, cartLinesRemove: rem.count };
  }
}

for (const f of fixtures) {
  if (!only.test(f.id)) continue;
  console.error(`== ${f.id} ${variantLabel(f)}`);
  results.counts[f.id] = { op: f.op, label: variantLabel(f), ...(await countsForFixture(f)) };
  await runLoad(target, API, await prepare(f, WARMUP), 5); // warm up: JIT, pool, plan cache
  for (const c of [1, 10, 50]) {
    const bodies = await prepare(f, COUNTS[c]);
    const r: LoadResult = await runLoad(target, API, bodies, c);
    results.cells.push({ id: f.id, op: f.op, label: variantLabel(f), c, ...r, loadavg1: os.loadavg()[0] });
    console.error(`  c=${c}: p50 ${f1(r.p50)} p95 ${f1(r.p95)} p99 ${f1(r.p99)} ms, ${r.rps.toFixed(0)} rps, errors ${r.errors}/${r.n}`);
  }
  save();
}
if (only.test("scaling") || arg("only", ".") === ".") await scalingProbes();
results.finishedAt = new Date().toISOString();
results.host.loadavgEnd = os.loadavg();
save();
agent.destroy();
