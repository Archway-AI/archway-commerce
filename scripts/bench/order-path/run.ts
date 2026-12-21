// The order-path load: closed loop, `--concurrency` workers, each one shopper at a time on a random shop of the 50, each shopper going all the way to a
// completed order. Workers alternate two shoppers:
//   Storefront: sf_search -> sf_cart_create -> sf_cart_lines_add -> sf_cart_lines_update -> sf_cart_get (reads checkoutUrl) -> sf_checkout_start (GET the cart's checkoutUrl, which makes the
//               FakeStripe session) -> sf_webhook (checkout.session.completed, signed with the webhook secret; the handler makes the order)
//   UCP MCP:    ucp_search_catalog -> ucp_create_cart -> ucp_update_cart -> ucp_get_cart -> ucp_create_checkout (from cart_id) -> ucp_complete_checkout
//               (FakeStripe card token; the order is made in this call)
// Per operation: client latency (p50, p95, p99), errors, and from the server's headers (server.ts) statements and handler, database, pool-wait and
// engine time. A warm-up run is thrown away, then `--runs` timed runs of `--seconds` each. After each run every order is checked in the database.
// Usage: DATABASE_URL=... node scripts/bench/order-path/run.ts --base http://127.0.0.1:4931 --out <dir> [--concurrency 16] [--seconds 60] [--warmup 30] [--runs 3]
//   --once: each worker runs one shopper of each kind, untimed. --trace: --once on one worker, with every statement recorded for explain.ts.
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { storefrontQueryByFile } from "../../../conformance/lib/oracle.ts";
import os from "node:os";
import { performance } from "node:perf_hooks";
import pg from "pg";
import { sessionObject, WEBHOOK_SECRET } from "../../../src/checkout/test-support.ts";
import { signPayload } from "../../../src/checkout/stripe.ts";
import { Q } from "../../../load/requests.ts";
import { LATIN_TERMS, NON_LATIN_TERMS, SHOPS, TOTAL_SKUS } from "./shops.ts";
import type { BenchShop } from "./shops.ts";

const args = process.argv.slice(2);
const flag = (name: string, d: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : d; };
// --base may list several servers (comma-separated, each its own process): worker w sends every request of its shoppers to server w mod n.
const bases = flag("base", "http://127.0.0.1:4931").split(",");
const base = bases[0];
const outDir = flag("out", "./bench-out");
const concurrency = args.includes("--trace") ? 1 : Number(flag("concurrency", "16"));
const seconds = Number(flag("seconds", "60"));
const warmup = Number(flag("warmup", "30"));
const runs = Number(flag("runs", "3"));
const trace = args.includes("--trace");
const once = args.includes("--once") || trace;
/** --shop N: every shopper uses shop N (for a trace of the large shop, 0). */
const onlyShop = args.includes("--shop") ? Number(flag("shop", "0")) : null;
/** With --trace: every statement of every request, from the server's /__bench/trace, for explain.ts. */
const traces: { op: string; statements: { text: string; values: unknown[]; ms: number }[] }[] = [];
const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL (read before and after each run, never inside a timed request)");
const runId = randomUUID().slice(0, 8);
/** Set per run: the buyer emails carry it, so each run's orders can be counted in the database afterwards. */
let tag = runId;
const GRAPHQL = "/api/2026-10/graphql.json";
const PROFILE = "https://agent.example/profile.json";
// The recorded Cart query that reads checkoutUrl (the cart page, before the shopper goes to checkout). The recorded CartCreate does not select it.
const CART_QUERY = storefrontQueryByFile("Cart--d960fa6109.json").query;

// ---- the catalogue each shop sells: published, active, in-stock variants (read once, before any timing) ---------------------------------------
const sql = new pg.Pool({ connectionString: url, max: 2 });
type Shop = BenchShop & { variants: string[]; terms: string[] };
const shops: Shop[] = [];
for (const s of SHOPS) {
  const { rows } = await sql.query(`select v.legacy_id from base.cm__variants v join base.cm__products p on p.org_id = v.org_id and p.id = v.product_id
    left join base.cm__inventory_levels l on l.org_id = v.org_id and l.variant_id = v.id
    where v.org_id = $1 and p.status = 'active' and p.published_at <= now() and p.combined_listing_parent_id is null
      and (not v.inventory_tracked or l.on_hand >= 10) order by v.legacy_id limit 400`, [s.orgId]);
  if (rows.length < 20) throw new Error(`shop ${s.n} has ${rows.length} sellable variants; run setup.ts on a fresh database`);
  shops.push({ ...s, variants: rows.map((r) => `gid://shopify/ProductVariant/${r.legacy_id}`), terms: s.nonAscii ? NON_LATIN_TERMS : LATIN_TERMS });
}
const rnd = <T>(list: readonly T[]) => list[Math.floor(Math.random() * list.length)];

