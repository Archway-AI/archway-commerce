// REV-02: an order whose units are committed at two warehouses has to ship, cancel and un-ship across both. Checkout fills the default
// location first and then the next, so one unit of a variant at each location and an order of two gives a split order.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { takeFromOrder } from "./stock.ts";
import { orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

describe("an order committed at two locations (REV-02)", () => {
  let w: OrderWorld;
  let second: string;
  before(async () => {
    w = await orderWorld("split");
    second = randomUUID();
    await w.t.pool.query("insert into base.cm__locations (org_id, id, name, is_default) values ($1, $2, 'Second warehouse', false)", [w.shop.orgId, second]);
  });
  after(async () => { await w.done(); });

  /** Variant A holds `first` at the default location and `other` at the second, with nothing committed; the ledger says so too. */
  async function stock(first: number, other: number) {
    const q = (sql: string, args: unknown[]) => w.t.pool.query(sql, args);
    await q("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 0) on conflict do nothing", [w.shop.orgId, w.shop.A.id, second]);
    const rows = (await q("select location_id, on_hand, committed from base.cm__inventory_levels where org_id = $1 and variant_id = $2", [w.shop.orgId, w.shop.A.id])).rows;
    for (const row of rows) {
      const want = row.location_id === second ? other : first;
      await q("update base.cm__inventory_levels set on_hand = $4, committed = 0, reserved = 0 where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, w.shop.A.id, row.location_id, want]);
      if (want !== row.on_hand || row.committed !== 0) {
        await q("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, committed_delta, reason) values ($1, gen_random_uuid(), $2, $3, $4, $5, 'correction')",
          [w.shop.orgId, w.shop.A.id, row.location_id, want - row.on_hand, -row.committed]);
      }
    }
  }
  const levels = async () => (await w.t.pool.query("select l.is_default, v.on_hand, v.committed from base.cm__inventory_levels v join base.cm__locations l on l.org_id = v.org_id and l.id = v.location_id where v.org_id = $1 and v.variant_id = $2 order by l.is_default desc", [w.shop.orgId, w.shop.A.id])).rows
    .map((r) => [r.on_hand, r.committed]);
  const lineOf = async (orderId: string) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2", [orderId, w.shop.A.id])).rows[0].id as string;

  // An order with fulfilment orders at two locations ships one fulfilment order at a time (FUL; Shopify's FulfillmentOrder), default location first.
  const fulfilmentOrders = async (number: number) => ((await w.admin("GET", `/orders/${number}/fulfillment-orders`)).json.fulfillmentOrders as { id: string; locationId: string }[])
    .sort((a, b) => Number(b.locationId !== second) - Number(a.locationId !== second));

  test("shipping the whole order takes one unit from each location, one fulfilment order at a time", async () => {
    await stock(1, 1);
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }]);
    assert.deepEqual(await levels(), [[1, 1], [1, 1]]);
    const [atDefault, atSecond] = await fulfilmentOrders(order.number);
    assert.equal((await w.admin("POST", `/orders/${order.number}/fulfillments`, {})).status, 409, "two locations: the caller says which");
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { fulfillmentOrderId: atDefault.id }, 201);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { fulfillmentOrderId: atSecond.id }, 201);
    assert.deepEqual(await levels(), [[0, 0], [0, 0]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("shipping in two parts keeps what remains at each location, and un-shipping puts the units back where they left", async () => {
    await stock(1, 1);
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }]);
    const line = await lineOf(order.id);
    const [atDefault, atSecond] = await fulfilmentOrders(order.number);
    const first = await w.ok("POST", `/orders/${order.number}/fulfillments`, { fulfillmentOrderId: atDefault.id, lines: [{ orderLineId: line, quantity: 1 }] }, 201);
    assert.deepEqual(await levels(), [[0, 0], [1, 1]]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { fulfillmentOrderId: atSecond.id }, 201);
    assert.deepEqual(await levels(), [[0, 0], [0, 0]]);
    await w.ok("POST", `/fulfillments/${first.fulfillment.id}/cancel`, { expectedVersion: first.fulfillment.version });
    assert.deepEqual(await levels(), [[1, 1], [0, 0]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("cancelling the order with restock puts both locations' units back on sale", async () => {
    await stock(1, 1);
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }]);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true, by: "mike" });
    assert.deepEqual(await levels(), [[1, 0], [1, 0]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("cancelling without restock writes off both locations' units", async () => {
    await stock(1, 1);
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }]);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "fraud", restock: false, by: "mike" });
    assert.deepEqual(await levels(), [[0, 0], [0, 0]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("an edit that takes a line down by two releases both locations", async () => {
    await stock(1, 1);
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }]);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "remove", lineId: await lineOf(order.id) }] }, 201);
    assert.deepEqual(await levels(), [[1, 0], [1, 0]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("a CANCEL refund releases committed units at both warehouses", async () => {
    await stock(1, 1);
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }]);
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: await lineOf(order.id), quantity: 2, restockType: "CANCEL" }],
    }, 201);
    assert.deepEqual(await levels(), [[1, 0], [1, 0]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("shipping after a partial CANCEL refund uses the remaining warehouse", async () => {
    await stock(1, 1);
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }]);
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: await lineOf(order.id), quantity: 1, restockType: "CANCEL" }],
    }, 201);
    // The partial CANCEL refund closes the lowest-ranked fulfilment order (second) and releases its commitment there,
    // keeping both the open fulfilment order and the remaining committed stock at the default warehouse.
    assert.deepEqual(await levels(), [[1, 1], [1, 0]]);
    const open = (await fulfilmentOrders(order.number)).filter((fo: any) => fo.status === "open");
    assert.deepEqual(open.map((fo) => fo.locationId), [w.shop.locationId]);
    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    assert.equal(made.fulfillment.locationId, w.shop.locationId);
    assert.deepEqual(await levels(), [[0, 0], [1, 0]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("partial CANCEL refund and takeFromOrder follow location rank regardless of whether the secondary warehouse UUID sorts before or after the default", async () => {
    const lowUuid = "00000000-0000-4000-8000-000000000001";
    const highUuid = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    assert.ok(lowUuid < w.shop.locationId && w.shop.locationId < highUuid);
    for (const [idx, locId] of [lowUuid, highUuid].entries()) {
      await w.t.pool.query("insert into base.cm__locations (org_id, id, name, is_default) values ($1, $2, $3, false)", [w.shop.orgId, locId, `Secondary ${idx}`]);
    }
    const setStockB = async (locId: string, want: number) => {
      await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 0) on conflict do nothing", [w.shop.orgId, w.shop.B.id, locId]);
      const prev = (await w.t.pool.query("select on_hand, committed from base.cm__inventory_levels where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, w.shop.B.id, locId])).rows[0];
      await w.t.pool.query("update base.cm__inventory_levels set on_hand = $4, committed = 0, reserved = 0 where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.orgId, w.shop.B.id, locId, want]);
      if (want !== prev.on_hand || prev.committed !== 0) {
        await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, committed_delta, reason) values ($1, gen_random_uuid(), $2, $3, $4, $5, 'correction')",
          [w.shop.orgId, w.shop.B.id, locId, want - prev.on_hand, -prev.committed]);
      }
    };
    const readLevelsB = async (ids: string[]) => new Map((await w.t.pool.query(
      "select location_id, on_hand, committed from base.cm__inventory_levels where org_id = $1 and variant_id = $2 and location_id = any($3::uuid[])",
      [w.shop.orgId, w.shop.B.id, ids],
    )).rows.map((r) => [r.location_id, [r.on_hand, r.committed]]));
    try {
      for (const extra of [lowUuid, highUuid]) {
        await setStockB(w.shop.locationId, 1);
        await setStockB(second, 0);
        await setStockB(lowUuid, extra === lowUuid ? 1 : 0);
        await setStockB(highUuid, extra === highUuid ? 1 : 0);
        const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
        const lineB = (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2", [order.id, w.shop.B.id])).rows[0].id as string;
        const ordered = await takeFromOrder(w.db, w.shop.orgId, order.id, w.shop.B.id, 2);
        assert.deepEqual(ordered.map((p) => p.locationId), [w.shop.locationId, extra], `takeFromOrder ranks default before ${extra}`);
        await w.ok("POST", `/orders/${order.number}/refunds`, {
          refundLineItems: [{ lineItemId: lineB, quantity: 1, restockType: "CANCEL" }],
        }, 201);
        const byLoc = await readLevelsB([w.shop.locationId, extra]);
        assert.deepEqual(byLoc.get(w.shop.locationId), [1, 1], `default stays committed for ${extra}`);
        assert.deepEqual(byLoc.get(extra), [1, 0], `secondary ${extra} is released`);
        const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
        assert.equal(made.fulfillment.locationId, w.shop.locationId);
        const afterShip = await readLevelsB([w.shop.locationId, extra]);
        assert.deepEqual(afterShip.get(w.shop.locationId), [0, 0]);
        assert.deepEqual(afterShip.get(extra), [1, 0]);
        assert.deepEqual(await w.violations(), []);
      }
    } finally {
      await w.t.pool.query("update base.cm__locations set active = false where org_id = $1 and id = any($2::uuid[])", [w.shop.orgId, [lowUuid, highUuid]]);
    }
  });

  // Automatic fulfilment of an order that ships from two places makes one fulfilment per fulfilment order.
  describe("autoFulfill ALL on an order committed at two locations", () => {
    // The default holds high-risk orders until Stripe has rated the charge (Settings > Orders, risk); these tests are about the fulfilment, so that hold is off.
    const auto = async (autoFulfill: "ALL" | "NONE") => { await w.ok("PUT", "/order-risk-settings", { holdHighRiskOrders: false }); return w.ok("PATCH", "/checkout-settings", { autoFulfill }); };
    const orderOf = async (id: string) => (await w.t.pool.query("select fulfillment_status, attention_reason from base.cm__orders where id = $1", [id])).rows[0];
    const fulfilments = async (id: string) => (await w.t.pool.query("select fulfillment_order_id, location_id, provider, status from base.cm__fulfillments where order_id = $1 order by location_id", [id])).rows;

    test("a paid order whose units sit at two locations is fulfilled at both, from the default checkout path", async () => {
      await stock(1, 1);
      await auto("ALL");
      try {
        const order = await w.place([{ variant: w.shop.A, quantity: 2 }]);
        const row = await orderOf(order.id);
        assert.equal(row.fulfillment_status, "fulfilled");
        assert.equal(row.attention_reason, null, "nothing to flag");
        const made = await fulfilments(order.id);
        assert.equal(made.length, 2, "one fulfilment per fulfilment order");
        assert.deepEqual(made.map((f) => f.provider), ["manual", "manual"]);
        assert.equal(new Set(made.map((f) => f.fulfillment_order_id)).size, 2);
        assert.deepEqual(await levels(), [[0, 0], [0, 0]]);
        assert.deepEqual(await w.violations(), []);
      } finally { await auto("NONE"); }
    });

    test("one fulfilment order on hold: the other is fulfilled, and the order says on its flag that automatic fulfilment did not finish", async () => {
      await stock(1, 1);
      const order = await w.place([{ variant: w.shop.A, quantity: 2 }], { paid: false });
      const [atDefault, atSecond] = await fulfilmentOrders(order.number);
      await w.ok("POST", `/fulfillment-orders/${atSecond.id}/hold`, { reason: "other" }, 200);
      await auto("ALL");
      try {
        const [started] = (await w.t.pool.query("select stripe_checkout_session_id sid, stripe_payment_intent_id pi, checkout_id, total_minor from base.cm__orders where id = $1", [order.id])).rows;
        const settled = stripeEvent("checkout.session.async_payment_succeeded", sessionObject({ checkoutId: started.checkout_id, orgId: w.shop.orgId, sessionId: started.sid, amountTotal: Number(started.total_minor), paymentIntent: started.pi }));
        assert.equal((await deliver(w.app, w.shop.orgId, settled)).status, 200);
        const row = await orderOf(order.id);
        assert.equal(row.fulfillment_status, "partial");
        assert.match(row.attention_reason, /Automatic fulfilment did not run \(fulfilment order \d+\): .*on hold/, "the order says so");
        const made = await fulfilments(order.id);
        assert.deepEqual(made.map((f) => f.fulfillment_order_id), [atDefault.id], "the fulfilment order that was not on hold is fulfilled");
        assert.deepEqual(await w.violations(), []);
      } finally { await auto("NONE"); }
    });
  });
});
