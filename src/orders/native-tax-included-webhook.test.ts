import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { orderStatusLink } from "../customer/crypto.ts";
import { SECRET } from "../customer/test-support.ts";
import { carts, markets, orders, shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { cartIn, startCheckout } from "../markets/test-support.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "./test-support.ts";

describe("native order prices follow the market snapshot", () => {
  let w: OrderWorld;
  let marketId: string;
  before(async () => {
    w = await orderWorld("ntx", { stockA: 50 });
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    marketId = (await w.ok("POST", "/markets", { name: "Canada", primary: true, regions: [{ countryCode: "CA" }],
      currencySettings: { baseCurrency: "CAD" }, priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" } }, 201)).market.uuid;
  });
  after(async () => { await w.done(); });

  async function place(included: boolean) {
    const { orgId } = w.shop;
    await w.db.update(markets).set({ taxInclusive: included }).where(and(eq(markets.orgId, orgId), eq(markets.id, marketId)));
    const cart = await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 3 }]);
    const attributes = [{ key: "taxes_included", value: String(!included) }];
    await w.db.update(carts).set({ attributes }).where(and(eq(carts.orgId, orgId), eq(carts.id, cart.cart.id)));
    const { checkout } = await startCheckout(w, cart);
    assert.equal(checkout.marketId, marketId);
    assert.equal(checkout.taxesIncluded, included);
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: checkout.id, orgId, sessionId: checkout.stripeSessionId!, amountTotal: included ? 6500 : 7090,
      tax: { amount: 590 }, shipping: { amount: 500, tax: 45 }, paymentIntent: `pi_ntx_${checkout.id}`,
    }));
    assert.equal((await deliver(w.app, orgId, event)).status, 200);
    const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, checkout.id)));
    assert.deepEqual(order.attributes, attributes);
    assert.equal(order.taxesIncluded, included);
    const body = (await w.rendered("orders/create")).find((r) => r.body.id === Number(order.legacyId))!.body;
    const response = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST",
      headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
      body: JSON.stringify({ query: `query($id: ID!) { order(id: $id) {
        taxesIncluded subtotalPriceSet { shopMoney { amount } } totalShippingPriceSet { shopMoney { amount } }
        lineItems(first: 10) { nodes { originalUnitPriceSet { shopMoney { amount } } discountedUnitPriceSet { shopMoney { amount } } } }
      } }`, variables: { id: `gid://shopify/Order/${order.legacyId}` } }) });
    const result = await response.json() as Json;
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return { order, body, admin: result.data.order };
  }

  test("inclusive prices on the webhook, Admin API, status page and email include the stored tax even with a false cart attribute", async () => {
    const { order, body, admin } = await place(true);
    assert.deepEqual([order.subtotalMinor, order.shippingMinor], [5455n, 455n]);
    assert.deepEqual([body.taxes_included, body.subtotal_price, body.total_line_items_price, body.total_price, body.total_tax],
      [true, "60.00", "60.00", "65.00", "5.90"]);
    assert.deepEqual([body.line_items[0].price, body.shipping_lines[0].price, body.current_subtotal_price, body.current_shipping_price_set.shop_money.amount],
      ["20.00", "5.00", "60.00", "5.00"]);
    assert.deepEqual([admin.taxesIncluded, Number(admin.subtotalPriceSet.shopMoney.amount), Number(admin.totalShippingPriceSet.shopMoney.amount)], [true, 60, 5]);
    assert.deepEqual(admin.lineItems.nodes.map((l: Json) => [Number(l.originalUnitPriceSet.shopMoney.amount), Number(l.discountedUnitPriceSet.shopMoney.amount)]), [[20, 20], [20, 20]]);
    const url = orderStatusLink("http://archway.test", SECRET, order, new Date(w.c.clock.now));
    const html = await (await w.app.request(url)).text();
    assert.match(html, /Included tax.*5\.90/);
    assert.match(html, /Subtotal.*60\.00/);
    await settleBackgroundEmails();
    const email = w.mailbox.sent.find((m) => m.to === order.email);
    assert.ok(email);
    assert.match(email.text, /Included tax.*5\.90/);
    assert.match(email.text, /Subtotal.*60\.00/);
  });

  test("added lines change the current gross subtotal and leave the placed subtotal intact", async () => {
    const { order } = await place(true);
    w.stripe.taxRateBps = 1000;
    const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "admin" }, 201);
    const path = `/edit-sessions/${calculatedOrder.id}`;
    await w.ok("POST", path + "/variants", { variantId: w.shop.B.id, quantity: 1 }, 201);
    await w.ok("POST", path + "/commit", { collectBalance: "later" }, 201);
    const body = (await w.rendered("orders/updated")).find((r) => r.body.id === Number(order.legacyId))!.body;
    assert.deepEqual([body.subtotal_price, body.total_line_items_price, body.total_price, body.current_subtotal_price, body.current_total_price],
      ["60.00", "60.00", "65.00", "70.00", "75.00"]);
    assert.deepEqual(body.line_items.map((l: Json) => l.price).sort(), ["10.00", "20.00", "20.00"]);
    w.stripe.taxRateBps = null;
  });

  test("a true cart attribute cannot turn an exclusive order inclusive", async () => {
    const { body, admin } = await place(false);
    assert.deepEqual([body.taxes_included, admin.taxesIncluded, body.total_price, body.line_items[0].price], [false, false, "70.90", "20.00"]);
  });
});
