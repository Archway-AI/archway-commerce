// db/0605 and db/0606: what they leave behind, and how they take their locks. The runner (scripts/lib/migrate.ts) wraps each file in one transaction
// with lock_timeout 30s, so nothing here can be CONCURRENTLY: the long work is kept out of the transaction that holds the strong locks instead.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { runMigrationFile, splitStatements } from "../db/migration-sql.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

const file = (name: string) => readFileSync(new URL(`../../db/${name}`, import.meta.url), "utf8");
const code = (sql: string) => sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

describe("migration 0605 and 0606", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("mig"); });
  after(async () => { await w.done(); });

  test("a fulfilment order that is incomplete needs an active location, like the other states that wait", async () => {
    const [loc] = (await w.t.pool.query("insert into base.cm__locations (org_id, id, name, is_default, active) values ($1, gen_random_uuid(), 'Closed', false, false) returning id", [w.shop.orgId])).rows;
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    for (const status of ["open", "on_hold", "scheduled", "incomplete"]) {
      await assert.rejects(
        w.t.pool.query("insert into base.cm__fulfillment_orders (org_id, id, legacy_id, order_id, location_id, status) values ($1, gen_random_uuid(), (select max(legacy_id) + 1 from base.cm__fulfillment_orders), $2, $3, $4)", [w.shop.orgId, order.id, loc.id, status]),
        /Location is inactive/, status);
    }
  });

  test("the constraints 0605 adds to tables that may hold rows are NOT VALID there, and 0606 validates them on their own", async () => {
    const first = code(file("0605_fulfillment_depth.sql"));
    assert.doesNotMatch(first, /\bREINDEX\b/i, "no index is rebuilt inside the transaction that holds the other locks");
    const checks = [...first.matchAll(/ALTER TABLE base\.cm__fulfillment_orders[\s\S]*?;/gi)].map((m) => m[0]).join("\n");
    for (const constraint of ["cm__fulfillment_orders_status_check", "cm__fulfillment_orders_delivery_method_check"]) {
      assert.match(checks, new RegExp(`ADD CONSTRAINT ${constraint} CHECK \\([^;]*?\\) NOT VALID`, "i"), `${constraint} is added NOT VALID`);
      assert.match(code(file("0606_fulfillment_depth_validate.sql")), new RegExp(`VALIDATE CONSTRAINT ${constraint}`), `${constraint} is validated in 0606`);
    }
    const { rows } = await w.t.pool.query("select conname, convalidated from pg_constraint where conname in ('cm__fulfillment_orders_status_check','cm__fulfillment_orders_delivery_method_check')");
    assert.equal(rows.length, 2);
    assert.ok(rows.every((r) => r.convalidated), "all migrations applied: both are validated");
  });

  test("0605 back-fills nothing under its strong locks; 0607 back-fills alone, set-based, and restores what the orders shipped and have left", async () => {
    assert.doesNotMatch(code(file("0605_fulfillment_depth.sql")), /\bINSERT\s+INTO\b/i, "no data is copied while 0605 holds ACCESS EXCLUSIVE and SHARE ROW EXCLUSIVE locks");
    const fill = code(file("0607_fulfillment_order_lines_backfill.sql"));
    assert.doesNotMatch(fill, /\b(ALTER|CREATE|DROP|LOCK)\b/i, "the back-fill file takes no lock stronger than its INSERT needs");
    assert.match(fill, /^SET LOCAL lock_timeout = '5s';$/m, "the back-fill waits at most 5 seconds for a lock");
    const insert = file("0607_fulfillment_order_lines_backfill.sql").replace(/^SET LOCAL lock_timeout = '5s';$/m, "");
    const plan = (await w.t.pool.query(`EXPLAIN ${insert}`)).rows.map((r) => r["QUERY PLAN"]).join("\n");
    assert.doesNotMatch(plan, /SubPlan/, "no subquery runs once per order line");
    const checks = [...code(file("0605_fulfillment_depth.sql")).matchAll(/ADD CONSTRAINT (\w+) CHECK \(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)\s*(NOT VALID)?/g)];
    assert.ok(checks.length >= 3);
    for (const m of checks) assert.ok(m[3], `${m[1]} is added NOT VALID, without a scan under ACCESS EXCLUSIVE`);
    assert.match(code(file("0606_fulfillment_depth_validate.sql")), /VALIDATE CONSTRAINT cm__fulfillments_shipment_status_check/);
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }]);
    const [fo] = (await w.admin("GET", `/orders/${order.number}/fulfillment-orders`)).json.fulfillmentOrders;
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: fo.id, fulfillmentOrderLineItems: [{ id: fo.lineItems[0].orderLineId, quantity: 1 }] }] }, 201);
    const rows = async () => (await w.t.pool.query("select fulfillment_order_id, order_line_id, quantity from base.cm__fulfillment_order_lines where org_id = $1 and order_id = $2 order by 1, 2", [w.shop.orgId, order.id])).rows;
    const before = await rows();
    assert.deepEqual(before.map((r) => r.quantity), [3]);
    await w.t.pool.query("delete from base.cm__fulfillment_order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.t.pool.query(file("0607_fulfillment_order_lines_backfill.sql"));
    assert.deepEqual(await rows(), before, "the shipped unit and the two left are assigned to the order's fulfilment order again");
    await w.t.pool.query(file("0607_fulfillment_order_lines_backfill.sql"));
    assert.deepEqual(await rows(), before, "a second run changes nothing");
  });

  test("the customer timeline index on cm__outbox is built CONCURRENTLY in a file of its own", () => {
    assert.doesNotMatch(code(file("0613_customer_timeline.sql")), /CREATE\s+INDEX[^;]*ON\s+base\.cm__outbox/i, "0613 does not lock cm__outbox for writes");
    const own = file("0620_customer_timeline_index.sql");
    assert.match(own.split("\n")[0], /^-- migrate: no-transaction$/);
    const statements = splitStatements(own).map((x) => code(x).trim());
    assert.equal(statements.length, 4, "set the timeout, drop a half-built index, reset the timeout, build");
    assert.match(statements[0], /^SET lock_timeout = '5s';?$/);
    assert.match(statements[1], /^DO \$\$[\s\S]*NOT i\.indisvalid OR NOT i\.indisready[\s\S]*DROP INDEX base\.cm__outbox_customer_timeline_ix/);
    assert.match(statements[2], /^RESET lock_timeout;?$/, "the build waits for older transactions: no timeout can leave it half done");
    assert.match(statements[3], /^CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_customer_timeline_ix\s+ON base\.cm__outbox/);
  });

  test("a build that failed on a lock timeout leaves an INVALID index, and running the file again heals it", async () => {
    const own = file("0620_customer_timeline_index.sql");
    const state = async () => (await w.t.pool.query(`select i.indisvalid, i.indisready from pg_index i join pg_class c on c.oid = i.indexrelid join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'base' and c.relname = 'cm__outbox_customer_timeline_ix'`)).rows[0] as { indisvalid: boolean; indisready: boolean } | undefined;
    assert.deepEqual(await state(), { indisvalid: true, indisready: true }, "the migrations built it");
    await w.t.pool.query("drop index base.cm__outbox_customer_timeline_ix");
    // An open transaction that holds a write lock on cm__outbox: CREATE INDEX CONCURRENTLY waits for it, and a lock_timeout ends the wait with the index half built.
    const blocker = new pg.Client({ connectionString: w.t.url });
    const builder = new pg.Client({ connectionString: w.t.url });
    await Promise.all([blocker.connect(), builder.connect()]);
    try {
      await blocker.query("begin");
      await blocker.query("lock table base.cm__outbox in row exclusive mode");
      await builder.query("set lock_timeout = '500ms'");
      const build = splitStatements(own).map((x) => code(x).trim()).find((x) => x.startsWith("CREATE INDEX CONCURRENTLY"))!;
      await assert.rejects(builder.query(build), /lock timeout|canceling statement/i);
      const left = await state();
      assert.ok(left && (!left.indisvalid || !left.indisready), `the failed build leaves an unusable index: ${JSON.stringify(left)}`);
      // Why the old file never mended it: IF NOT EXISTS sees the name and builds nothing.
      await builder.query("reset lock_timeout");
      await blocker.query("rollback");
      await builder.query(build);
      assert.equal((await state())?.indisvalid, false, "the old single statement leaves it invalid for good");
    } finally {
      await blocker.query("rollback").catch(() => {});
      await Promise.all([blocker.end(), builder.end()]);
    }
    const runner = new pg.Client({ connectionString: w.t.url });
    await runner.connect();
    try {
      await runMigrationFile(runner, own);
      assert.deepEqual(await state(), { indisvalid: true, indisready: true }, "the file drops the half-built index and builds it whole");
      await runMigrationFile(runner, own);
      assert.deepEqual(await state(), { indisvalid: true, indisready: true }, "and a second run leaves a valid index alone");
    } finally { await runner.end(); }
  });
});
