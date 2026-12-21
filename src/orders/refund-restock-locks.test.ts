// Two line refunds on two orders that CANCEL and RETURN the same two variants the other way round. Each takes stock locks for both kinds of
// movement; with one lock order for both kinds neither waits on the other in a cycle. A test-only trigger slows each refund stock movement so the two
// refunds overlap on every run.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { checkInvariants } from "../checkout/invariants.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";

let world: OrderWorld;
before(async () => {
  world = await orderWorld("restock_locks", { stockA: 20 });
  await world.t.pool.query(`create function base.test_slow_restock() returns trigger language plpgsql as $$ begin perform pg_sleep(0.4); return new; end $$;
    create trigger test_slow_restock before insert on base.cm__inventory_adjustments for each row when (new.ref_type = 'refund_line') execute function base.test_slow_restock();`);
});
after(async () => { await settleBackgroundEmails(); if (world) await world.done(); });

/** An order of one X and one Y with only `shipped` fulfilled: the other line can be CANCEL-restocked, the shipped one RETURN-restocked. */
async function crossed(x: { id: string }, shipped: "X" | "Y") {
  const { A, B } = world.shop;
  const order = await world.place([{ variant: A, quantity: 1 }, { variant: B, quantity: 1 }]);
  const lines = (await world.t.pool.query("select id, variant_id from base.cm__order_lines where org_id = $1 and order_id = $2", [world.shop.orgId, order.id])).rows;
  const lineX = lines.find((l) => l.variant_id === x.id)!.id;
  const lineY = lines.find((l) => l.variant_id !== x.id)!.id;
  const ship = shipped === "X" ? lineX : lineY;
  await world.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: ship, quantity: 1 }] }, 201);
  const keep = shipped === "X" ? lineY : lineX;
  return { order, refund: { refundLineItems: [{ lineItemId: keep, quantity: 1, restockType: "CANCEL" }, { lineItemId: ship, quantity: 1, restockType: "RETURN" }] } };
}

test("a refund that cancels X and returns Y runs beside one that cancels Y and returns X", async () => {
  const first = await crossed(world.shop.A, "Y");
  const second = await crossed(world.shop.A, "X");
  const deadlocks = async () => Number((await world.t.pool.query("select deadlocks from pg_stat_database where datname = current_database()")).rows[0].deadlocks);
  const before = await deadlocks();
  const results = await Promise.all([first, second].map((o) => world.admin("POST", `/orders/${o.order.number}/refunds`, o.refund)));
  await world.t.pool.query("select pg_stat_clear_snapshot()");
  assert.equal(await deadlocks(), before, "Postgres saw no deadlock");
  assert.deepEqual(results.map((r) => r.status), [201, 201], JSON.stringify(results.map((r) => r.json)));
  const restocked = (await world.t.pool.query("select restocked from base.cm__refund_plans where org_id = $1", [world.shop.orgId])).rows;
  assert.deepEqual(restocked.map((r) => r.restocked), [true, true]);
  assert.deepEqual(await checkInvariants(world.t.pool), []);
});
