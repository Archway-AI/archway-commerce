// Fulfilment orders: placement, moves, holds, and what each does to the stock and the other order writes (fulfil, cancel fulfilment, edit,
// cancel). The cross-flow cases are the point: a move puts an order's committed stock at another location, and every later write has to follow it.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { deriveStatus, placeUnits, supportedActions } from "./orders.ts";

describe("deriveStatus", () => {
  const base = { orderCancelled: false, assigned: 3, shipped: 0, holds: 0, fulfillAt: null, failedShipment: false, now: new Date("2026-12-06T12:00:00Z") };
  test("each status follows from the inputs, in order of precedence", () => {
    assert.equal(deriveStatus(base), "open");
    assert.equal(deriveStatus({ ...base, shipped: 1 }), "in_progress");
    assert.equal(deriveStatus({ ...base, shipped: 3 }), "closed");
    assert.equal(deriveStatus({ ...base, holds: 1 }), "on_hold");
    assert.equal(deriveStatus({ ...base, fulfillAt: new Date("2026-12-07T00:00:00Z") }), "scheduled");
    assert.equal(deriveStatus({ ...base, fulfillAt: new Date("2026-12-05T00:00:00Z") }), "open");
    assert.equal(deriveStatus({ ...base, failedShipment: true }), "incomplete");
    assert.equal(deriveStatus({ ...base, failedShipment: true, shipped: 1 }), "in_progress");
    assert.equal(deriveStatus({ ...base, orderCancelled: true, shipped: 3 }), "cancelled");
    assert.equal(deriveStatus({ ...base, holds: 1, shipped: 3 }), "closed", "nothing is left to hold once everything shipped");
  });
  test("what can be done follows the status", () => {
    assert.deepEqual(supportedActions("open"), ["create_fulfillment", "hold", "move"]);
    assert.deepEqual(supportedActions("on_hold"), ["release_hold", "hold"]);
    assert.deepEqual(supportedActions("closed"), []);
  });
  test("a fulfilment request narrows it: submitted is the service's to answer (no move, no fulfilment by hand), accepted is not moved", () => {
    assert.deepEqual(supportedActions("open", "unsubmitted"), ["create_fulfillment", "hold", "move"]);
    assert.deepEqual(supportedActions("open", "submitted"), ["hold"]);
    assert.deepEqual(supportedActions("in_progress", "accepted"), ["create_fulfillment", "hold"]);
    assert.deepEqual(supportedActions("scheduled", "submitted"), ["hold"]);
    assert.deepEqual(supportedActions("on_hold", "submitted"), ["release_hold", "hold"]);
    for (const status of ["rejected", "cancellation_accepted", "closed"] as const) {
      assert.deepEqual(supportedActions("open", status), ["create_fulfillment", "hold", "move"], status);
    }
    // A cancellation asked of the service pins the fulfilment order as a submitted request does; one the service refused keeps it at the service as accepted does.
    assert.deepEqual(supportedActions("open", "cancellation_requested"), ["hold"]);
    assert.deepEqual(supportedActions("open", "cancellation_rejected"), ["create_fulfillment", "hold"]);
  });
});

describe("placeUnits", () => {
  const line = { id: "l", quantity: 5, variantId: "v", components: [] };
  test("units are placed where the stock is held, in rank order; the rest go to the fallback", () => {
    const pool = new Map([["v", [{ locationId: "A", quantity: 2 }, { locationId: "B", quantity: 2 }]]]);
    assert.deepEqual([...placeUnits(line, 5, pool, "A")], [["A", 3], ["B", 2]]);
  });
  test("a bundle draws its first tracked part, scaled by the part's quantity", () => {
    const bundle = { id: "b", quantity: 2, variantId: null, components: [{ variantId: "p", quantity: 3, tracked: true }] };
    const pool = new Map([["p", [{ locationId: "A", quantity: 3 }, { locationId: "B", quantity: 6 }]]]);
    assert.deepEqual([...placeUnits(bundle, 2, pool, "A")], [["A", 1], ["B", 1]]);
  });
});

