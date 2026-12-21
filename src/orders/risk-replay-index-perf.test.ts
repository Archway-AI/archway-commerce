import assert from "node:assert/strict";
import { test } from "node:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { FakeStripe, seedShop } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import "../events/shopify/orders.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { drainStripeEvents } from "../ops/stripe-replay-worker.ts";
import { assessOrder } from "./risk.ts";

type Plan = { "Node Type": string; "Index Name"?: string; "Relation Name"?: string; Plans?: Plan[] };
function nodes(plan: Plan): Plan[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

test("risk and replay use selective indexes and order rendering never counts orders", async t => {
  const { admin, app } = await restrictedTestDatabase(t, "risk_replay");
  const { orgId } = await seedShop(admin.db);
  const { pool } = admin;
  const rls = await pool.query(`select relrowsecurity and relforcerowsecurity as forced from pg_class
    where oid in ('base.cm__orders'::regclass, 'base.cm__provider_events'::regclass)`);
  assert.deepEqual(rls.rows, [{ forced: true }, { forced: true }]);

  await pool.query(`insert into base.cm__customers (org_id,id,legacy_id,email)
    select $1,gen_random_uuid(),i,'buyer'||i||'@example.test' from generate_series(1,2000) i`, [orgId]);
  await pool.query(`insert into base.cm__orders (org_id,id,legacy_id,number,email,customer_id,currency,subtotal_minor,
      total_minor,stripe_amount_total_minor,captured_minor,financial_status,stripe_checkout_session_id,placed_at)
    select org_id,gen_random_uuid(),i,1000+i,email,id,'USD',100,100,100,100,'paid','cs_'||i,now()-interval '1 second'*(4000-i)
    from base.cm__customers cross join generate_series(1,4000) i
    where org_id=$1 and legacy_id=1+(i-1)%2000`, [orgId]);
  await pool.query(`insert into base.cm__provider_events (org_id,provider,event_id,type,payload,processed_at)
    select $1,'stripe','evt_'||i,'charge.succeeded','{}',case when i<=4000 then now() end from generate_series(1,4002) i`, [orgId]);
  // Keep the worker at the probe and lease claim without processing either pending event.
  await pool.query(`insert into base.cm__shop_cron_schedule (org_id,job,attempted_at) values ($1,'stripe-replay-lease',now())`, [orgId]);
  await pool.query("analyze base.cm__orders, base.cm__provider_events");
  const { rows: [last] } = await pool.query("select id from base.cm__orders where org_id=$1 and number=5000", [orgId]);

  for (const role of [admin, app]) await withOrg(orgId, async () => {
    const statements: { query: string; values: unknown[] }[] = [];
    const db = drizzle(role.pool, { logger: {
      logQuery(query, values) { statements.push({ query, values }); },
    } });
    async function checkPlan(pattern: RegExp, table: string, indexes: string[]) {
      const statement = statements.find(s => pattern.test(s.query));
      assert.ok(statement, String(pattern));
      const result = await role.pool.query("explain (analyze, buffers, format json) " + statement.query, statement.values);
      const plan = nodes(result.rows[0]["QUERY PLAN"][0].Plan);
      for (const index of indexes) assert.ok(plan.some(n => n["Index Name"] === index), index);
      assert.ok(!plan.some(n => n["Relation Name"] === table && n["Node Type"] === "Seq Scan"), table);
    }

    await db.transaction(tx => assessOrder(tx, orgId, last.id, new Date()));
    await checkPlan(/emailOrders24h/, "cm__orders", ["cm__orders_org_email_placed_ix", "cm__orders_org_customer_placed_ix"]);
    assert.ok((await drainStripeEvents(db, { stripe: new FakeStripe() }, orgId)).busy);
    await checkPlan(/select 1 from base\.cm__provider_events/i, "cm__provider_events", ["cm__provider_events_org_unprocessed_ix"]);

    statements.length = 0;
    for (const number of [1, 4000]) {
      const body = await renderPayload({ db, orgId, topic: "orders/create", shopDomain: "shop.example.test",
        metafieldNamespaces: [], at: new Date() }, { id: String(number) }) as { number: number; order_number: number };
      assert.equal(body.number, number);
      assert.equal(body.order_number, 1000 + number);
    }
    assert.ok(statements.some(s => s.query.includes("cm__orders")));
    assert.deepEqual(statements.filter(s => /count\s*\(/i.test(s.query) && s.query.includes("cm__orders")), []);
  });
});
