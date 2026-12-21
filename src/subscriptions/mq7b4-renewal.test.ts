// A renewal whose stock comes from two locations can be fulfilled from the admin. The renewal order gets its fulfilment orders
// when it is billed, one per location its stock was committed at, as a checkout's order does.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { stripeEvent } from "../checkout/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world } from "./test-support.ts";
import { sellingPlans } from "../db/schema.ts";

describe("split renewals", () => {
  let w: Awaited<ReturnType<typeof world>>;
  let restoreLog: () => void;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("mq7b4renew");
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  test("P2-7: a renewal split over two locations has a stored fulfilment order at each, and each can be fulfilled", async () => {
    const q = (text: string, args: unknown[] = []) => w.t.pool.query(text, [w.shop.orgId, ...args]);
    const [plan] = await w.t.db.select().from(sellingPlans);
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }]);
    const started = await startCheckout(w, cart);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started))).status, 200);

    // The default location has one unit of B left to commit; a second location has the rest.
    const { rows: [main] } = await q("select location_id from base.cm__inventory_levels where org_id = $1 and variant_id = $2", [w.shop.B.id]);
    await q("update base.cm__inventory_levels set on_hand = committed + reserved + 1 where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.B.id, main.location_id]);
    const second = crypto.randomUUID();
    await q("insert into base.cm__locations (org_id, id, name, is_default, fulfillment_priority) values ($1, $2, 'Warehouse 2', false, 100)", [second]);
    await q("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50)", [w.shop.B.id, second]);

    // The invoice is what the contract's lines and delivery come to, so the renewal is not held for a mismatch.
    const { rows: [contract] } = await q("select lines, delivery_price_minor from base.cm__subscription_contracts where org_id = $1", []);
    const total = (contract.lines as { unitMinor: string; quantity: number }[]).reduce((n, l) => n + Number(l.unitMinor) * l.quantity, 0) + Number(contract.delivery_price_minor);
    const renewal = invoiceObject(w, started.checkout.id, { id: "in_mq7b4_split", total, intent: "pi_mq7b4_split" });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", renewal))).status, 200);
    const { rows: [order] } = await q("select id, number from base.cm__orders where org_id = $1 and stripe_invoice_id = 'in_mq7b4_split'");
    assert.ok(order, "the renewal made an order");

    const stored = (await q("select location_id from base.cm__fulfillment_orders where org_id = $1 and order_id = $2 order by location_id", [order.id])).rows.map((r) => r.location_id);
    assert.deepEqual(stored, [main.location_id, second].sort(), "one stored fulfilment order per location the stock came from");

    const res = await w.admin(`/orders/${order.number}/fulfillment-orders`, {}, "GET");
    const fos = ((await res.json()) as { fulfillmentOrders: { id: string | null; locationId: string; lineItems: { orderLineId: string; remainingQuantity: number }[] }[] }).fulfillmentOrders;
    assert.equal(fos.length, 2);
    for (const fo of fos) {
      assert.ok(fo.id, "the admin card is a stored fulfilment order, so it offers Fulfill");
      const body = { lineItemsByFulfillmentOrder: [{ fulfillmentOrderId: fo.id, fulfillmentOrderLineItems: fo.lineItems.map((l) => ({ id: l.orderLineId, quantity: l.remainingQuantity })) }] };
      const shipped = await w.admin(`/orders/${order.id}/fulfillments`, body);
      assert.equal(shipped.status, 201, await shipped.text());
    }
  });

  test("P2-7: a renewal billed before this fix (no stored fulfilment order) is fulfilled from each planned card by naming its location", async () => {
    const q = (text: string, args: unknown[] = []) => w.t.pool.query(text, [w.shop.orgId, ...args]);
    const { rows: [contract] } = await q("select lines, delivery_price_minor from base.cm__subscription_contracts where org_id = $1", []);
    const total = (contract.lines as { unitMinor: string; quantity: number }[]).reduce((n, l) => n + Number(l.unitMinor) * l.quantity, 0) + Number(contract.delivery_price_minor);
    const { rows: [main] } = await q("select location_id from base.cm__inventory_levels l join base.cm__locations c on c.org_id = l.org_id and c.id = l.location_id where l.org_id = $1 and l.variant_id = $2 and c.is_default", [w.shop.B.id]);
    await q("update base.cm__inventory_levels set on_hand = committed + reserved + 1 where org_id = $1 and variant_id = $2 and location_id = $3", [w.shop.B.id, main.location_id]);
    const renewal = invoiceObject(w, (await q("select checkout_id from base.cm__subscription_contracts where org_id = $1", [])).rows[0].checkout_id, { id: "in_mq7b4_old", total, intent: "pi_mq7b4_old", periodEnd: Math.floor(Date.UTC(2027, 1, 6) / 1000) });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", renewal))).status, 200);
    const { rows: [order] } = await q("select id, number from base.cm__orders where org_id = $1 and stripe_invoice_id = 'in_mq7b4_old'");
    // What the code before this fix left: the order and its committed stock, no fulfilment order.
    await q("delete from base.cm__fulfillment_order_lines where org_id = $1 and order_id = $2", [order.id]);
    await q("delete from base.cm__outbox where org_id = $1 and topic = 'fulfillment_orders/order_routing_complete' and payload #>> '{fulfillment_order,order_id}' = (select legacy_id::text from base.cm__orders where org_id = $1 and id = $2)", [order.id]);
    await q("delete from base.cm__fulfillment_orders where org_id = $1 and order_id = $2", [order.id]);

    const planned = ((await (await w.admin(`/orders/${order.number}/fulfillment-orders`, {}, "GET")).json()) as { fulfillmentOrders: { id: string | null; locationId: string; supportedActions: string[]; lineItems: { orderLineId: string; remainingQuantity: number }[] }[] }).fulfillmentOrders;
    assert.equal(planned.length, 2);
    for (const fo of planned) {
      assert.equal(fo.id, null, "a planned card");
      assert.ok(fo.supportedActions.includes("create_fulfillment"));
      const shipped = await w.admin(`/orders/${order.id}/fulfillments`, { locationId: fo.locationId, lines: fo.lineItems.map((l) => ({ orderLineId: l.orderLineId, quantity: l.remainingQuantity })) });
      assert.equal(shipped.status, 201, await shipped.text());
    }
  });
});
