// The runner applies 0724-0729 to a database at 0723 while eight sessions write as the shop does (the order FOR UPDATE, a line, an edit, the
// order, then commit): no deadlock, in four tries (TAXREC5 F4). Databases are named after DATABASE_URL's.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { after, before, test } from "node:test";
import pg from "pg";
import { loadMigrations, migrate } from "./migrate.ts";

const base = process.env.DATABASE_URL;
if (!base) throw new Error("Set DATABASE_URL (e.g. postgres://postgres:dev@127.0.0.1:5432/commerce_dev)");
const at = (database: string) => { const u = new URL(base); u.pathname = `/${database}`; return u.toString(); };
const prefix = `${new URL(base).pathname.slice(1)}_wr_${process.pid}`;
const all = loadMigrations(new URL("../../db/", import.meta.url));
const WRITERS = 8;
const TRIES = 4;
const org = randomUUID();
const orders = Array.from({ length: WRITERS }, () => ({ id: randomUUID(), line: randomUUID(), edit: randomUUID() }));

let admin: pg.Client;
const made: string[] = [];
async function connect(name: string) {
  const c = new pg.Client({ connectionString: at(name) });
  await c.connect();
  c.on("notice", () => {});
  return c;
}

before(async () => {
  admin = new pg.Client({ connectionString: at("postgres") });
  await admin.connect();
  made.push(`${prefix}_0723`);
  await admin.query(`create database "${prefix}_0723"`);
  const c = await connect(`${prefix}_0723`);
  await migrate(c, all.filter((m) => m.name < "0724"));
  await c.query("insert into base.orgs (id, name) values ($1, 'writers')", [org]);
  for (const [i, o] of orders.entries()) {
    await c.query(
      `insert into base.cm__orders (org_id, id, legacy_id, number, currency, subtotal_minor, total_minor, stripe_amount_total_minor, financial_status,
         stripe_checkout_session_id, placed_at) values ($1, $2, $3, $4, 'USD', 1000, 1000, 1000, 'paid', $5, now())`,
      [org, o.id, 1000 + i, 1000 + i, `cs_${o.id}`],
    );
    await c.query(
      `insert into base.cm__order_lines (org_id, id, order_id, product_title, variant_title, quantity, unit_price_minor)
         values ($1, $2, $3, 'Mug', 'Blue', 1, 1000)`,
      [org, o.line, o.id],
    );
    await c.query(
      "insert into base.cm__order_edits (org_id, id, order_id, actor, changes, price_difference_minor) values ($1, $2, $3, 'staff', '[]', 0)",
      [org, o.edit, o.id],
    );
  }
  await c.end();
});
after(async () => {
  for (const name of made) await admin.query(`drop database if exists "${name}" with (force)`);
  await admin.end();
});

type Stats = { transactions: number; deadlocks: number; longestMs: number };
async function write(name: string, o: (typeof orders)[number], stop: { done: boolean }, stats: Stats) {
  const c = await connect(name);
  try {
    while (!stop.done) {
      const t = performance.now();
      try {
        await c.query("begin");
        await c.query("select 1 from base.cm__orders where org_id = $1 and id = $2 for update", [org, o.id]);
        await c.query("update base.cm__order_lines set edited_quantity = edited_quantity where org_id = $1 and id = $2", [org, o.line]);
        await c.query("update base.cm__order_edits set actor = actor where org_id = $1 and id = $2", [org, o.edit]);
        await c.query("update base.cm__orders set financial_status = financial_status where org_id = $1 and id = $2", [org, o.id]);
        await c.query("commit");
        stats.transactions++;
      } catch (e) {
        await c.query("rollback");
        if ((e as { code?: string }).code !== "40P01") throw e;
        stats.deadlocks++;
      }
      stats.longestMs = Math.max(stats.longestMs, performance.now() - t);
    }
  } finally {
    await c.end();
  }
}

test("0724-0729 run beside eight writers that lock order, line, edit, order: no deadlock in four tries", async (t) => {
  const chain = all.filter((m) => m.name < "0730");
  const stats: Stats = { transactions: 0, deadlocks: 0, longestMs: 0 };
  const runnerDeadlocks: string[] = [];
  for (let i = 1; i <= TRIES; i++) {
    const name = `${prefix}_${i}`;
    made.push(name);
    await admin.query(`create database "${name}" template "${prefix}_0723"`);
    const stop = { done: false };
    const writers = Promise.all(orders.map((o) => write(name, o, stop, stats)));
    const runner = await connect(name);
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await migrate(runner, chain);
    } catch (e) {
      if (!/deadlock/.test(`${(e as Error).message} ${(e as Error).cause ?? ""}`)) throw e;
      runnerDeadlocks.push(`try ${i}: ${(e as Error).message}`);
    } finally {
      stop.done = true;
      await writers;
      await runner.end();
    }
  }
  t.diagnostic(`writer transactions ${stats.transactions}, writer deadlocks ${stats.deadlocks}, longest writer wait ${Math.round(stats.longestMs)} ms`);
  assert.deepEqual({ runnerDeadlocks, writerDeadlocks: stats.deadlocks }, { runnerDeadlocks: [], writerDeadlocks: 0 });
});
