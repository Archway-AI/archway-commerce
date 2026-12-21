// Load run: replays realistic Storefront API request mixes against `node load/server.ts` and reports latency, throughput, errors and database statements.
// Usage: DATABASE_URL=.../commerce_l_big node load/server.ts &   then   node load/run.ts --name big [--shops 1] [--duration 8] [--concurrency 16] [--check]
// Queries are the recorded Storefront queries in conformance/fixtures, with the variables pointed at the seeded catalogue (load/seed.ts).
// Per scenario: a probe of sequential requests (exact statements per request, from the server's x-db-statements header, and a check that the
// answer holds data), then a timed run at fixed concurrency. Shop n uses token `load-token-n`; with --shops 50 every request picks a shop at random.
// Results go to load/results/<name>.json; --check compares them with load/budgets.json and exits 1 on a break.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { budgetFailures, type Budgets, type Results } from "./budgets.ts";
import { discover, newCart, SCENARIOS } from "./requests.ts";
import type { Call, Cart, Handles } from "./requests.ts";

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : fallback; };
const name = flag("name", "run");
const shopCount = Number(flag("shops", "1"));
const durationMs = Number(flag("duration", "8")) * 1000;
const concurrency = Number(flag("concurrency", "16"));
const probes = Number(flag("probes", "12"));
const only_ = (n: string) => !only.length || only.includes(n);
const base = process.env.LOAD_URL ?? `http://127.0.0.1:${process.env.LOAD_PORT ?? 4815}`;
const only = flag("only", "").split(",").filter(Boolean);

// ---- one shop's handles ---------------------------------------------------------------------------
const path = "/api/2026-10/graphql.json";
type Shop = { token: string; handles: Handles };
const shops: Shop[] = [];
const callFor = (token: string): Call => async (query, variables) => (await send(token, query, variables)).body;

async function send(token: string, query: string, variables: Record<string, unknown>) {
  const started = performance.now();
  const res = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": token }, body: JSON.stringify({ query, variables: { country: "US", language: "EN", ...variables } }) });
  const body = (await res.json()) as { data?: Record<string, any>; errors?: unknown };
  return { ms: performance.now() - started, status: res.status, statements: Number(res.headers.get("x-db-statements") ?? 0), body };
}

// Carts: a pool per shop, so add and update run against carts that exist.
const carts = new Map<string, Cart[]>();
const cartFor = (shop: Shop) => async () => {
  const pool = carts.get(shop.token) ?? [];
  carts.set(shop.token, pool);
  if (pool.length >= 20) return pool[Math.floor(Math.random() * pool.length)];
  const c = await newCart(callFor(shop.token), shop.handles);
  pool.push(c);
  return c;
};
const rnd = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];

/** One timed Storefront request of `scenario` against `shop`. */
async function oneRequest(scenario: (typeof SCENARIOS)[number], shop: Shop) {
  const step = await scenario.plan(shop.handles, cartFor(shop));
  const r = await send(shop.token, step.query, step.variables);
  return { ms: r.ms, ok: r.status === 200 && !r.body.errors && !!r.body.data && step.ok(r.body.data), statements: r.statements };
}

// checkout_start is not a GraphQL request: the cart's checkoutUrl is opened and starts the checkout: a 303 to Stripe's hosted page, or the Elements checkout page (200) as here, both backed by FakeStripe.
async function checkoutStart(shop: Shop) {
  const cart = await newCart(callFor(shop.token), shop.handles);
  const url = new URL(cart.checkoutUrl);
  const started = performance.now();
  const res = await fetch(base + url.pathname + url.search, { redirect: "manual" });
  const page = await res.text();
  return { ms: performance.now() - started, ok: res.status === 303 || (res.status === 200 && page.includes("<title>Checkout</title>")), statements: Number(res.headers.get("x-db-statements") ?? 0) };
}

// ---- measuring ------------------------------------------------------------------------------------
type Stats = { requests: number; errors: number; rps: number; p50: number; p95: number; p99: number; statements: number; statementsMax: number };
const pct = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : 0;
const round = (x: number) => Math.round(x * 100) / 100;

