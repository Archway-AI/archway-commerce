import assert from "node:assert/strict";
import { test } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { beginCheckout, deliver, FakeStripe, fakeDeps, seedShop, sessionObject, stripeEvent, testApp } from "./test-support.ts";

type Plan = { "Relation Name"?: string; "Actual Loops": number; Plans?: Plan[] };

function scans(plan: Plan, relation: string): number {
  const loops = plan["Relation Name"] === relation ? plan["Actual Loops"] : 0;
  return loops + (plan.Plans ?? []).reduce((sum, child) => sum + scans(child, relation), 0);
}

test("a generic prior-payment plan checks only other orders on the same cart", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "previous");
  await admin.pool.query("alter table base.cm__orders set (autovacuum_enabled = false)");
  await admin.pool.query("alter table base.cm__checkouts set (autovacuum_enabled = false)");
  const shop = await seedShop(admin.db, { stockA: 40 });
  const stripe = new FakeStripe();
  const reads: { query: string; values: unknown[] }[] = [];
  const db = drizzle(app.pool, { logger: {
    logQuery(query, values) {
      if (query.includes('as "priorCharge"')) reads.push({ query, values });
    },
  } });
  const routes = testApp(db, fakeDeps(stripe));

  // A growing shop before its first ANALYZE. Each cart has one checkout and no earlier order.
  for (let i = 0; i < 24; i++) {
    const { checkout, sessionId } = await beginCheckout(routes, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
    const session = sessionObject({ orgId: shop.orgId, checkoutId: checkout.id, sessionId,
      amountTotal: Number(checkout.totalMinor), paymentIntent: `pi_prior_${i}` });
    const reply = await deliver(routes, shop.orgId, stripeEvent("checkout.session.completed", session));
    assert.equal(reply.status, 200);
  }
  assert.equal(reads.length, 24);
  const { query, values } = reads[0];
  const other = await seedShop(admin.db);
  const client = await app.pool.connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.org_id', $1, true)", [shop.orgId]);
    const paid = await client.query<{ checkout_id: string; number: number }>(
      "select checkout_id, number from base.cm__orders where financial_status = 'paid' order by number");
    assert.equal(paid.rows.length, 24);
    const [first, second, third] = paid.rows;
    assert.equal(first.checkout_id, values[2]);
    const fresh = await client.query(`select reltuples, row_security_active(oid) as active from pg_class
      where oid in ('base.cm__orders'::regclass, 'base.cm__checkouts'::regclass)`);
    assert.deepEqual(fresh.rows, [{ reltuples: -1, active: true }, { reltuples: -1, active: true }]);

    await client.query("set local plan_cache_mode = force_generic_plan");
    await client.query("prepare previous_payment as " + query);
    const args = values.map(v => {
      if (v === null) return "null";
      assert(typeof v === "string");
      return client.escapeLiteral(v);
    }).join(", ");
    const result = await client.query(`explain (analyze, format json) execute previous_payment(${args})`);
    const plan: Plan = result.rows[0]["QUERY PLAN"][0].Plan;
    assert.equal(scans(plan, "cm__checkouts"), 1, `checkout scans for one cart: ${scans(plan, "cm__checkouts")}`);
    assert.equal(scans(plan, "cm__orders"), 0, "a cart without siblings needs no order probe");

    // Reuse the same generic plan with three completed checkouts on the first cart.
    const previous = async () => (await client.query(`execute previous_payment(${args})`)).rows[0].previous;
    assert.equal(await previous(), null);
    await client.query("update base.cm__checkouts set cart_id = $1 where id in ($2, $3)",
      [values[1], second.checkout_id, third.checkout_id]);
    assert.deepEqual(await previous(), { number: second.number, financialStatus: "paid" });
    await client.query("update base.cm__orders set status = 'cancelled' where checkout_id = $1", [second.checkout_id]);
    assert.deepEqual(await previous(), { number: third.number, financialStatus: "paid" });
    await client.query("select set_config('app.org_id', $1, true)", [other.orgId]);
    assert.equal(await previous(), null);
  } finally {
    try {
      await client.query("rollback");
    } finally {
      client.release(true);
    }
  }
});
