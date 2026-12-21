// Bench server for L15: the real app (src/server.ts createApp) with a query counter around pg, served by the same
// @hono/node-server the product uses. No product code changes: the counter wraps pg.Client.prototype.query, which
// every pool query and every transaction statement goes through.
// Run: DATABASE_URL=... PORT=4620 ARCHWAY_PUBLIC_URL=http://127.0.0.1:4620 node scripts/bench/server.ts
// Extra routes (bench only): GET /__bench/reset, GET /__bench/stats -> { count, dbMs, statements: [{text, ms}] }
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import pg from "pg";
import { createDb } from "../../src/db/client.ts";
import { createShopApp } from "../../src/server.ts";

const stats = { count: 0, dbMs: 0, statements: [] as { text: string; ms: number }[] };
const textOf = (arg: unknown): string => (typeof arg === "string" ? arg : ((arg as { text?: string } | undefined)?.text ?? "?"));

const original = pg.Client.prototype.query as (...args: unknown[]) => unknown;
(pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }).query = function (this: unknown, ...args: unknown[]) {
  const start = performance.now();
  const text = textOf(args[0]);
  const done = () => {
    const ms = performance.now() - start;
    stats.count++;
    stats.dbMs += ms;
    if (stats.statements.length < 2000) stats.statements.push({ text, ms });
  };
  const last = args[args.length - 1];
  if (typeof last === "function") {
    args[args.length - 1] = (...cb: unknown[]) => { done(); return (last as (...a: unknown[]) => unknown)(...cb); };
    return original.apply(this, args);
  }
  const result = original.apply(this, args) as { then?: (a: () => void, b: () => void) => unknown };
  if (result && typeof result.then === "function") result.then(done, done);
  return result;
};

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL");
const { db } = createDb(url, Number(process.env.DATABASE_POOL_MAX ?? 10));
const app = await createShopApp(db);

const outer = new Hono();
outer.get("/__bench/reset", (c) => { stats.count = 0; stats.dbMs = 0; stats.statements = []; return c.json({ ok: true }); });
outer.get("/__bench/stats", (c) => c.json(stats));
outer.all("*", (c) => app.fetch(c.req.raw));

const port = Number(process.env.PORT ?? 4620);
serve({ fetch: outer.fetch, port, hostname: "127.0.0.1" }, (info) => console.error(`bench server on http://127.0.0.1:${info.port}`));
