// REV-02: an order whose units are committed at two warehouses has to ship, cancel and un-ship across both. Checkout fills the default
// location first and then the next, so one unit of a variant at each location and an order of two gives a split order.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { deliver, newCart, sessionObject, stripeEvent } from "../checkout/test-support.ts";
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

// Split shipping (db/0893): a cart in two shipping profiles is two shipments. The order keeps a shipping line per shipment that adds up to its
// shipping, and each shipment has a fulfilment order of its own bound to its line, even when both leave from the same location.
describe("an order in two shipments", () => {
  let w: OrderWorld;
  let vase: { id: string; gid: string; title: string };
  before(async () => {
    w = await orderWorld("split_ship");
    const org = w.shop.orgId;
    const q = (text: string, args: unknown[]) => w.t.pool.query(text, args);
    const productId = (await q("insert into base.cm__products (org_id, id, legacy_id, handle, title) values ($1, gen_random_uuid(), 300, 'vase', 'Vase') returning id", [org])).rows[0].id;
    const variantId = (await q("insert into base.cm__variants (org_id, id, legacy_id, product_id, title, position, price_minor, currency) values ($1, gen_random_uuid(), 31, $2, 'Default Title', 1, 1500, 'CAD') returning id", [org, productId])).rows[0].id;
    await q("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 5)", [org, variantId, w.shop.locationId]);
    await q("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 5, 'seed')", [org, variantId, w.shop.locationId]);
    vase = { id: variantId, gid: "gid://shopify/ProductVariant/31", title: "Default Title" };
    const fragile = (await q("insert into base.cm__shipping_profiles (org_id, id, name) values ($1, gen_random_uuid(), 'Fragile') returning id", [org])).rows[0].id;
    await q("insert into base.cm__shipping_profile_products (org_id, profile_id, product_id) values ($1, $2, $3)", [org, fragile, productId]);
    for (const [name, profileId, rate, amount] of [["Canada", null, "Standard", 600], ["Canada fragile", fragile, "Courier", 900]] as const) {
      const zone = (await q("insert into base.cm__shipping_zones (org_id, id, name, countries, profile_id) values ($1, gen_random_uuid(), $2, '{CA}', $3) returning id", [org, name, profileId])).rows[0].id;
      await q("insert into base.cm__shipping_rates (org_id, id, zone_id, name, kind, amount_minor) values ($1, gen_random_uuid(), $2, $3, 'flat', $4)", [org, zone, rate, amount]);
    }
  });
  after(async () => { await w.done(); });

  test("each shipment is a shipping line and a fulfilment order of its own; the lines add up to the order's shipping", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: vase, quantity: 1 }]);
    assert.equal(order.shippingMinor, 1500n);
    const lines = (await w.t.pool.query("select id, group_key, title, price_minor from base.cm__order_shipping_lines where org_id = $1 and order_id = $2 order by price_minor", [w.shop.orgId, order.id])).rows;
    assert.deepEqual(lines.map((l) => [l.title, l.price_minor]), [["Standard", "600"], ["Courier", "900"]]);
    const fos = (await w.t.pool.query(`select f.location_id, f.shipping_line_id, f.shipment_group_key, f.delivery_method, array_agg(ol.product_title) as items
      from base.cm__fulfillment_orders f join base.cm__fulfillment_order_lines l on l.org_id = f.org_id and l.fulfillment_order_id = f.id
      join base.cm__order_lines ol on ol.org_id = l.org_id and ol.id = l.order_line_id
      where f.org_id = $1 and f.order_id = $2 group by f.org_id, f.id order by f.shipment_group_key = 'general' desc`, [w.shop.orgId, order.id])).rows;
    const byKey = new Map(lines.map((l) => [l.group_key, l.id]));
    assert.deepEqual(fos.map((f) => [f.location_id, f.items, f.delivery_method, f.shipping_line_id === byKey.get(f.shipment_group_key)]), [
      [w.shop.locationId, ["Tee"], "SHIPPING", true],
      [w.shop.locationId, ["Vase"], "SHIPPING", true],
    ]);
    const detail = await w.ok("GET", `/orders/${order.number}`, undefined);
    assert.deepEqual(detail.shippingLines.map((l: { title: string; priceMinor: string }) => [l.title, l.priceMinor]), [["Standard", "600"], ["Courier", "900"]]);
    const [created] = await w.rendered("orders/create");
    assert.deepEqual(created.body.shipping_lines.map((l: { title: string; price: string }) => [l.title, l.price]), [["Standard", "6.00"], ["Courier", "9.00"]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("an order in one shipment has one shipping line, and its fulfilment order is bound to it", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }]);
    const lines = (await w.t.pool.query("select id, group_key, price_minor from base.cm__order_shipping_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id])).rows;
    assert.deepEqual(lines.map((l) => [l.group_key, l.price_minor]), [["shipping", "600"]]);
    const fos = (await w.t.pool.query("select shipping_line_id, shipment_group_key from base.cm__fulfillment_orders where org_id = $1 and order_id = $2", [w.shop.orgId, order.id])).rows;
    assert.deepEqual(fos, [{ shipping_line_id: lines[0].id, shipment_group_key: null }]);
    assert.deepEqual(await w.violations(), []);
  });

  test("Stripe's completed event again keeps the split order's shipping lines and its fulfilment orders' bindings as they were", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: vase, quantity: 1 }]);
    const state = async () => ({
      lines: (await w.t.pool.query("select id, group_key, price_minor from base.cm__order_shipping_lines where org_id = $1 and order_id = $2 order by group_key", [w.shop.orgId, order.id])).rows,
      fos: (await w.t.pool.query("select id, shipping_line_id, shipment_group_key from base.cm__fulfillment_orders where org_id = $1 and order_id = $2 order by id", [w.shop.orgId, order.id])).rows,
      orderLines: (await w.t.pool.query("select id, shipment_group_key from base.cm__order_lines where org_id = $1 and order_id = $2 order by id", [w.shop.orgId, order.id])).rows,
    });
    const first = await state();
    assert.equal(first.lines.length, 2);
    assert.ok(first.fos.every((f) => f.shipping_line_id), "every fulfilment order ships a shipment");
    const again = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: order.checkoutId!, orgId: w.shop.orgId, sessionId: order.stripeCheckoutSessionId!, amountTotal: Number(order.totalMinor), paymentStatus: "paid",
      email: order.email ?? "buyer@example.com", paymentIntent: order.stripePaymentIntentId ?? "pi_replay",
    }));
    assert.equal((await deliver(w.app, w.shop.orgId, again)).status, 200);
    assert.deepEqual(await state(), first);
    assert.deepEqual(await w.violations(), []);
  });

  test("the invariants catch shipping lines that do not add up and a fulfilment order bound to another order's shipment", async () => {
    const a = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: vase, quantity: 1 }]);
    const b = await w.place([{ variant: w.shop.A, quantity: 1 }]);
    const names = async () => (await w.violations()).map((v: { invariant: string }) => v.invariant).filter((n: string) => n === "order_shipping_lines_add_up" || n === "fulfillment_order_ships_own_shipment").sort();
    assert.deepEqual(await names(), []);
    const q = (text: string, args: unknown[]) => w.t.pool.query(text, args);
    // The test's owner role can change what the app role may only insert.
    await q("update base.cm__order_shipping_lines set price_minor = price_minor + 1 where org_id = $1 and order_id = $2 and group_key = 'general'", [w.shop.orgId, a.id]);
    const [bLine] = (await q("select id from base.cm__order_shipping_lines where org_id = $1 and order_id = $2", [w.shop.orgId, b.id])).rows;
    const [aFo] = (await q("select id, shipping_line_id from base.cm__fulfillment_orders where org_id = $1 and order_id = $2 and shipment_group_key = 'general'", [w.shop.orgId, a.id])).rows;
    await q("update base.cm__fulfillment_orders set shipping_line_id = $3 where org_id = $1 and id = $2", [w.shop.orgId, aFo.id, bLine.id]);
    try {
      assert.deepEqual(await names(), ["fulfillment_order_ships_own_shipment", "order_shipping_lines_add_up"]);
    } finally {
      await q("update base.cm__fulfillment_orders set shipping_line_id = $3 where org_id = $1 and id = $2", [w.shop.orgId, aFo.id, aFo.shipping_line_id]);
      await q("update base.cm__order_shipping_lines set price_minor = price_minor - 1 where org_id = $1 and order_id = $2 and group_key = 'general'", [w.shop.orgId, a.id]);
    }
    assert.deepEqual(await names(), []);
  });

  test("a free ($0 total) split order still writes one shipping line and one fulfilment order per shipment", async () => {
    await w.t.pool.query("insert into base.cm__discount_codes (org_id, id, code, kind, class, percent_off, combines_with_product, combines_with_order, combines_with_shipping) values ($1, gen_random_uuid(), 'SHIPZERO', 'free_shipping', 'shipping', null, true, true, true) on conflict do nothing", [w.shop.orgId]);
    await w.t.pool.query("update base.cm__discount_codes set combines_with_product = true, combines_with_order = true, combines_with_shipping = true where org_id = $1 and code = 'FREE'", [w.shop.orgId]);
    const cart = await newCart(w.shop, [{ variant: w.shop.B, quantity: 1 }, { variant: vase, quantity: 1 }], ["FREE", "SHIPZERO"], "free-split@example.com", {
      firstName: "Ada", lastName: "Lovelace", address1: "1 Main St", city: "Toronto", country: "CA", province: "ON", zip: "M5V 1A1",
    });
    const review = await w.app.request(`/checkout/${cart.token}?key=${cart.key}`);
    assert.equal(review.status, 200, await review.clone().text());
    const reviewHtml = await review.text();
    const action = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
    const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
    const res = await w.app.request(action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
      body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
    });
    assert.equal(res.status, 303, await res.clone().text());
    const where = res.headers.get("location")!;
    assert.match(where, /\/orders\/thanks\?session_id=free_/);
    const sessionId = new URL(where, "http://shop.test").searchParams.get("session_id")!;
    const [order] = (await w.t.pool.query("select id, total_minor, shipping_minor, shipping_method from base.cm__orders where org_id = $1 and stripe_checkout_session_id = $2", [w.shop.orgId, sessionId])).rows;
    assert.ok(order);
    assert.deepEqual([order.total_minor, order.shipping_minor], ["0", "0"]);
    assert.equal(order.shipping_method?.title, "Standard + Courier");
    const lines = (await w.t.pool.query("select id, group_key, title, price_minor from base.cm__order_shipping_lines where org_id = $1 and order_id = $2 order by group_key = 'general' desc", [w.shop.orgId, order.id])).rows;
    assert.deepEqual(lines.map((l) => [l.title, l.price_minor]), [["Standard", "0"], ["Courier", "0"]]);
    const fos = (await w.t.pool.query("select shipping_line_id, shipment_group_key from base.cm__fulfillment_orders where org_id = $1 and order_id = $2 order by shipment_group_key = 'general' desc", [w.shop.orgId, order.id])).rows;
    const byKey = new Map(lines.map((l) => [l.group_key, l.id]));
    assert.equal(fos.length, 2, "one fulfilment order per shipment even when total is $0");
    assert.ok(fos.every((f) => f.shipping_line_id && f.shipping_line_id === byKey.get(f.shipment_group_key)));
    assert.deepEqual(await w.violations(), []);
  });
});
