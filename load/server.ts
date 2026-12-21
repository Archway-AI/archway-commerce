// The app under load: the real createApp on one port, with an in-process FakeStripe and the admin token, plus a statement counter.
// Usage: DATABASE_URL=postgres://.../commerce_l node load/server.ts   (port LOAD_PORT, default 4715)
// Every response carries `x-db-statements`: how many statements reached Postgres while that request ran. The number is exact only when
// requests run one at a time (load/run.ts probes that way); under concurrency it is a mixed count. GET /__load/stats gives the running totals.
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import pg from "pg";
import { createDb } from "../src/db/client.ts";
import { createApp, opsDepsFromEnv } from "../src/server.ts";
import { FakeStripe, fakeDeps } from "../src/checkout/test-support.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("Set DATABASE_URL (a database named commerce_l*)");
if (!/\/commerce_l[^/]*$/.test(new URL(url).pathname)) throw new Error("load/server.ts only runs against databases named commerce_l*");
const port = Number(process.env.LOAD_PORT ?? 4715);

let statements = 0;
let requests = 0;
const original = pg.Client.prototype.query as (...args: unknown[]) => unknown;
(pg.Client.prototype as unknown as { query: (...args: unknown[]) => unknown }).query = function (this: unknown, ...args: unknown[]) {
  statements++;
  return original.apply(this, args);
};

const { db } = createDb(url, Number(process.env.LOAD_POOL_MAX ?? 10));
const env = { ...process.env, ARCHWAY_ADMIN_TOKEN: process.env.ARCHWAY_ADMIN_TOKEN ?? "load-admin-token" };
const inner = await createApp(db, fakeDeps(new FakeStripe()), opsDepsFromEnv(env, db));
const app = new Hono();
app.get("/__load/stats", (c) => c.json({ statements, requests }));
app.all("*", async (c) => {
  const before = statements;
  requests++;
  const res = await inner.fetch(c.req.raw);
  const out = new Response(res.body, res);
  out.headers.set("x-db-statements", String(statements - before));
  return out;
});
serve({ fetch: app.fetch, port, hostname: "127.0.0.1" }, () => console.log(`load server on http://127.0.0.1:${port}`));