// ---- one timed request --------------------------------------------------------------------------------------------------------------------------
type Sample = { op: string; shop: number; ms: number; ok: boolean; serverMs: number; dbMs: number; poolMs: number; engineMs: number; statements: number };
type Ctx = { samples: Sample[]; errors: Map<string, number>; client: string; shop: Shop; base: string };
let shopperCount = 0;
const failure = (ctx: Ctx, op: string, why: string) => { const k = `${op}: ${why.slice(0, 240)}`; ctx.errors.set(k, (ctx.errors.get(k) ?? 0) + 1); };

async function timed(ctx: Ctx, op: string, path: string, init: RequestInit, check: (status: number, body: string) => string | null): Promise<string | null> {
  const started = performance.now();
  let status = 0, body = "", h: Headers | undefined;
  try {
    const res = await fetch(ctx.base + path, { ...init, redirect: "manual", headers: { "x-forwarded-for": ctx.client, ...(trace ? { "x-bench-trace": "1" } : {}), ...(init.headers as Record<string, string>) } });
    body = await res.text();
    status = res.status;
    h = res.headers;
  } catch (e) { body = String(e); }
  const ms = performance.now() - started;
  if (trace) traces.push({ op, statements: await (await fetch(`${base}/__bench/trace`)).json() as (typeof traces)[number]["statements"] });
  const num = (name: string) => Number(h?.get(name) ?? NaN);
  const problem = status ? check(status, body) : `network: ${body}`;
  ctx.samples.push({ op, shop: ctx.shop.n, ms, ok: !problem, serverMs: num("x-bench-ms"), dbMs: num("x-bench-db-ms"), poolMs: num("x-bench-pool-ms"), engineMs: num("x-bench-engine-ms"), statements: num("x-bench-statements") });
  if (problem) { failure(ctx, op, problem); return null; }
  return body;
}

const json = (s: string) => { try { return JSON.parse(s); } catch { return undefined; } };
async function graphql(ctx: Ctx, op: string, query: string, variables: Record<string, unknown>, pick: (data: any) => unknown) {
  const body = await timed(ctx, op, GRAPHQL, { method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": ctx.shop.token },
    body: JSON.stringify({ query, variables: { country: "US", language: "EN", ...variables } }) }, (status, text) => {
    const j = json(text);
    if (status !== 200) return `HTTP ${status} ${text.slice(0, 160)}`;
    if (j?.errors) return `errors ${JSON.stringify(j.errors).slice(0, 160)}`;
    const errs = JSON.stringify(j?.data ?? {}).match(/"userErrors":\[\{[^\]]*\]/);
    if (errs) return `userErrors ${errs[0].slice(0, 160)}`;
    return pick(j?.data) ? null : `no data ${text.slice(0, 160)}`;
  });
  return body ? pick(json(body).data) : null;
}