describe("fulfilment orders at work", () => {
  let w: OrderWorld;
  let second: string;
  let first: string;
  before(async () => {
    w = await orderWorld("fo");
    first = (await w.t.pool.query("select id from base.cm__locations where org_id = $1 and is_default", [w.shop.orgId])).rows[0].id;
    second = crypto.randomUUID();
    await w.t.pool.query("insert into base.cm__locations (org_id, id, name, is_default, fulfillment_priority) values ($1, $2, 'Warehouse 2', false, 100)", [w.shop.orgId, second]);
    for (const v of [w.shop.A, w.shop.B]) {
      await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50)", [w.shop.orgId, v.id, second]);
      await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 50, 'seed')", [w.shop.orgId, v.id, second]);
    }
  });
  after(async () => { await w.done(); });

  const at = async (variantId: string, locationId: string) => (await w.t.pool.query("select on_hand, committed, reserved from base.cm__inventory_levels where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, variantId, locationId])).rows[0] as { on_hand: number; committed: number; reserved: number };
  const fos = async (number: number) => (await w.admin("GET", `/orders/${number}/fulfillment-orders`)).json.fulfillmentOrders as any[];
  const lineOf = async (orderId: string, variantId: string) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2", [orderId, variantId])).rows[0].id as string;
  /** Receives units at a location: level and ledger together. */
  const restock = async (locationId: string, quantity: number) => {
    await w.t.pool.query("update base.cm__inventory_levels set on_hand = on_hand + $4 where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, w.shop.B.id, locationId, quantity]);
    await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, $4, 'received')", [w.shop.orgId, w.shop.B.id, locationId, quantity]);
  };
  const placeB = async (quantity: number) => w.place([{ variant: w.shop.B, quantity }]);

  test("an order has a fulfilment order at its location from the moment it is placed, and says so once", async () => {
    const order = await placeB(2);
    const [fo] = await fos(order.number);
    assert.equal(fo.locationId, first);
    assert.equal(fo.status, "open");
    assert.ok(fo.id, "stored, not planned");
    assert.deepEqual(fo.lineItems.map((l: any) => [l.totalQuantity, l.remainingQuantity]), [[2, 2]]);
    assert.equal((await w.events("fulfillment_orders/order_routing_complete")).filter((p) => p.fulfillment_order.order_id === Number(order.legacyId)).length, 1);
  });

  test("move, then fulfil: the stock leaves the new location, the old one is untouched", async () => {
    const order = await placeB(2);
    const [fo] = await fos(order.number);
    const b1 = await at(w.shop.B.id, first);
    const moved = await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    assert.equal(moved.movedFulfillmentOrder.locationId, second);
    assert.equal(moved.originalFulfillmentOrder.status, "closed");
    assert.equal(moved.remainingFulfillmentOrder, null);
    assert.deepEqual(await at(w.shop.B.id, first), { ...b1, committed: b1.committed - 2 });
    assert.equal((await at(w.shop.B.id, second)).committed, 2);
    assert.equal((await w.events("fulfillment_orders/moved")).length >= 1, true);

    const before = await at(w.shop.B.id, second);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    assert.deepEqual(await at(w.shop.B.id, second), { ...before, on_hand: before.on_hand - 2, committed: 0 });
    assert.equal((await at(w.shop.B.id, first)).committed, b1.committed - 2);
    assert.deepEqual(await w.violations(), []);
  });

  test("move, fulfil, cancel the fulfilment: the units go back to where they were taken from", async () => {
    const order = await placeB(1);
    const [fo] = await fos(order.number);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    const before = await at(w.shop.B.id, second);
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    await w.ok("POST", `/fulfillments/${made.fulfillment.id}/cancel`, { expectedVersion: made.fulfillment.version });
    assert.deepEqual(await at(w.shop.B.id, second), before);
    assert.deepEqual((await fos(order.number)).map((f) => [f.locationId, f.status]).sort(), [[first, "closed"], [second, "open"]].sort());
    assert.deepEqual(await w.violations(), []);
  });

  test("move, then cancel the order with restock: the commitment is let go at the new location", async () => {
    const order = await placeB(2);
    const [fo] = await fos(order.number);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    const before = await at(w.shop.B.id, second);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    assert.deepEqual(await at(w.shop.B.id, second), { ...before, committed: before.committed - 2 });
    assert.ok((await fos(order.number)).every((f) => f.status === "cancelled"));
    assert.deepEqual(await w.violations(), []);
  });

  test("move, then edit the quantity down: the units are let go at the new location, and the assignment follows", async () => {
    const order = await placeB(3);
    const [fo] = await fos(order.number);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    const before = await at(w.shop.B.id, second);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId: await lineOf(order.id, w.shop.B.id), quantity: 1 }] }, 201);
    assert.deepEqual(await at(w.shop.B.id, second), { ...before, committed: before.committed - 2 });
    const live = (await fos(order.number)).find((f) => f.locationId === second);
    assert.equal(live.lineItems[0].totalQuantity, 1);
    assert.deepEqual(await w.violations(), []);
  });

  test("an edit that takes the last unit off the order leaves nothing to ship", async () => {
    const order = await placeB(2);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId: await lineOf(order.id, w.shop.B.id), quantity: 0 }] }, 201);
    for (const f of await fos(order.number)) assert.equal(f.lineItems.length, 0, "no line is left to ship");
    assert.deepEqual(await w.violations(), []);
  });

  test("move, then edit the quantity up: the added units are committed where the order is now, not where it was placed", async () => {
    const order = await placeB(2);
    const [fo] = await fos(order.number);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    const level = await at(w.shop.B.id, first);
    const free = level.on_hand - level.committed - level.reserved;
    await restock(first, -free); // the first location has nothing left to commit
    const before = await at(w.shop.B.id, second);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId: await lineOf(order.id, w.shop.B.id), quantity: 3 }] }, 201);
    assert.equal((await at(w.shop.B.id, second)).committed, before.committed + 1);
    assert.equal((await at(w.shop.B.id, first)).committed, level.committed);
    const live = (await fos(order.number)).filter((f) => f.status === "open");
    assert.deepEqual(live.map((f) => [f.locationId, f.lineItems[0].totalQuantity]), [[second, 3]]);
    await restock(first, free);
    assert.deepEqual(await w.violations(), []);
  });

  test("one variant on two lines at two locations: removing a line lets go of the stock where that line was assigned", async () => {
    await restock(second, 20);
    const order = await placeB(1);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "add", variantId: w.shop.B.id, quantity: 1 }] }, 201);
    const [l1, l2] = (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 order by id", [order.id])).rows.map((r) => r.id as string);
    const [fo] = (await fos(order.number)).filter((f) => f.status === "open");
    await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second, fulfillmentOrderLineItems: [{ id: l2, quantity: 1 }] });
    const where = async () => Object.fromEntries((await fos(order.number)).filter((f) => f.status === "open").map((f) => [f.locationId === first ? "first" : "second", f.lineItems.map((l: any) => l.lineItemId ?? l.orderLineId ?? l.id)]));
    assert.equal(Object.keys(await where()).length, 2, "L1 at the first location, L2 at the second");
    const b1 = await at(w.shop.B.id, first);
    const b2 = await at(w.shop.B.id, second);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "remove", lineId: l1 }] }, 201);
    assert.deepEqual(await at(w.shop.B.id, first), { ...b1, committed: b1.committed - 1 }, "L1's unit was let go at the first location, where L1 was assigned");
    assert.deepEqual(await at(w.shop.B.id, second), b2, "L2's unit is still committed at the second");
    assert.deepEqual(await w.violations(), []);
  });

  test("a move into a fulfilment order that is on hold or scheduled is refused, and nothing moves", async () => {
    await restock(second, 20);
    const order = await placeB(3);
    const [fo] = await fos(order.number);
    const lineId = await lineOf(order.id, w.shop.B.id);
    const part = await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second, fulfillmentOrderLineItems: [{ id: lineId, quantity: 1 }] });
    const target = part.movedFulfillmentOrder;
    const before = await at(w.shop.B.id, second);
    const held = await w.ok("POST", `/fulfillment-orders/${target.id}/hold`, { reason: "OTHER", reasonNotes: "wait", handle: "w" });
    const refused = await w.admin("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    assert.equal(refused.status, 409);
    assert.match(refused.json.userErrors[0].message, /on hold/);
    assert.equal(refused.json.userErrors[0].field[0], "newLocationId");
    assert.deepEqual(await at(w.shop.B.id, second), before, "no stock moved");
    await w.ok("POST", `/fulfillment-orders/${target.id}/release-hold`, { handle: "w" });
    const date = new Date(Date.now() + 3 * 86_400_000).toISOString();
    await w.ok("POST", `/fulfillment-orders/${target.id}/reschedule`, { newFulfillAt: date });
    const scheduled = await w.admin("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    assert.equal(scheduled.status, 409);
    assert.match(scheduled.json.userErrors[0].message, /scheduled/);
    assert.ok(held, "hold placed");
    assert.deepEqual(await w.violations(), []);
  });

  test("one variant on two lines at two locations: removing a line lets go of the stock where that line was assigned", async () => {
    await restock(second, 20);
    const order = await placeB(1);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "add", variantId: w.shop.B.id, quantity: 1 }] }, 201);
    const [l1, l2] = (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 order by id", [order.id])).rows.map((r) => r.id as string);
    const [fo] = (await fos(order.number)).filter((f) => f.status === "open");
    await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second, fulfillmentOrderLineItems: [{ id: l2, quantity: 1 }] });
    const where = async () => Object.fromEntries((await fos(order.number)).filter((f) => f.status === "open").map((f) => [f.locationId === first ? "first" : "second", f.lineItems.map((l: any) => l.lineItemId ?? l.orderLineId ?? l.id)]));
    assert.equal(Object.keys(await where()).length, 2, "L1 at the first location, L2 at the second");
    const b1 = await at(w.shop.B.id, first);
    const b2 = await at(w.shop.B.id, second);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "remove", lineId: l1 }] }, 201);
    assert.deepEqual(await at(w.shop.B.id, first), { ...b1, committed: b1.committed - 1 }, "L1's unit was let go at the first location, where L1 was assigned");
    assert.deepEqual(await at(w.shop.B.id, second), b2, "L2's unit is still committed at the second");
    assert.deepEqual(await w.violations(), []);
  });

  test("a move into a fulfilment order that is on hold or scheduled is refused, and nothing moves", async () => {
    await restock(second, 20);
    const order = await placeB(3);
    const [fo] = await fos(order.number);
    const lineId = await lineOf(order.id, w.shop.B.id);
    const part = await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second, fulfillmentOrderLineItems: [{ id: lineId, quantity: 1 }] });
    const target = part.movedFulfillmentOrder;
    const before = await at(w.shop.B.id, second);
    const held = await w.ok("POST", `/fulfillment-orders/${target.id}/hold`, { reason: "OTHER", reasonNotes: "wait", handle: "w" });
    const refused = await w.admin("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    assert.equal(refused.status, 409);
    assert.match(refused.json.userErrors[0].message, /on hold/);
    assert.equal(refused.json.userErrors[0].field[0], "newLocationId");
    assert.deepEqual(await at(w.shop.B.id, second), before, "no stock moved");
    await w.ok("POST", `/fulfillment-orders/${target.id}/release-hold`, { handle: "w" });
    const date = new Date(Date.now() + 3 * 86_400_000).toISOString();
    await w.ok("POST", `/fulfillment-orders/${target.id}/reschedule`, { newFulfillAt: date });
    const scheduled = await w.admin("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    assert.equal(scheduled.status, 409);
    assert.match(scheduled.json.userErrors[0].message, /scheduled/);
    assert.ok(held, "hold placed");
    assert.deepEqual(await w.violations(), []);
  });

  test("units assigned to a location that does not hold their stock (what the migration back-fill can leave) still ship from, and release at, the place that holds it", async () => {
    const order = await placeB(2);
    const [fo] = await fos(order.number);
    // The shape of a back-filled order: the whole remainder sits on a fulfilment order at another location, and the stock is committed at `first`.
    await w.t.pool.query(
      `insert into base.cm__fulfillment_orders (org_id, id, legacy_id, order_id, location_id) select org_id, gen_random_uuid(), (select max(legacy_id) + 1 from base.cm__fulfillment_orders), order_id, $2 from base.cm__fulfillment_orders where id = $1`, [fo.id, second]);
    await w.t.pool.query("update base.cm__fulfillment_order_lines set fulfillment_order_id = (select id from base.cm__fulfillment_orders where order_id = $1 and location_id = $2) where fulfillment_order_id = $3", [order.id, second, fo.id]);
    const before = { first: await at(w.shop.B.id, first), second: await at(w.shop.B.id, second) };
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    assert.deepEqual(await at(w.shop.B.id, first), { ...before.first, on_hand: before.first.on_hand - 2, committed: before.first.committed - 2 }, "the stock left where it was held");
    assert.deepEqual(await at(w.shop.B.id, second), before.second, "the other location is untouched");
    assert.deepEqual(await w.violations(), []);
  });

  test("a move is refused when the new location lacks the stock; forced, it raises that location's on-hand and says so in the ledger", async () => {
    const order = await placeB(2);
    const [fo] = await fos(order.number);
    // Leave the new location one unit to commit: level and ledger move together, so the invariants still hold.
    const now = await at(w.shop.B.id, second);
    const target = now.committed + now.reserved + 1;
    await w.t.pool.query("update base.cm__inventory_levels set on_hand = $4 where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, w.shop.B.id, second, target]);
    await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, $4, 'correction')", [w.shop.orgId, w.shop.B.id, second, target - now.on_hand]);
    const refused = await w.admin("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.userErrors[0].code, "INVALID");
    assert.equal((await fos(order.number))[0].locationId, first, "nothing moved");
    const forced = await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second, force: true });
    assert.equal(forced.forced, true);
    const level = await at(w.shop.B.id, second);
    assert.ok(level.on_hand - level.committed >= 0);
    assert.equal((await w.t.pool.query("select 1 from base.cm__inventory_adjustments where reason = 'correction' and ref_type = 'fulfillment_order_move'")).rowCount, 1);
    assert.deepEqual(await w.violations(), []);
  });

  test("part of a fulfilment order moves: the rest stays, and the order then ships from two places", async () => {
    await restock(second, 20);
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }]);
    const [fo] = await fos(order.number);
    const lineId = await lineOf(order.id, w.shop.B.id);
    const moved = await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second, fulfillmentOrderLineItems: [{ id: lineId, quantity: 1 }] });
    assert.equal(moved.remainingFulfillmentOrder.locationId, first);
    assert.equal(moved.remainingFulfillmentOrder.lineItems[0].remainingQuantity, 2);
    const ambiguous = await w.admin("POST", `/orders/${order.number}/fulfillments`, {});
    assert.equal(ambiguous.status, 409);
    assert.match(ambiguous.json.error, /ships from 2 locations/);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { fulfillmentOrderId: moved.movedFulfillmentOrder.id }, 201);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: fo.id }] }, 201);
    assert.equal((await w.admin("GET", `/orders/${order.number}`)).json.order.fulfillmentStatus, "fulfilled");
    assert.deepEqual(await w.violations(), []);
  });

  test("a hold stops fulfilment until it is released; a held order cannot be moved", async () => {
    const order = await placeB(1);
    const [fo] = await fos(order.number);
    const held = await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "HIGH_RISK_OF_FRAUD", reasonNotes: "check the card", handle: "risk" });
    assert.equal(held.fulfillmentOrder.status, "on_hold");
    assert.deepEqual(held.fulfillmentOrder.supportedActions, ["release_hold", "hold"]);
    const blocked = await w.admin("POST", `/orders/${order.number}/fulfillments`, {});
    assert.equal(blocked.status, 409);
    assert.match(blocked.json.error, /on hold/);
    assert.equal((await w.admin("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second })).status, 409);
    const dup = await w.admin("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER", handle: "risk" });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.userErrors[0].code, "TAKEN");
    const bad = await w.admin("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "NOPE" });
    assert.equal(bad.status, 400);
    const released = await w.ok("POST", `/fulfillment-orders/${fo.id}/release-hold`, { handle: "risk" });
    assert.equal(released.fulfillmentOrder.status, "open");
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    assert.equal((await w.events("fulfillment_orders/placed_on_hold")).length >= 1, true);
    assert.equal((await w.events("fulfillment_orders/hold_released")).length >= 1, true);
    const timeline = (await w.admin("GET", `/orders/${order.number}/timeline`)).json.timeline.map((e: any) => e.topic);
    assert.ok(timeline.includes("fulfillment_orders/placed_on_hold") && timeline.includes("fulfillment_orders/hold_released"));
    assert.deepEqual(await w.violations(), []);
  });

  test("a hold made without a handle is released by naming its empty handle, as the admin screen does", async () => {
    const order = await placeB(1);
    const [fo] = await fos(order.number);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "INCORRECT_ADDRESS" });
    const held = (await fos(order.number))[0];
    assert.equal(held.holds[0].handle, "");
    const released = await w.ok("POST", `/fulfillment-orders/${fo.id}/release-hold`, { handle: "" });
    assert.equal(released.fulfillmentOrder.status, "open");
  });

  test("a hold that names only some of what is left is refused: a hold covers the whole fulfilment order", async () => {
    const order = await placeB(2);
    const [fo] = await fos(order.number);
    const refused = await w.admin("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER", fulfillmentOrderLineItems: [{ id: fo.lineItems[0].orderLineId, quantity: 1 }] });
    assert.equal(refused.status, 409);
    assert.equal(refused.json.userErrors[0].code, "FULFILLMENT_ORDER_NOT_SPLITTABLE");
    await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER", fulfillmentOrderLineItems: [{ id: fo.lineItems[0].orderLineId, quantity: 2 }] });
  });

  test("lines moved to a location where the order already has a fulfilment order join it, not make another", async () => {
    const order = await placeB(2);
    const [fo] = await fos(order.number);
    const line = fo.lineItems[0].orderLineId;
    await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second, fulfillmentOrderLineItems: [{ id: line, quantity: 1 }] });
    await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: second });
    const open = (await fos(order.number)).filter((f) => f.status === "open");
    assert.deepEqual(open.map((f) => [f.locationId, f.lineItems[0].totalQuantity]), [[second, 2]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("the invariants see a hold that the status does not show, and a shipment bigger than its assignment", async () => {
    const order = await placeB(2);
    const [fo] = await fos(order.number);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER" });
    await w.t.pool.query("update base.cm__fulfillment_orders set status = 'open' where org_id = $1 and id = $2", [w.shop.orgId, fo.id]);
    assert.deepEqual((await w.violations()).map((v: any) => v.invariant), ["fulfillment_hold_not_in_status"]);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/release-hold`, {});
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    await w.t.pool.query("update base.cm__fulfillment_order_lines set quantity = 1 where org_id = $1 and fulfillment_order_id = $2", [w.shop.orgId, fo.id]);
    assert.deepEqual((await w.violations()).map((v: any) => v.invariant), ["fulfillment_exceeds_assignment"]);
    await w.t.pool.query("update base.cm__fulfillment_order_lines set quantity = 2 where org_id = $1 and fulfillment_order_id = $2", [w.shop.orgId, fo.id]);
    void made;
    assert.deepEqual(await w.violations(), []);
  });

  test("a scheduled fulfilment order waits for its time", async () => {
    const order = await placeB(1);
    const [fo] = await fos(order.number);
    const scheduled = await w.ok("POST", `/fulfillment-orders/${fo.id}/reschedule`, { newFulfillAt: "2099-01-01T00:00:00Z" });
    assert.equal(scheduled.fulfillmentOrder.status, "scheduled");
    assert.equal((await w.admin("POST", `/orders/${order.number}/fulfillments`, {})).status, 409);
  });

  test("an order's first sync answers and announces what a fresh read of its fulfilment orders shows, at two locations too", async () => {
    // One unit free at one location and two at the other: an order of 3 is placed at both, so it gets two fulfilment orders.
    const free = async (loc: string) => { const l = await at(w.shop.B.id, loc); return l.on_hand - l.committed - l.reserved; };
    const cuts = [[first, (await free(first)) - 1], [second, (await free(second)) - 2]] as const;
    for (const [loc, cut] of cuts) await restock(loc, -cut);
    const order = await placeB(3);
    for (const [loc, cut] of cuts) await restock(loc, cut);
    const placed = await fos(order.number);
    assert.deepEqual(placed.map((f: any) => f.locationId).sort(), [first, second].sort());
    // Sync again from nothing: the first sync takes what it wrote as the snapshot, the second reads it back.
    const { syncFulfillmentOrders, readSnapshot, fulfillmentOrderPayload } = await import("./orders.ts");
    const { withTx } = await import("../db/client.ts");
    const { orders } = await import("../db/schema.ts");
    const { and, eq } = await import("drizzle-orm");
    await w.t.pool.query("delete from base.cm__fulfillment_order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.t.pool.query("delete from base.cm__fulfillment_orders where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    const routed = async () => (await w.events("fulfillment_orders/order_routing_complete")).filter((p) => p.fulfillment_order.order_id === Number(order.legacyId));
    const before = (await routed()).length;
    const { first: synced, again, fresh } = await withTx(w.db, async (tx) => {
      const [row] = await tx.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
      const now = new Date();
      const synced = await syncFulfillmentOrders(tx, row, now);
      const again = await syncFulfillmentOrders(tx, row, now);
      const s = await readSnapshot(tx, row);
      return { first: synced, again, fresh: await fulfillmentOrderPayload(tx, s, again.fulfillmentOrders[0]) };
    }, { orgId: w.shop.orgId });
    assert.equal(synced.created.length, 2);
    assert.deepEqual(synced.fulfillmentOrders, again.fulfillmentOrders, "the same rows, in the same order, as a fresh read");
    assert.deepEqual(again.created, [], "the second sync finds them stored");
    const announced = await routed();
    assert.equal(announced.length, before + 1, "announced once more, by the first sync only");
    assert.deepEqual(announced.at(-1), JSON.parse(JSON.stringify(fresh)), "the announcement is the one a fresh read builds");
  });

  test("a deactivated location needs its fulfilment orders done first, held ones included", async () => {
    const order = await placeB(1);
    const [fo] = await fos(order.number);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER" });
    const busy = await w.admin("POST", `/locations/${first}/deactivate`, {});
    assert.equal(busy.status, 409);
  });
});
