// A market order is fulfilled like any other. The fulfilment order is placed, the shipment takes tracking and
// events, the order reaches fulfilled, and the money on the order stays what the checkout froze: its own currency, the shop currency and the rate.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orders } from "../db/schema.ts";
import { cartIn, marketWorld, pay, startCheckout } from "./test-support.ts";
import type { MarketWorld } from "./test-support.ts";

let w: MarketWorld;
before(async () => { w = await marketWorld("mq7bful"); });
after(async () => { await w.done(); });

describe("fulfilment and tracking work for a market order, in the order's currency and at its frozen rate", () => {
  test("a CAD order is shipped with tracking and delivered; its money and rate are untouched and the events carry CAD", async () => {
    const order = await pay(w, (await startCheckout(w, await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 2 }]))).checkout, 801);
    assert.equal(order.currency, "CAD");
    const frozen = { currency: order.currency, shopCurrency: order.shopCurrency, rate: order.exchangeRate, total: order.totalMinor, shopTotal: order.shopTotalMinor, shipping: order.shippingMinor, shopShipping: order.shopShippingMinor };
    assert.equal(frozen.shopCurrency, "USD");
    assert.ok(frozen.shopShipping !== null || frozen.shipping === 0n, "the shipping line has its shop-currency figure");

    const fos = (await w.admin("GET", `/orders/${order.number}/fulfillment-orders`)).json.fulfillmentOrders as { id: string; status: string; lineItems: { totalQuantity: number }[] }[];
    assert.deepEqual(fos.map((f) => [f.status, f.lineItems[0].totalQuantity]), [["open", 2]]);

    const made = await w.ok("POST", `/orders/${order.number}/fulfillments`, { trackingNumber: "1Z999AA10123456784", trackingCompany: "UPS" }, 201);
    assert.deepEqual([made.fulfillment.tracking.number, made.fulfillment.tracking.company], ["1Z999AA10123456784", "UPS"]);
    await w.ok("POST", `/fulfillments/${made.fulfillment.id}/events`, { status: "DELIVERED", message: "Left at the door" }, 201);

    const [fresh] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.equal(fresh.fulfillmentStatus, "fulfilled");
    assert.deepEqual(
      { currency: fresh.currency, shopCurrency: fresh.shopCurrency, rate: fresh.exchangeRate, total: fresh.totalMinor, shopTotal: fresh.shopTotalMinor, shipping: fresh.shippingMinor, shopShipping: fresh.shopShippingMinor },
      frozen, "shipping and tracking do not change the order's money, currency or frozen rate");
    const fulfilled = (await w.events("orders/fulfilled")).filter((p) => p.id === Number(order.legacyId) || String(p.id) === order.legacyId.toString());
    assert.equal(fulfilled.length, 1);
    assert.equal(fulfilled[0].currency, "CAD");
    assert.deepEqual(await w.violations(), []);
  });
});
