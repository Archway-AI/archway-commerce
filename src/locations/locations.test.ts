import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { seedShop } from "../checkout/test-support.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

describe("merchant locations", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("loc"); });
  after(async () => { await w.done(); });

  const create = async () => (await w.ok("POST", "/locations", {
    name: "Store", address: { countryCode: "CA", city: "Ottawa" }, fulfillsOnlineOrders: false,
  }, 201)).location;

  test("add, edit and deactivate preserve the address and publish each change", async () => {
    const loc = await create();
    assert.equal(loc.fulfillsOnlineOrders, false);
    const { location } = await w.ok("PATCH", `/locations/${loc.id}`, { name: "East", address: { zip: "K1A 0B1" } });
    assert.deepEqual(location.address, { countryCode: "CA", city: "Ottawa", zip: "K1A 0B1" });
    assert.equal((await w.ok("POST", `/locations/${loc.id}/deactivate`, {})).location.active, false);
    assert.equal((await w.admin("GET", `/locations/${loc.id}`)).json.location.name, "East");
    for (const topic of ["locations/create", "locations/update", "locations/deactivate"]) {
      assert.ok((await w.events(topic)).some(row => row.id === loc.id));
    }
    const bad = await w.admin("POST", "/locations", { name: "Invalid", address: { zip: "10001" } });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json.userErrors[0].field, ["address", "countryCode"]);
  });

  test("stock at a retail-only location cannot sell online or be deactivated", async () => {
    const loc = await create();
    await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1,$2,$3,17)", [w.shop.orgId, w.shop.A.id, loc.id]);
    const sellable = async () => Number((await w.t.pool.query("select base.cm__variant_sellable($1,$2) n", [w.shop.orgId, w.shop.A.id])).rows[0].n);
    assert.equal(await sellable(), 5);
    await w.ok("PATCH", `/locations/${loc.id}`, { fulfillsOnlineOrders: true });
    assert.equal(await sellable(), 22);
    const blocked = await w.admin("POST", `/locations/${loc.id}/deactivate`, {});
    assert.equal(blocked.status, 409);
    assert.ok(blocked.json.userErrors[0].message);
  });

  test("location metafields use the same shop-scoped custom data as the admin", async () => {
    const location = await create();
    const field = { namespace: "custom", key: "door", type: "single_line_text_field", value: "Bay 1" };
    await w.ok("PATCH", `/locations/${location.id}`, { metafields: [field] });
    const query = `/metafields?ownerType=LOCATION&ownerId=${location.id}`;
    assert.equal((await w.admin("GET", query)).json.metafields[0].value, "Bay 1");
    await w.ok("PUT", "/metafields", { metafields: [{ ...field, ownerType: "LOCATION", ownerId: location.id, value: "Bay 2" }] });
    assert.equal((await w.events("locations/update")).filter(row => row.id === location.id).length, 2);
    const foreign = await seedShop(w.db);
    assert.equal((await w.admin("PATCH", `/locations/${foreign.locationId}`, { name: "Wrong shop" })).status, 404);
  });

  test("receiving stock and deactivating the same location cannot both succeed", async () => {
    const loc = await create();
    const [received, closed] = await Promise.all([
      w.admin("POST", "/inventory/adjustments", { name: "on_hand", reason: "received", changes: [{ locationId: loc.id, inventoryItemId: w.shop.B.id, delta: 3 }] }),
      w.admin("POST", `/locations/${loc.id}/deactivate`, {}),
    ]);
    assert.deepEqual([received.status, closed.status].sort(), [200, 409]);
    const [result] = (await w.t.pool.query(`select l.active, coalesce(i.on_hand,0) as stock
      from base.cm__locations l left join base.cm__inventory_levels i on i.org_id=l.org_id and i.location_id=l.id
      where l.org_id=$1 and l.id=$2`, [w.shop.orgId, loc.id])).rows;
    assert.deepEqual([result.active, result.stock], closed.status === 200 ? [false, 0] : [true, 3]);
  });

  test("an open fulfilment order prevents deactivation even without stock", async () => {
    const loc = await create();
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await w.t.pool.query("insert into base.cm__fulfillment_orders (org_id,id,order_id,legacy_id,location_id) values ($1,gen_random_uuid(),$2,960098,$3)", [w.shop.orgId, order.id, loc.id]);
    assert.equal((await w.admin("POST", `/locations/${loc.id}/deactivate`, {})).status, 409);
  });
});