let rpcId = 0;
async function ucp(ctx: Ctx, op: string, tool: string, args_: Record<string, unknown>, pick: (r: any) => unknown) {
  const body = await timed(ctx, op, "/api/ucp/mcp", { method: "POST", headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": ctx.shop.token },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: tool, arguments: { meta: { "ucp-agent": { profile: PROFILE }, "idempotency-key": randomUUID() }, ...args_ } } }) },
  (status, text) => {
    const j = json(text);
    if (status !== 200) return `HTTP ${status} ${text.slice(0, 160)}`;
    if (j?.error) return `rpc error ${JSON.stringify(j.error).slice(0, 160)}`;
    const r = j?.result?.structuredContent;
    if (r?.ucp?.status === "error" || r?.messages?.some((m: any) => m.type === "error")) return `ucp error ${JSON.stringify(r.messages).slice(0, 200)}`;
    return pick(r) ? null : `no result ${text.slice(0, 160)}`;
  });
  return body ? pick(json(body).result.structuredContent) : null;
}

// ---- the two shoppers ---------------------------------------------------------------------------------------------------------------------------
type Placed = { kind: "sf"; orgId: string; checkoutId: string } | { kind: "ucp"; orgId: string; orderId: string };

async function storefrontShopper(ctx: Ctx, placed: Placed[]) {
  const { shop } = ctx;
  await graphql(ctx, "sf_search", Q.search, { first: 24, query: rnd(shop.terms), productFilters: [{ available: true }], reverse: false, sortKey: "RELEVANCE" }, (d) => d?.search);
  const [a, b] = [rnd(shop.variants), rnd(shop.variants)];
  const cart: any = await graphql(ctx, "sf_cart_create", Q.cartCreate, { input: { lines: [{ merchandiseId: a, quantity: 1 }], buyerIdentity: { email: `sf-${tag}@example.com` } } }, (d) => d?.cartCreate?.cart);
  if (!cart) return;
  const added: any = await graphql(ctx, "sf_cart_lines_add", Q.cartAdd, { cartId: cart.id, lines: [{ merchandiseId: b, quantity: 1 }] }, (d) => d?.cartLinesAdd?.cart);
  if (!added) return;
  const updated = await graphql(ctx, "sf_cart_lines_update", Q.cartUpdate, { cartId: cart.id, lines: [{ id: cart.lines.nodes[0].id, quantity: 2 }] }, (d) => d?.cartLinesUpdate?.cart);
  if (!updated) return;
  const read: any = await graphql(ctx, "sf_cart_get", CART_QUERY, { id: cart.id }, (d) => d?.cart?.checkoutUrl && d.cart);
  if (!read) return;
  const checkout = new URL(read.checkoutUrl);
  const page = await timed(ctx, "sf_checkout_start", checkout.pathname + checkout.search, { method: "GET" },
    (status, text) => (status === 303 || (status === 200 && text.includes("data-session-id=")) ? null : `HTTP ${status} ${text.slice(0, 160)}`));
  if (page === null) return;
  const sessionId = /data-session-id="([^"]+)"/.exec(page)?.[1];
  const [row] = (await sql.query("select id, total_minor from base.cm__checkouts where org_id = $1 and stripe_session_id = $2", [shop.orgId, sessionId])).rows;
  if (!row) { failure(ctx, "sf_checkout_start", `no checkout row for session ${sessionId}`); return; }
  const n = ++shopperCount;
  const event = { id: `evt_bench_${runId}_${n}`, object: "event", type: "checkout.session.completed", created: Math.floor(Date.now() / 1000), livemode: false,
    data: { object: sessionObject({ checkoutId: row.id, orgId: shop.orgId, sessionId: sessionId!, amountTotal: Number(row.total_minor), currency: "usd",
      paymentIntent: `pi_bench_${runId}_${n}`, email: `sf-${tag}@example.com`, address: { country: "US", state: "NY", postalCode: "10001" } }) } };
  const body = JSON.stringify(event);
  const ok = await timed(ctx, "sf_webhook", `/webhooks/stripe/${shop.orgId}`, { method: "POST", body, headers: { "content-type": "application/json", "stripe-signature": signPayload(body, WEBHOOK_SECRET) } },
    (status, text) => (status === 200 ? null : `HTTP ${status} ${text.slice(0, 160)}`));
  if (ok !== null) placed.push({ kind: "sf", orgId: shop.orgId, checkoutId: row.id });
}

const ADDRESS = { id: "dest_1", street_address: "350 Fifth Ave", address_locality: "New York", address_region: "NY", postal_code: "10118", address_country: "US" };
async function ucpShopper(ctx: Ctx, placed: Placed[]) {
  const { shop } = ctx;
  await ucp(ctx, "ucp_search_catalog", "search_catalog", { catalog: { query: rnd(shop.terms) } }, (r) => r?.products);
  const [a, b] = [rnd(shop.variants), rnd(shop.variants)];
  const cart: any = await ucp(ctx, "ucp_create_cart", "create_cart", { cart: { line_items: [{ item: { id: a }, quantity: 1 }] } }, (r) => r?.id && r);
  if (!cart) return;
  const updated = await ucp(ctx, "ucp_update_cart", "update_cart", { id: cart.id, cart: { line_items: [{ item: { id: a }, quantity: 2 }, { item: { id: b }, quantity: 1 }] } }, (r) => r?.line_items?.length && r);
  if (!updated) return;
  if (!(await ucp(ctx, "ucp_get_cart", "get_cart", { id: cart.id }, (r) => r?.line_items?.length))) return;
  const checkout: any = await ucp(ctx, "ucp_create_checkout", "create_checkout", { checkout: { cart_id: cart.id, buyer: { email: `ucp-${tag}@example.com`, first_name: "Ada", last_name: "Bench" },
    fulfillment: { methods: [{ type: "shipping", destinations: [ADDRESS], selected_destination_id: "dest_1" }] } } }, (r) => r?.status === "ready_for_complete" && r);
  if (!checkout) return;
  const done: any = await ucp(ctx, "ucp_complete_checkout", "complete_checkout", { id: checkout.id, checkout: { payment: { instruments: [{ id: "instr_1", handler_id: "stripe_payments", type: "card", selected: true,
    display: { brand: "visa", last_digits: "4242" }, credential: { type: "token", token: "pm_card_visa" } }] } } }, (r) => r?.status === "completed" && r?.order?.id && r);
  if (done) placed.push({ kind: "ucp", orgId: shop.orgId, orderId: done.order.id });
}

