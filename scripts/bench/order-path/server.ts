// The order-path bench server: the production multi-shop router (createShopApp: shop resolved per request, the shop's settings loaded per request)
// with FakeStripe and the test webhook secret put in through its `forShop` seam, served by @hono/node-server as the product is. No product code changes.
//
// Every response carries what its own request cost, measured per request with AsyncLocalStorage, so the numbers are exact under concurrency:
//   x-bench-ms          handler time: from the router's first middleware to the response object (the body is already built)
//   x-bench-db-ms       union of the intervals in which a statement of this request was in flight (pg.Client.query, call to result)
//   x-bench-pool-ms     union of the intervals this request waited for a pool connection (pg.Pool.connect), outside the db intervals
//   x-bench-engine-ms   x-bench-ms minus both: JavaScript on the event loop, including waiting for the loop behind other requests
//   x-bench-statements  statements this request sent
// Engine time includes the event-loop delay before a statement's result is seen, so db-ms is the time as Node sees it, not Postgres's own time.
// Work a request leaves running after its response (emails, outbox) is not counted in that request.
// Bench routes: GET /__bench/mark (event-loop utilisation, CPU and RSS of this process), GET /__bench/trace (statements of the last request sent with
// header x-bench-trace: 1, with their values and times, for explain.ts).
// Usage: DATABASE_URL=.../commerce_t_bench1_<suffix> BENCH_PORT=4931 node scripts/bench/order-path/server.ts
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import pg from "pg";
import { FakeStripe, WEBHOOK_SECRET } from "../../../src/checkout/test-support.ts";
import { createDb } from "../../../src/db/client.ts";
import { setLogSink } from "../../../src/ops/log.ts";
import { createShopApp } from "../../../src/server.ts";

const url = process.env.DATABASE_URL;
if (!url || !/^\/commerce_t_[a-z0-9]+_[a-z0-9_]+$/.test(new URL(url).pathname)) throw new Error("Set DATABASE_URL to a commerce_t_<lane>_<suffix> database");
const port = Number(process.env.BENCH_PORT ?? 4931);
const poolMax = Number(process.env.DATABASE_POOL_MAX ?? 10);
// UCP's rate limits key on the caller's address; behind the production proxy that is X-Forwarded-For. run.ts gives each simulated shopper its own.
process.env.TRUST_PROXY = "true";

type Interval = [number, number];
type Meter = { statements: number; db: Interval[]; pool: Interval[]; trace?: { text: string; values: unknown[]; ms: number }[] };
const meters = new AsyncLocalStorage<Meter>();
const textOf = (a: unknown) => (typeof a === "string" ? a : ((a as { text?: string } | undefined)?.text ?? "?"));

const query = pg.Client.prototype.query as (...a: unknown[]) => unknown;
(pg.Client.prototype as unknown as { query: (...a: unknown[]) => unknown }).query = function (this: unknown, ...a: unknown[]) {
  const m = meters.getStore();
  if (!m) return query.apply(this, a);
  const start = performance.now();
  m.statements++;
  const done = () => {
    const end = performance.now();
    m.db.push([start, end]);
    if (m.trace) {
      const values = typeof a[0] === "string" ? a[1] : ((a[0] as { values?: unknown[] })?.values ?? a[1]);
      m.trace.push({ text: textOf(a[0]), values: Array.isArray(values) ? values : [], ms: end - start });
    }
  };
  const last = a.length - 1;
  if (typeof a[last] === "function") {
    const cb = a[last] as (...r: unknown[]) => unknown;
    a[last] = (...r: unknown[]) => { done(); return cb(...r); };
    return query.apply(this, a);
  }
  const out = query.apply(this, a) as { then?: (f: () => void, r: () => void) => unknown } | undefined;
  out?.then?.(done, done);
  return out;
};

const connect = pg.Pool.prototype.connect as (...a: unknown[]) => unknown;
(pg.Pool.prototype as unknown as { connect: (...a: unknown[]) => unknown }).connect = function (this: unknown, ...a: unknown[]) {
  const m = meters.getStore();
  if (!m) return connect.apply(this, a);
  const start = performance.now();
  const done = () => m.pool.push([start, performance.now()]);
  if (typeof a[0] === "function") {
    const cb = a[0] as (...r: unknown[]) => unknown;
    return connect.call(this, (...r: unknown[]) => { done(); return cb(...r); });
  }
  const out = connect.apply(this, a) as Promise<unknown>;
  out.then(done, done);
  return out;
};

/** Total length of the union of `intervals`. */
function covered(intervals: Interval[]): number {
  const sorted = [...intervals].sort((x, y) => x[0] - y[0]);
  if (!sorted.length) return 0;
  let total = 0, [from, to] = sorted[0];
  for (const [s, e] of sorted) {
    if (s > to) { total += to - from; from = s; to = e; } else if (e > to) to = e;
  }
  return total + (to - from);
}

const stripe = new FakeStripe();
// Every log line is still built (engine work); only error lines are written, to stderr, so the run's log shows every failure.
setLogSink((line, level) => { if (level === "error") process.stderr.write(`${line}\n`); });
const { db } = createDb(url, poolMax);
// Only the storefront cache switches come from the bench's environment, so ARCHWAY_STOREFRONT_CACHE=1 runs measure the cache; nothing else leaks in.
const env = Object.fromEntries((["ARCHWAY_STOREFRONT_CACHE", "ARCHWAY_STOREFRONT_CACHE_DOMAINS"] as const).flatMap((name) => (process.env[name] === undefined ? [] : [[name, process.env[name]]])));
const app = await createShopApp(db, { env, forShop(_orgId, checkout) { checkout.stripe = stripe; checkout.webhookSecret = () => WEBHOOK_SECRET; } });

let lastTrace: Meter["trace"] = [];
let eluMark = performance.eventLoopUtilization();
const outer = new Hono();
outer.get("/__bench/mark", (c) => {
  const elu = performance.eventLoopUtilization(eluMark);
  eluMark = performance.eventLoopUtilization();
  return c.json({ elu: elu.utilization, cpu: process.cpuUsage(), rssMb: Math.round(process.memoryUsage().rss / 2 ** 20), at: performance.now() });
});
outer.get("/__bench/trace", () => new Response(JSON.stringify(lastTrace, (_k, v) => (typeof v === "bigint" ? v.toString() : v)), { headers: { "content-type": "application/json" } }));
outer.all("*", async (c) => {
  const m: Meter = { statements: 0, db: [], pool: [], trace: c.req.header("x-bench-trace") ? [] : undefined };
  const start = performance.now();
  const res = await meters.run(m, () => app.fetch(c.req.raw, c.env));
  const ms = performance.now() - start;
  const dbMs = covered(m.db);
  const outside = covered([...m.db, ...m.pool]);
  const out = new Response(res.body, res);
  out.headers.set("x-bench-ms", ms.toFixed(3));
  out.headers.set("x-bench-db-ms", dbMs.toFixed(3));
  out.headers.set("x-bench-pool-ms", (outside - dbMs).toFixed(3));
  out.headers.set("x-bench-engine-ms", (ms - outside).toFixed(3));
  out.headers.set("x-bench-statements", String(m.statements));
  if (m.trace) lastTrace = m.trace;
  return out;
});
serve({ fetch: outer.fetch, port, hostname: "127.0.0.1" }, () => console.log(`order-path bench server on http://127.0.0.1:${port}, pool ${poolMax}`));
// A clean exit on a signal, so `node --cpu-prof` writes its profile.
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => process.exit(0));
