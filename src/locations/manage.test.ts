// Managing locations on a real Postgres through the real admin routes: activate, make default, deactivate with the stock moved to another
// location, the list's stock fields and the rule that some active location must keep fulfilling online orders.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { world } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { seedShop } from "../checkout/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { ACTIONS } from "../governance/actions.ts";
import { buildExecutors } from "../governance/executors.ts";
import { DEFAULT_RULES } from "../governance/policy.ts";
import { setLogSink } from "../ops/log.ts";

describe("location management", () => {
  let w: World;
  let restoreLog: () => void;
  let seq = 0;
  const create = async (over: Record<string, unknown> = {}) =>
    (await w.api("POST", "/locations", { name: `Place ${++seq}`, address: { countryCode: "CA" }, ...over })).body.location as { id: string; name: string };
  const adjust = (itemId: string, locationId: string, delta: number, name = "on_hand") =>
    w.api("POST", "/inventory/adjustments", { reason: "received", name, changes: [{ delta, inventoryItemId: itemId, locationId }] });
  const move = (itemId: string, locationId: string, quantity: number, to: string) => w.api("POST", "/inventory/moves", {
    reason: "damaged", changes: [{ quantity, from: { locationId, inventoryItemId: itemId, name: "available" }, to: { locationId, inventoryItemId: itemId, name: to } }],
  });
  const deactivate = (id: string, body: Record<string, unknown> = {}) => w.api("POST", `/locations/${id}/deactivate`, body);
  const row = async (id: string) => (await w.api("GET", "/locations")).body.locations.find((l: { id: string }) => l.id === id);
  const code = (res: { body: any }) => res.body.userErrors?.[0]?.code;
  const defaults = async () => (await w.t.pool.query("select id from base.cm__locations where org_id = $1 and is_default", [w.shop.orgId])).rows.map((r) => r.id);

  before(async () => { restoreLog = setLogSink(() => {}); w = await world("locm"); });
  after(async () => { await w.t.drop(); restoreLog(); });

  test("the new actions are registered, move no money and have an executor", () => {
    const executors = buildExecutors({});
    for (const name of ["cm.location.activate", "cm.location.set_default"] as const) {
      assert.equal(ACTIONS[name].movesMoney, false, name);
      assert.ok(DEFAULT_RULES[name], name);
      assert.equal(typeof executors[name], "function", name);
    }
    assert.deepEqual([DEFAULT_RULES["cm.location.activate"].level, DEFAULT_RULES["cm.location.set_default"].level], [2, 1]);
  });

  test("deactivate then activate round-trips, and activating an active location changes nothing", async () => {
    const loc = await create();
    assert.equal((await deactivate(loc.id)).body.location.active, false);
    const before = (await w.outbox("locations/update")).length;
    const back = await w.api("POST", `/locations/${loc.id}/activate`, {});
    assert.equal(back.status, 200, JSON.stringify(back.body));
    assert.equal(back.body.location.active, true);
    assert.equal((await w.outbox("locations/update")).length, before + 1);
    assert.equal((await w.api("POST", `/locations/${loc.id}/activate`, {})).status, 200);
    assert.equal((await w.outbox("locations/update")).length, before + 1, "no second event");
    // An active location takes stock again.
    const hat = await w.product("Hat A", "hat-a", { priceMinor: 1000, stock: 0 });
    assert.equal((await adjust(hat.variants[0].id, loc.id, 2)).status, 200);
    assert.equal((await w.api("POST", `/locations/${randomUUID()}/activate`, {})).status, 404);
  });

  test("make default keeps exactly one default and refuses an inactive location", async () => {
    const loc = await create();
    const old = w.shop.locationId;
    assert.deepEqual(await defaults(), [old]);
    const res = await w.api("POST", `/locations/${loc.id}/make-default`, {});
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.location.isDefault, true);
    assert.deepEqual(await defaults(), [loc.id]);
    const updates = (await w.outbox("locations/update")).map((p) => p.id);
    assert.ok(updates.includes(loc.id) && updates.includes(old), "both the new and the old default are announced");
    const again = await w.api("POST", `/locations/${loc.id}/make-default`, {});
    assert.equal(again.status, 200);
    assert.deepEqual(await defaults(), [loc.id]);

    const idle = await create();
    await deactivate(idle.id);
    const refused = await w.api("POST", `/locations/${idle.id}/make-default`, {});
    assert.equal(refused.status, 409);
    assert.equal(code(refused), "INVALID");
    assert.deepEqual(await defaults(), [loc.id]);
    // The old default is no longer the default, so it can now be deactivated; put it back for the other tests.
    assert.equal(code(await deactivate(loc.id)), "CANNOT_DISABLE_DEFAULT_LOCATION");
    assert.equal((await w.api("POST", `/locations/${old}/make-default`, {})).status, 200);
    assert.deepEqual(await defaults(), [old]);
  });

  test("deactivating with a destination moves the pool and every unavailable state, with ledger rows and events", async () => {
    const from = await create();
    const to = await create();
    const hat = await w.product("Hat B", "hat-b", { priceMinor: 1000, stock: 0 });
    const sock = await w.product("Sock B", "sock-b", { priceMinor: 500, stock: 0 });
    const [h, s] = [hat.variants[0].id, sock.variants[0].id];
    await adjust(h, from.id, 10);
    await move(h, from.id, 2, "damaged");
    await move(h, from.id, 1, "quality_control");
    await adjust(s, from.id, 4);
    await adjust(h, to.id, 5);
    const events = (await w.outbox("inventory_levels/update")).length;

    const res = await deactivate(from.id, { destinationLocationId: to.id });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.location.active, false);

    const hatAtFrom = await w.level(h, from.id), hatAtTo = await w.level(h, to.id);
    assert.deepEqual([hatAtFrom.onHand, hatAtFrom.damaged, hatAtFrom.qualityControl], [0, 0, 0]);
    assert.deepEqual([hatAtTo.onHand, hatAtTo.damaged, hatAtTo.qualityControl], [5 + 7, 2, 1]);
    assert.deepEqual([(await w.level(s, from.id)).onHand, (await w.level(s, to.id)).onHand], [0, 4]);

    const ledger = (await w.t.pool.query(`select location_id, variant_id, reason, on_hand_delta, unavailable_name, unavailable_delta, actor from base.cm__inventory_adjustments
      where org_id = $1 and reason = 'movement_updated' order by location_id, variant_id, unavailable_name nulls first`, [w.shop.orgId])).rows;
    const at = (loc: string, v: string) => ledger.filter((r) => r.location_id === loc && r.variant_id === v).map((r) => [r.on_hand_delta, r.unavailable_name, r.unavailable_delta]);
    assert.deepEqual(at(from.id, h), [[-7, null, null], [0, "damaged", -2], [0, "quality_control", -1]]);
    assert.deepEqual(at(to.id, h), [[7, null, null], [0, "damaged", 2], [0, "quality_control", 1]]);
    assert.deepEqual(at(from.id, s), [[-4, null, null]]);
    assert.deepEqual(at(to.id, s), [[4, null, null]]);
    assert.ok(ledger.every((r) => r.actor), "the ledger names who did it");

    const levels = (await w.outbox("inventory_levels/update")).slice(events);
    assert.equal(new Set(levels.map((p) => `${p.inventory_item_id}|${p.location_id}`)).size, 4, "one event per level that changed");
    assert.ok((await w.outbox("locations/deactivate")).some((p) => p.id === from.id));
    const violations = await checkInvariants(w.t.pool);
    assert.equal(violations.length, 0, formatViolations(violations));
  });

  test("deactivating without a destination still refuses stock, and says so as a userError", async () => {
    const loc = await create();
    const hat = await w.product("Hat C", "hat-c", { priceMinor: 1000, stock: 0 });
    await adjust(hat.variants[0].id, loc.id, 3);
    const refused = await deactivate(loc.id);
    assert.equal(refused.status, 409);
    assert.equal(code(refused), "LOCATION_HAS_INVENTORY");
    assert.equal((await row(loc.id)).active, true);
  });

  test("deactivation is refused for incoming stock, an open transfer, the default and a bad destination, and nothing moves", async () => {
    const hat = await w.product("Hat D", "hat-d", { priceMinor: 1000, stock: 10 });
    const v = hat.variants[0].id;
    const dest = await create();
    const refuse = async (id: string, body: Record<string, unknown>, status: number, expected: string) => {
      const res = await deactivate(id, body);
      assert.equal(res.status, status, JSON.stringify(res.body));
      assert.equal(code(res), expected, JSON.stringify(res.body));
      assert.equal((await row(id)).active, true);
    };

    const incoming = await create();
    await adjust(v, incoming.id, 2, "incoming");
    await refuse(incoming.id, { destinationLocationId: dest.id }, 409, "LOCATION_HAS_INCOMING_INVENTORY");

    const poPlace = await create();
    const po = await w.api("POST", "/purchase-orders", { supplier: { name: "Acme" }, destinationLocationId: poPlace.id, currencyCode: "USD", lineItems: [{ inventoryItemId: v, quantity: 1, unitCost: { amount: "1.00" } }] });
    assert.equal(po.status, 201, JSON.stringify(po.body));
    // A draft holds nothing on its way; only an ordered purchase order keeps the location from closing.
    assert.equal((await w.api("POST", `/purchase-orders/${po.body.purchaseOrder.id}/order`, { expectedVersion: 1 })).status, 200);
    await refuse(poPlace.id, { destinationLocationId: dest.id }, 409, "LOCATION_HAS_INCOMING_INVENTORY");

    const shipper = await create(), receiver = await create();
    assert.equal((await w.api("POST", "/inventory/transfers", { originLocationId: shipper.id, destinationLocationId: receiver.id, lineItems: [{ inventoryItemId: v, quantity: 1 }] })).status, 201);
    await refuse(shipper.id, { destinationLocationId: dest.id }, 409, "LOCATION_HAS_ACTIVE_TRANSFERS");
    await refuse(receiver.id, {}, 409, "LOCATION_HAS_ACTIVE_TRANSFERS");

    await refuse(w.shop.locationId, { destinationLocationId: dest.id }, 409, "CANNOT_DISABLE_DEFAULT_LOCATION");

    const loc = await create();
    await adjust(v, loc.id, 3);
    const inactive = await create();
    await deactivate(inactive.id);
    await refuse(loc.id, { destinationLocationId: inactive.id }, 409, "DESTINATION_LOCATION_NOT_FOUND_OR_INACTIVE");
    await refuse(loc.id, { destinationLocationId: loc.id }, 409, "DESTINATION_LOCATION_NOT_FOUND_OR_INACTIVE");
    await refuse(loc.id, { destinationLocationId: "11111111-1111-4111-8111-111111111111" }, 409, "DESTINATION_LOCATION_NOT_FOUND_OR_INACTIVE");
    const foreign = await seedShop(w.t.db);
    await refuse(loc.id, { destinationLocationId: foreign.locationId }, 409, "DESTINATION_LOCATION_NOT_FOUND_OR_INACTIVE");
    assert.equal((await w.level(v, loc.id)).onHand, 3, "the stock stayed");
    assert.equal((await deactivate(loc.id, { destinationLocationId: 5 })).status, 400);
  });

  test("units held by open orders or checkouts keep the location from being emptied", async () => {
    const hat = await w.product("Hat E", "hat-e", { priceMinor: 1000, stock: 0 });
    const loc = await create();
    const dest = await create();
    await adjust(hat.variants[0].id, loc.id, 3);
    await w.t.pool.query("update base.cm__inventory_levels set reserved = 1 where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, hat.variants[0].id, loc.id]);
    const refused = await deactivate(loc.id, { destinationLocationId: dest.id });
    assert.equal(refused.status, 409);
    assert.equal(code(refused), "LOCATION_HAS_PENDING_ORDERS");
    assert.equal((await w.level(hat.variants[0].id, loc.id)).onHand, 3);
    await w.t.pool.query("update base.cm__inventory_levels set reserved = 0 where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, hat.variants[0].id, loc.id]);
  });

  test("the list counts the unavailable states in on hand and shows open transfers", async () => {
    const loc = await create();
    const other = await create();
    const hat = await w.product("Hat F", "hat-f", { priceMinor: 1000, stock: 0 });
    const sock = await w.product("Sock F", "sock-f", { priceMinor: 500, stock: 0 });
    await adjust(hat.variants[0].id, loc.id, 9);
    await move(hat.variants[0].id, loc.id, 3, "damaged");
    await adjust(sock.variants[0].id, loc.id, 2, "incoming");
    await w.t.pool.query("update base.cm__inventory_levels set committed = 1 where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, hat.variants[0].id, loc.id]);
    await w.api("POST", "/inventory/transfers", { originLocationId: other.id, destinationLocationId: loc.id, lineItems: [{ inventoryItemId: hat.variants[0].id, quantity: 1 }] });

    const listed = await row(loc.id);
    assert.deepEqual(listed.stock, { onHand: 9, committed: 1, incoming: 2, items: 2 });
    assert.equal(listed.openTransfers, 1);
    assert.deepEqual((await row(other.id)).stock, { onHand: 0, committed: 0, incoming: 0, items: 0 });
    assert.equal((await row(other.id)).openTransfers, 1);
    assert.equal((await w.api("GET", `/locations/${loc.id}`)).body.location.stock.onHand, 9);
    for (const key of ["id", "name", "address", "fulfillsOnlineOrders", "isDefault", "active"]) assert.ok(key in listed, key);
  });

  test("some active location keeps fulfilling online orders", async () => {
    const lone = await world("locm_lone");
    try {
      await lone.t.pool.query("update base.cm__locations set fulfills_online_orders = true where org_id = $1", [lone.shop.orgId]);
      const refused = await lone.api("PATCH", `/locations/${lone.shop.locationId}`, { fulfillsOnlineOrders: false });
      assert.equal(refused.status, 409, JSON.stringify(refused.body));
      assert.equal(refused.body.userErrors[0].code, "CANNOT_DISABLE_ONLINE_ORDER_FULFILLMENT");
      assert.deepEqual(refused.body.userErrors[0].field, ["fulfillsOnlineOrders"]);
      assert.equal((await lone.api("PATCH", `/locations/${lone.shop.locationId}`, { name: "Renamed", fulfillsOnlineOrders: true })).status, 200);

      const second = (await lone.api("POST", "/locations", { name: "Second", address: { countryCode: "CA" } })).body.location;
      assert.equal((await lone.api("PATCH", `/locations/${lone.shop.locationId}`, { fulfillsOnlineOrders: false })).status, 200, "another location still fulfils");
      const last = await lone.api("PATCH", `/locations/${second.id}`, { fulfillsOnlineOrders: false });
      assert.equal(last.status, 409, JSON.stringify(last.body));
      // A location that does not fulfil online may become inactive; the last one that does may not.
      assert.equal((await lone.api("POST", `/locations/${lone.shop.locationId}/make-default`, {})).status, 200);
      const gone = await lone.api("POST", `/locations/${second.id}/deactivate`, {});
      assert.equal(gone.status, 409, JSON.stringify(gone.body));
      assert.equal(gone.body.userErrors[0].code, "CANNOT_DISABLE_ONLINE_ORDER_FULFILLMENT");
    } finally {
      await lone.t.drop();
    }
  });

  test("another shop's locations are invisible to every read and write", async () => {
    const foreign = await seedShop(w.t.db);
    const listed = (await w.api("GET", "/locations")).body.locations.map((l: { id: string }) => l.id);
    assert.ok(!listed.includes(foreign.locationId));
    assert.equal((await w.api("GET", `/locations/${foreign.locationId}`)).status, 404);
    for (const path of ["activate", "make-default", "deactivate"]) assert.equal((await w.api("POST", `/locations/${foreign.locationId}/${path}`, {})).status, 404, path);
    const loc = await create();
    const hat = await w.product("Hat G", "hat-g", { priceMinor: 1000, stock: 0 });
    await adjust(hat.variants[0].id, loc.id, 1);
    assert.equal(code(await deactivate(loc.id, { destinationLocationId: foreign.locationId })), "DESTINATION_LOCATION_NOT_FOUND_OR_INACTIVE");
  });
});
