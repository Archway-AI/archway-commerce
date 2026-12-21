// A fulfilment order is never moved to a location that cannot cover its units. The move built its stock transfers
// from the stock the order held, so an order that held none (a payment that arrived after its checkout expired) skipped the destination's
// stock check, went to a location with none, and shipped there. Real app, real Postgres.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("a move checks the destination for units the order holds no stock for", () => {
  let w: OrderWorld;
  let first: string;
  const newLocation = async (name: string, stock: { onHand: number; oversell?: boolean } | null) => {
    const id = crypto.randomUUID();
    await w.t.pool.query("insert into base.cm__locations (org_id, id, name, is_default, fulfillment_priority) values ($1, $2, $3, false, 100)", [w.shop.orgId, id, name]);
    if (stock) {
      await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand, allow_oversell) values ($1, $2, $3, $4, $5)", [w.shop.orgId, w.shop.B.id, id, stock.onHand, stock.oversell ?? false]);
      if (stock.onHand) await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, $4, 'seed')", [w.shop.orgId, w.shop.B.id, id, stock.onHand]);
    }
    return id;
  };
  const levelAt = async (locationId: string) => (await w.t.pool.query("select on_hand, committed, reserved from base.cm__inventory_levels where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, w.shop.B.id, locationId])).rows[0] as { on_hand: number; committed: number; reserved: number } | undefined;
  /** An order that holds no stock: the shape a payment that arrived after its checkout expired leaves (the reservation was gone, so nothing was committed). The ledger and the level agree. */
  const lateOrder = async (quantity: number) => {
    const order = await w.place([{ variant: w.shop.B, quantity }]);
    await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, committed_delta, reason, ref_type, ref_id) values ($1, gen_random_uuid(), $2, $3, $4, 'order_cancelled', 'order', $5)", [w.shop.orgId, w.shop.B.id, first, -quantity, order.id]);
    await w.t.pool.query("update base.cm__inventory_levels set committed = committed - $4 where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, w.shop.B.id, first, quantity]);
    const fos = (await w.admin("GET", `/orders/${order.number}/fulfillment-orders`)).json.fulfillmentOrders as { id: string; locationId: string }[];
    return { order, fo: fos[0]! };
  };
  const held = async (orderId: string) => Number((await w.t.pool.query("select coalesce(sum(committed_delta), 0) as n from base.cm__inventory_adjustments where org_id = $1 and variant_id = $2 and ref_id = $3::uuid", [w.shop.orgId, w.shop.B.id, orderId])).rows[0].n);

  before(async () => {
    w = await orderWorld("mq7b6move");
    first = (await w.t.pool.query("select id from base.cm__locations where org_id = $1 and is_default", [w.shop.orgId])).rows[0].id;
  });
  after(async () => { await w.done(); });

  test("an order that holds no stock is not moved to a location with none; it stays where it is, and nothing is written", async () => {
    const { order, fo } = await lateOrder(2);
    assert.equal(await held(order.id), 0, "the order holds no stock for the variant");
    const bare = await newLocation("No stock", null);
    const empty = await newLocation("Empty", { onHand: 0 });
    const few = await newLocation("One left", { onHand: 1 });
    for (const dest of [bare, empty, few]) {
      const refused = await w.admin("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: dest });
      assert.equal(refused.status, 409, JSON.stringify(refused.json));
    }
    const [still] = (await w.admin("GET", `/orders/${order.number}/fulfillment-orders`)).json.fulfillmentOrders.filter((f: any) => f.id === fo.id);
    assert.equal(still.locationId, fo.locationId, "the fulfilment order did not move");
    assert.equal((await w.t.pool.query("select 1 from base.cm__fulfillment_order_moves where org_id = $1 and order_id = $2", [w.shop.orgId, order.id])).rowCount, 0);
  });

  test("a location that has the stock takes it, and so does one that allows overselling; force still raises the shortfall", async () => {
    const stocked = await newLocation("Stocked", { onHand: 5 });
    const a = await lateOrder(2);
    const ok = await w.admin("POST", `/fulfillment-orders/${a.fo.id}/move`, { newLocationId: stocked });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    const oversell = await newLocation("Oversell", { onHand: 0, oversell: true });
    const b = await lateOrder(2);
    assert.equal((await w.admin("POST", `/fulfillment-orders/${b.fo.id}/move`, { newLocationId: oversell })).status, 200);
    const short = await newLocation("Short", { onHand: 1 });
    const c = await lateOrder(2);
    const forced = await w.admin("POST", `/fulfillment-orders/${c.fo.id}/move`, { newLocationId: short, force: true });
    assert.equal(forced.status, 200, JSON.stringify(forced.json));
    assert.equal((await levelAt(short))?.on_hand, 2, "force raised the on-hand to cover the two units");
    // The destination reserves the units for shipment so another customer cannot buy them.
    assert.equal((await levelAt(short))?.committed, 2, "force committed the two units to the order at the destination");
    const heldAtShort = (await w.t.pool.query(`select coalesce(sum(a.committed_delta), 0)::int as n from base.cm__inventory_adjustments a join base.cm__fulfillment_order_moves m on m.org_id = a.org_id and m.id = a.ref_id
      where a.org_id = $1 and a.ref_type = 'fulfillment_order_move' and m.order_id = $2 and a.location_id = $3`, [w.shop.orgId, c.order.id, short])).rows[0].n;
    assert.equal(heldAtShort, 2, "the order holds its two units at the new location, in the ledger");
    assert.deepEqual(await w.violations(), []);
  });

  // An unforced move to a location that has free stock moved the order and committed nothing, so two orders that hold no stock could both move to the same 5 free units, and both ship.
  test("an unforced move commits the order's unheld units at the destination, so the next order sees them gone, and shipping leaves the stock right", async () => {
    const stocked = await newLocation("Five free", { onHand: 5 });
    const a = await lateOrder(2);
    const b = await lateOrder(4);
    const first = await w.admin("POST", `/fulfillment-orders/${a.fo.id}/move`, { newLocationId: stocked });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal((await levelAt(stocked))?.committed, 2, "the two units are committed to the first order");
    const second = await w.admin("POST", `/fulfillment-orders/${b.fo.id}/move`, { newLocationId: stocked });
    assert.equal(second.status, 409, JSON.stringify(second.json));
    assert.equal((await levelAt(stocked))?.committed, 2, "the refused move committed nothing");
    const shipped = await w.admin("POST", `/orders/${a.order.number}/fulfillments`, {});
    assert.equal(shipped.status, 201, JSON.stringify(shipped.json));
    assert.deepEqual(await levelAt(stocked), { on_hand: 3, committed: 0, reserved: 0 }, "five on hand, two shipped: three left, nothing committed");
    assert.deepEqual(await w.violations(), []);
  });

  test("an order that holds its stock still moves it with the units, and the destination is checked for just those", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const [fo] = (await w.admin("GET", `/orders/${order.number}/fulfillment-orders`)).json.fulfillmentOrders;
    const none = await newLocation("Held none", null);
    assert.equal((await w.admin("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: none })).status, 409);
    const some = await newLocation("Held some", { onHand: 2 });
    const before = await levelAt(first);
    assert.equal((await w.admin("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: some })).status, 200);
    assert.equal((await levelAt(some))?.committed, 2);
    assert.equal((await levelAt(first))?.committed, before!.committed - 2);
    assert.deepEqual(await w.violations(), []);
  });
});