async function measure(label: string, one: (shop: Shop) => Promise<{ ms: number; ok: boolean; statements?: number }>): Promise<Stats> {
  const pickShop = () => shops[Math.floor(Math.random() * shops.length)];
  // Probe, one at a time: the statements a single request costs, and whether it answers with data at all.
  const counts: number[] = [];
  for (let i = 0; i < probes; i++) {
    const r = await one(pickShop());
    if (!r.ok) throw new Error(`${label}: a probe request did not answer with data; refusing to time a broken request`);
    counts.push(r.statements ?? 0);
  }
  // Timed run at fixed concurrency; every worker keeps one request in flight.
  const times: number[] = [];
  let errors = 0;
  const end = performance.now() + durationMs;
  const began = performance.now();
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (performance.now() < end) {
      try { const r = await one(pickShop()); times.push(r.ms); if (!r.ok) errors++; } catch { errors++; }
    }
  }));
  const seconds = (performance.now() - began) / 1000;
  times.sort((a, b) => a - b);
  return {
    requests: times.length, errors, rps: round(times.length / seconds), p50: round(pct(times, 50)), p95: round(pct(times, 95)), p99: round(pct(times, 99)),
    statements: round(counts.reduce((a, b) => a + b, 0) / counts.length), statementsMax: Math.max(...counts),
  };
}

// ---- run ------------------------------------------------------------------------------------------
console.log(`load run "${name}"  ${new Date().toISOString()}  shops ${shopCount}  concurrency ${concurrency}  ${durationMs / 1000}s per scenario  ${base}`);
for (let n = 0; n < shopCount; n++) { const token = `load-token-${n}`; shops.push({ token, handles: await discover(callFor(token)) }); }
const results: Results = { name, shops: shopCount, concurrency, durationSeconds: durationMs / 1000, at: new Date().toISOString(), scenarios: {} };
const table: string[] = [];
const report = (label: string, s: Stats) => {
  results.scenarios[label] = s;
  table.push(`${label.padEnd(20)} ${String(s.requests).padStart(7)} ${String(s.rps).padStart(8)} ${String(s.p50).padStart(8)} ${String(s.p95).padStart(8)} ${String(s.p99).padStart(8)} ${String(s.errors).padStart(6)} ${String(s.statements).padStart(8)} ${String(s.statementsMax).padStart(5)}`);
  console.log(table.at(-1));
};
console.log(`${"scenario".padEnd(20)} ${"reqs".padStart(7)} ${"req/s".padStart(8)} ${"p50 ms".padStart(8)} ${"p95 ms".padStart(8)} ${"p99 ms".padStart(8)} ${"errors".padStart(6)} ${"stmts".padStart(8)} ${"max".padStart(5)}`);
for (const sc of SCENARIOS.filter((x) => only_(x.name))) {
  report(sc.name, await measure(sc.name, (shop) => oneRequest(sc, shop)));
}
if (only_("checkout_start")) report("checkout_start", await measure("checkout_start", checkoutStart));

// The mixed run: every scenario at its weight at once, which is what a busy shop looks like. Reported as one line.
if (only_("mix") && !only.length) {
  const bag = SCENARIOS.flatMap((s) => Array<(typeof SCENARIOS)[number]>(s.weight).fill(s));
  report("mix", await measure("mix", (shop) => oneRequest(rnd(bag), shop)));
}

// --merge adds this run's scenarios to an earlier run of the same name, so a slow baseline can be taken in slices (--only a,b).
const file = new URL(`./results/${name}.json`, import.meta.url);
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
if (args.includes("--merge")) {
  try { Object.assign(results.scenarios, { ...(JSON.parse(readFileSync(file, "utf8")) as Results).scenarios, ...results.scenarios }); } catch { /* first slice */ }
}
writeFileSync(file, JSON.stringify(results, null, 2) + "\n");
console.log(`wrote load/results/${name}.json`);
if (args.includes("--check")) {
  const budgets = JSON.parse(readFileSync(new URL("./budgets.json", import.meta.url), "utf8")) as Budgets;
  const failures = budgetFailures(budgets, results);
  console.log(failures.length ? `\nBUDGETS BROKEN:\n${failures.map((f) => `  ${f}`).join("\n")}` : "\nall budgets hold");
  process.exitCode = failures.length ? 1 : 0;
}