// ---- runs ---------------------------------------------------------------------------------------------------------------------------------------
type Mark = { elu: number; cpu: { user: number; system: number }; rssMb: number; at: number };
const mark = async (): Promise<Mark[]> => Promise.all(bases.map(async (b) => (await fetch(`${b}/__bench/mark`)).json() as Promise<Mark>));
const pct = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : NaN);
const r1 = (x: number) => Math.round(x * 10) / 10;
const median = (xs: number[]) => pct([...xs].sort((a, b) => a - b), 50);
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

async function run(label: string, durationS: number) {
  const samples: Sample[] = [];
  const errors = new Map<string, number>();
  const placed: Placed[] = [];
  const host = { loadavg: os.loadavg(), freeMemMb: Math.round(os.freemem() / 2 ** 20) };
  tag = `${runId}-${label}`;
  // Postgres's side, sampled every 25 ms on its own connection: backends running a statement, and backends idle inside a transaction (a pool
  // connection held while Node works or waits for its event loop).
  const activity: { active: number; idleInTx: number }[] = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      const { rows: [a] } = await sql.query(`select count(*) filter (where state = 'active')::int active, count(*) filter (where state like 'idle in transaction%')::int idle_in_tx
        from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and backend_type = 'client backend'`);
      activity.push({ active: a.active, idleInTx: a.idle_in_tx });
      await new Promise((r) => setTimeout(r, 25));
    }
  })();
  const before = await mark();
  const clientCpu = process.cpuUsage();
  const started = performance.now();
  const end = started + durationS * 1000;
  let flows = 0;
  await Promise.all(Array.from({ length: concurrency }, async (_, w) => {
    for (let i = 0; once ? i < 2 : performance.now() < end; i++) {
      const n = ++flows;
      const ctx: Ctx = { samples, errors, client: `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`, shop: onlyShop === null ? rnd(shops) : shops[onlyShop], base: bases[w % bases.length] };
      await ((w + i) % 2 === 0 ? storefrontShopper : ucpShopper)(ctx, placed);
    }
  }));
  const wallS = (performance.now() - started) / 1000;
  sampling = false;
  await sampler;
  const after = await mark();
  const cpu = process.cpuUsage(clientCpu);
  const hostAfter = { loadavg: os.loadavg(), freeMemMb: Math.round(os.freemem() / 2 ** 20) };

  // Did the work happen? Every placed order must be in the database with its lines.
  const sfIds = placed.filter((p) => p.kind === "sf").map((p) => (p as { checkoutId: string }).checkoutId);
  const ucpCount = placed.filter((p) => p.kind === "ucp").length;
  const [{ sf_orders, sf_lines }] = (await sql.query(`select count(distinct o.id)::int sf_orders, count(l.*)::int sf_lines from base.cm__orders o
    left join base.cm__order_lines l on l.org_id = o.org_id and l.order_id = o.id where o.checkout_id = any($1::uuid[])`, [sfIds])).rows;
  const [{ ucp_orders }] = (await sql.query("select count(*)::int ucp_orders from base.cm__orders where email = $1", [`ucp-${tag}@example.com`])).rows;
  const verified = { storefrontWebhooks: sfIds.length, storefrontOrdersFound: sf_orders, storefrontOrderLines: sf_lines, ucpOrdersCompleted: ucpCount, ucpOrdersFound: ucp_orders };
  if (sf_orders !== sfIds.length) errors.set(`order check: ${sfIds.length - sf_orders} webhook(s) answered 200 without an order`, sfIds.length - sf_orders);
  if (ucp_orders !== ucpCount) errors.set(`order check: ${ucpCount} UCP checkouts completed, ${ucp_orders} orders found`, Math.abs(ucpCount - ucp_orders));

  const ops: Record<string, any> = {};
  for (const op of [...new Set(samples.map((s) => s.op))]) {
    const xs = samples.filter((s) => s.op === op);
    const lat = xs.map((s) => s.ms).sort((a, b) => a - b);
    const okXs = xs.filter((s) => Number.isFinite(s.serverMs));
    ops[op] = {
      n: xs.length, errors: xs.filter((s) => !s.ok).length, p50: r1(pct(lat, 50)), p95: r1(pct(lat, 95)), p99: r1(pct(lat, 99)), max: r1(lat.at(-1)!),
      statements: r1(median(okXs.map((s) => s.statements))), statementsMax: Math.max(...okXs.map((s) => s.statements)),
      meanMs: r1(mean(xs.map((s) => s.ms))), meanServerMs: r1(mean(okXs.map((s) => s.serverMs))), meanDbMs: r1(mean(okXs.map((s) => s.dbMs))),
      meanPoolMs: r1(mean(okXs.map((s) => s.poolMs))), meanEngineMs: r1(mean(okXs.map((s) => s.engineMs))),
      large: (() => { const l = xs.filter((s) => s.shop === 0).map((s) => s.ms).sort((a, b) => a - b); return { n: l.length, p50: r1(pct(l, 50)), p95: r1(pct(l, 95)) }; })(),
      p95ServerMs: r1(pct(okXs.map((s) => s.serverMs).sort((a, b) => a - b), 95)), p95DbMs: r1(pct(okXs.map((s) => s.dbMs).sort((a, b) => a - b), 95)),
    };
  }
  const result = {
    label, runId, concurrency, durationS: r1(wallS), flows, requests: samples.length, rps: r1(samples.length / wallS), errors: Object.fromEntries(errors), verified,
    // With several servers: event-loop utilisation is the mean over them (each one listed), CPU and RSS the sum.
    server: { processes: bases.length, eventLoopUtilization: r1(mean(after.map((a) => a.elu)) * 100) / 100, eachEventLoopUtilization: after.map((a) => r1(a.elu * 100) / 100),
      cpuCores: r1(after.reduce((sum, a, i) => sum + (a.cpu.user - before[i].cpu.user) + (a.cpu.system - before[i].cpu.system), 0) / 1e6 / wallS * 100) / 100,
      rssMb: after.reduce((sum, a) => sum + a.rssMb, 0) },
    postgres: { samples: activity.length, meanActive: r1(mean(activity.map((a) => a.active)) * 10) / 10, meanIdleInTransaction: r1(mean(activity.map((a) => a.idleInTx)) * 10) / 10 },
    client: { cpuCores: r1((cpu.user + cpu.system) / 1e6 / wallS * 100) / 100 }, host: { start: host, end: hostAfter }, ops,
  };
  console.log(`${label}: ${samples.length} requests in ${r1(wallS)} s, ${flows} shoppers, errors ${samples.filter((s) => !s.ok).length}, server ELU ${result.server.eventLoopUtilization}, server CPU ${result.server.cpuCores} cores, postgres active ${result.postgres.meanActive} idle-in-tx ${result.postgres.meanIdleInTransaction}, load ${host.loadavg.map(r1).join("/")}`);
  for (const [op, o] of Object.entries(ops)) console.log(`  ${op.padEnd(22)} n ${String(o.n).padStart(5)}  p50 ${String(o.p50).padStart(6)}  p95 ${String(o.p95).padStart(6)}  p99 ${String(o.p99).padStart(6)}  err ${o.errors}  stmts ${o.statements}  engine ${o.meanEngineMs}  db ${o.meanDbMs}  pool ${o.meanPoolMs}`);
  for (const [k, v] of errors) console.log(`  ERROR x${v} ${k}`);
  return result;
}

mkdirSync(outDir, { recursive: true });
const meta = { startedAt: new Date().toISOString(), bases, catalogue: { shops: shops.length, skus: TOTAL_SKUS }, host: { cpus: os.cpus().length, model: os.cpus()[0]?.model, totalMemMb: Math.round(os.totalmem() / 2 ** 20), node: process.version }, concurrency, seconds, warmup, runs };
if (once) {
  const name = `${trace ? "trace" : "once"}${onlyShop === null ? "" : `-shop${onlyShop}`}`;
  const r = await run(name, 0);
  writeFileSync(`${outDir}/${name}.json`, JSON.stringify({ meta, r, traces }, null, 1));
} else {
  const warm = await run("warmup", warmup);
  const timedRuns = [];
  for (let i = 1; i <= runs; i++) timedRuns.push(await run(`run${i}`, seconds));
  writeFileSync(`${outDir}/results.json`, JSON.stringify({ meta, warmup: warm, runs: timedRuns, finishedAt: new Date().toISOString() }, null, 1));
  console.log(`wrote ${outDir}/results.json`);
}
await sql.end();
