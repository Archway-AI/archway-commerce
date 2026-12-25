import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { createDb } from "../db/client.ts";
import { makeAppRole } from "../db/rls-test-support.ts";
import { beginCheckout, deliver, FakeStripe, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";

type Plan = {
  "Node Type": string;
  "Relation Name"?: string;
  "CTE Name"?: string;
  "Subplan Name"?: string;
  "Index Cond"?: string;
  "Actual Loops"?: number;
  Plans?: Plan[];
};

function allPlans(plan: Plan): Plan[] {
  return [plan, ...(plan.Plans ?? []).flatMap(allPlans)];
}

function inventoryScans(plan: Plan): Plan[] {
  const children = (plan.Plans ?? []).flatMap(inventoryScans);
  return plan["Relation Name"] === "cm__inventory_levels" && plan["Node Type"] !== "ModifyTable" ? [plan, ...children] : children;
}

test("small carts lock and update stock by index under both owner and forced RLS", async (t) => {
  const admin = await testDatabase("stockplan");
  // The restricted suite routes app calls on admin.db to its own restricted login.
  const owner = createDb(admin.url);
  t.after(() => owner.pool.end());
  const { roleDb: app } = await makeAppRole(t, admin, { grantAll: true, max: 5 });
  const shop = await seedShop(admin.db, { stockA: 50, stockB: 50 });
  const { orgId, locationId } = shop;
  const seeded = await admin.pool.query(`
    with added as (
      insert into base.cm__variants (org_id, id, legacy_id, product_id, title, position, price_minor, currency)
      select org_id, uuidv7(), n, product_id, 'Size ' || n, n, 1000, 'CAD'
      from base.cm__variants cross join generate_series(13, 2510) n where org_id = $1 and legacy_id = 11
      returning org_id, id
    )
    insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand)
    select org_id, id, $2, 50 from added`, [orgId, locationId]);
  assert.equal(seeded.rowCount, 2498);
  await admin.pool.query("analyze base.cm__inventory_levels");

  // Explain the actual wire statement before it runs, in its own tenant-bound transaction context.
  // Undo EXPLAIN ANALYZE's writes before letting checkout execute the statement normally.
  const send = pg.Client.prototype.query;
  const plans: { label: string; plan: Plan }[] = [];
  const modes = process.env.ARCHWAY_PG_PREPARED === "1" ? ["generic_plan", "analyze, buffers"] : ["analyze, buffers"];
  let scenario = "";
  let restricted = false;
  t.mock.method(pg.Client.prototype, "query", function (this: pg.Client, ...args: unknown[]) {
    const run = () => Reflect.apply(send, this, args);
    const query = args[0] as pg.QueryConfig;
    const match = query.text?.match(/^\s*with\b[\s\S]*?\bstock_locks as materialized \([\s\S]*?\),\s*(locked|ordered) as materialized/i);
    if (!match || !query.text.includes("cm__inventory_levels")) return run();
    const values = query.values ?? args[1] as unknown[];
    const label = `${scenario} ${match[1]}`;
    const execute = send.bind(this);
    return (async () => {
      const { rows } = await execute(`
        select relforcerowsecurity as forced, row_security_active(oid) as active
        from pg_class where oid = 'base.cm__inventory_levels'::regclass`);
      assert.deepEqual(rows, [{ forced: true, active: restricted }], label);
      for (const mode of modes) {
        await execute("savepoint stock_plan");
        const result = await execute(`explain (${mode}, format json) ${query.text}`, mode === "generic_plan" ? [] : values);
        await execute("rollback to savepoint stock_plan");
        await execute("release savepoint stock_plan");
        const report = result.rows[0]["QUERY PLAN"][0];
        if (process.env.SQL_PROFILE === "1") console.log("STOCK", JSON.stringify({ label, mode, report }));
        plans.push({ label, plan: report.Plan });
      }
      return run();
    })();
  });

  for (const [role, db] of [["owner", owner.db], ["restricted", app.db]] as const) {
    restricted = role === "restricted";
    const stripe = new FakeStripe();
    const routes = testApp(db, fakeDeps(stripe));
    for (const count of [1, 2, 3]) {
      scenario = `${role} ${count}`;
      const first = plans.length;
      const lines = [shop.A, shop.B, { gid: "gid://shopify/ProductVariant/13" }].slice(0, count)
        .map((variant, i) => ({ variant, quantity: i + 1 }));
      const { checkout, sessionId } = await beginCheckout(routes, shop, stripe, lines);
      const session = sessionObject({ orgId, checkoutId: checkout.id, sessionId, amountTotal: Number(checkout.totalMinor), paymentIntent: `pi_${role}_${count}` });
      assert.equal((await deliver(routes, orgId, stripeEvent("checkout.session.completed", session))).status, 200);
      assert.deepEqual(plans.slice(first).map(p => p.label), ["locked", "ordered"].flatMap(name => modes.map(() => `${scenario} ${name}`)));
    }
  }
  for (const { label, plan } of plans) {
    const stockLockCte = (plan.Plans ?? []).find(p => p["Subplan Name"] === "CTE stock_locks");
    assert.ok(stockLockCte, `${label}: advisory lock must live in top-level CTE stock_locks`);
    const lockRows = allPlans(plan).find(p => p["Node Type"] === "LockRows");
    assert.ok(lockRows, `${label}: missing LockRows`);
    const lockRowsInitPlans = (lockRows.Plans ?? []).filter(p => (p["Subplan Name"] ?? "").startsWith("InitPlan "));
    assert.ok(
      lockRowsInitPlans.some(initPlan => allPlans(initPlan).some(p => p["Node Type"] === "CTE Scan" && p["CTE Name"] === "stock_locks")),
      `${label}: LockRows InitPlan must read materialized stock_locks CTE`,
    );
    assert.equal(
      lockRowsInitPlans.some(initPlan => allPlans(initPlan).some(p => p["Node Type"] === "Function Scan")),
      false,
      `${label}: LockRows InitPlan must not directly re-invoke advisory lock Function Scan`,
    );
    const scans = inventoryScans(plan);
    assert.equal(scans.length, 2, label);
    for (const scan of scans) {
      assert.match(scan["Node Type"], /^Index (Only )?Scan$/, label);
      assert.match(scan["Index Cond"] ?? "", /variant_id/, label);
      if (scan["Actual Loops"] !== undefined) assert.ok(scan["Actual Loops"] > 0, label);
    }
  }
});
