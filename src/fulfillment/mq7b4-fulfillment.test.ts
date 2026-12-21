// Releasing a hold requires a specific hold. Moving a scheduled fulfilment order preserves fulfillAt.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("fulfilment", () => {
  let w: OrderWorld;
  let second: string;
  before(async () => {
    w = await orderWorld("mq7b4ful");
    second = crypto.randomUUID();
    await w.t.pool.query("insert into base.cm__locations (org_id, id, name, is_default, fulfillment_priority) values ($1, $2, 'Warehouse 2', false, 100)", [w.shop.orgId, second]);
    await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50)", [w.shop.orgId, w.shop.B.id, second]);
    await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 50, 'seed')", [w.shop.orgId, w.shop.B.id, second]);
  });
  after(async () => { await w.done(); });

  const fos = async (number: number) => (await w.admin("GET", `/orders/${number}/fulfillment-orders`)).json.fulfillmentOrders as any[];

  test("P2-5: with two holds, a release that names none releases nothing; naming one by id releases only that one", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const [fo] = await fos(order.number);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "HIGH_RISK_OF_FRAUD", handle: "fraud-app" });
    await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "INCORRECT_ADDRESS" });
    const holds = (await fos(order.number))[0].holds as { id: string; handle: string }[];
    assert.equal(holds.length, 2);

    const unnamed = await w.admin("POST", `/fulfillment-orders/${fo.id}/release-hold`, {});
    assert.equal(unnamed.status, 400, JSON.stringify(unnamed.json));
    assert.equal(unnamed.json.userErrors[0].field[0], "holdIds");
    assert.equal((await fos(order.number))[0].holds.length, 2, "both holds stay");

    const mine = holds.find((h) => h.handle === "")!;
    const released = await w.ok("POST", `/fulfillment-orders/${fo.id}/release-hold`, { holdIds: [mine.id] });
    assert.equal(released.fulfillmentOrder.status, "on_hold", "the fraud app's hold still stops fulfilment");
    assert.deepEqual((await fos(order.number))[0].holds.map((h: any) => h.handle), ["fraud-app"]);
    const event = (await w.events("fulfillment_orders/hold_released")).at(-1)!;
    assert.deepEqual(event.fulfillment_order.released_holds, [mine.id]);

    const other = await w.admin("POST", `/fulfillment-orders/${fo.id}/release-hold`, { holdIds: [crypto.randomUUID()] });
    assert.equal(other.status, 404, "an id that is not a live hold of this fulfilment order releases nothing");
    const last = await w.ok("POST", `/fulfillment-orders/${fo.id}/release-hold`, {});
    assert.equal(last.fulfillmentOrder.status, "open", "with one hold left, a release that names none releases it");
  });

  test("P2-6: moving a scheduled fulfilment order keeps its fulfillAt, so the items still cannot ship early", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const [fo] = await fos(order.number);
    const fulfillAt = new Date(Date.now() + 5 * 86_400_000).toISOString();
    await w.ok("POST", `/fulfillment-orders/${fo.id}/reschedule`, { newFulfillAt: fulfillAt });
    const moved = await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    const at2 = (await fos(order.number)).find((f) => f.locationId === second && f.lineItems.some((l: any) => l.remainingQuantity > 0));
    assert.ok(at2, "the units are at the new location");
    assert.equal(at2.status, "scheduled", JSON.stringify(moved.fulfillmentOrder ?? moved));
    assert.equal(at2.fulfillAt, fulfillAt);
    const early = await w.admin("POST", `/orders/${order.number}/fulfillments`, { fulfillmentOrderId: at2.id });
    assert.equal(early.status, 409, "still not shippable before fulfillAt");
    assert.deepEqual(await w.violations(), []);
  });

  test("P2-6: a scheduled fulfilment order is not moved into one at the new location that can ship now", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const [fo] = await fos(order.number);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second, fulfillmentOrderLineItems: [{ id: fo.lineItems[0].orderLineId, quantity: 1 }] });
    await w.ok("POST", `/fulfillment-orders/${fo.id}/reschedule`, { newFulfillAt: new Date(Date.now() + 5 * 86_400_000).toISOString() });
    const refused = await w.admin("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.userErrors[0].field[0], "newLocationId");
    const after = await fos(order.number);
    assert.deepEqual(after.map((f) => [f.locationId === second ? "second" : "first", f.status, f.lineItems[0].remainingQuantity]).sort(), [["first", "scheduled", 1], ["second", "open", 1]]);
  });
});
