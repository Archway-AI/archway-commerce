import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { seedShop } from "../checkout/test-support.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

describe("settings list pages", () => {
  let w: OrderWorld;
  let otherOrg: string;
  before(async () => {
    w = await orderWorld("settingpage");
    otherOrg = (await seedShop(w.db)).orgId;
  });
  after(async () => { await w.done(); });

  test("each next cursor stays in the selected shop for both locations and markets", async () => {
    for (const orgId of [w.shop.orgId, otherOrg]) {
      const name = orgId === otherOrg ? "Foreign" : "Local";
      await w.t.pool.query(`insert into base.cm__locations (org_id,id,name)
        select $1, ('10000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid, $2::text || n
        from generate_series(1,3) n`, [orgId, name]);
      await w.t.pool.query(`insert into base.cm__markets (org_id,id,legacy_id,handle,name,currency)
        select $1, ('10000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid, n, 'market-' || n, $2::text || n, 'CAD'
        from generate_series(1,3) n`, [orgId, name]);
    }
    for (const resource of ["locations", "markets"]) {
      const first = await w.ok("GET", `/${resource}?first=2&after=10000000-0000-4000-8000-000000000000`, undefined);
      assert.deepEqual(first[resource].map((row: { name: string }) => row.name), ["Local1", "Local2"]);
      assert.deepEqual(first.pageInfo, { hasNextPage: true, nextCursor: "10000000-0000-4000-8000-000000000002" });
      const next = await w.ok("GET", `/${resource}?first=2&after=${first.pageInfo.nextCursor}`, undefined);
      assert.deepEqual(next[resource].map((row: { name: string }) => row.name), ["Local3"]);
      assert.deepEqual(next.pageInfo, { hasNextPage: false, nextCursor: null });
      assert.equal((await w.admin("GET", `/${resource}?first=101`)).status, 400);
    }
  });

  test("a deep page stays bounded with over 70,000 locations and markets", async () => {
    await w.t.pool.query(`insert into base.cm__locations (org_id,id,name)
      select $1, ('20000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid, 'Warehouse ' || n
      from generate_series(1,70003) n`, [w.shop.orgId]);
    await w.t.pool.query(`insert into base.cm__markets (org_id,id,legacy_id,handle,name,currency)
      select $1, ('20000000-0000-4000-8000-' || lpad(n::text,12,'0'))::uuid, 100000 + n, 'region-' || n, 'Region ' || n, 'CAD'
      from generate_series(1,70003) n`, [w.shop.orgId]);
    for (const [resource, label] of [["locations", "Warehouse"], ["markets", "Region"]]) {
      const page = await w.ok("GET", `/${resource}?first=2&after=20000000-0000-4000-8000-000000070000`, undefined);
      assert.deepEqual(page[resource].map((row: { name: string }) => row.name), [`${label} 70001`, `${label} 70002`]);
      assert.equal(page.pageInfo.nextCursor, "20000000-0000-4000-8000-000000070002");
    }
  });
});
