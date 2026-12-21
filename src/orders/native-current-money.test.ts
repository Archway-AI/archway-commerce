// NATIVEMONEY1 items 4 to 6: a native order's current money after refunds and after a taxed edit, as Admin GraphQL and the order webhook show it.
// Shopify's rules (Admin GraphQL 2026-10 Order; REST Order sample #1001, two of three lines refunded): the current subtotal is the line items after
// discounts, less what refunds took off them; the current discounts lose the discount on the units refunded; the current shipping loses the
// shipping refunded; the current tax follows edits and refunds; an edit's tax is tax, never subtotal. Every expected figure is worked by hand.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, test } from "node:test";
import { eq } from "drizzle-orm";
import { placeOrder } from "../checkout/invariants-cross-row-test-support.ts";
import type { Db } from "../db/client.ts";
import { inventoryAdjustments, inventoryLevels, shops, variants } from "../db/schema.ts";
import { renderPayload } from "../events/shopify/render.ts";
import "../events/shopify/orders.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

let w: OrderWorld;
before(async () => {
  w = await orderWorld("nm1current", { stockA: 50 });
  await w.t.pool.query("update base.cm__shops set flat_shipping_minor = 41 where org_id = $1", [w.shop.orgId]);
});
after(async () => { await w.done(); });

/** The order's current money in minor units: Admin GraphQL's current subtotal and total, then the orders/updated webhook's current fields. */
async function current(legacyId: bigint) {
  const r = await w.app.request("/admin/api/2026-10/graphql.json", { method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
    body: JSON.stringify({ query: "query($id: ID!) { order(id: $id) { currentSubtotalPriceSet { shopMoney { amount } } currentTotalPriceSet { shopMoney { amount } } } }",
      variables: { id: `gid://shopify/Order/${legacyId}` } }) });
  const { order } = ((await r.json()) as { data: { order: Json } }).data;
  const body = await renderPayload({ db: w.t.db as Db, orgId: w.shop.orgId, topic: "orders/updated", shopDomain: "test.myshopify.com", metafieldNamespaces: [], at: new Date() },
    { id: String(legacyId) }) as Json;
  const cents = (amount: string) => Math.round(Number(amount) * 100);
  return {
    gqlSubtotal: cents(order.currentSubtotalPriceSet.shopMoney.amount), gqlTotal: cents(order.currentTotalPriceSet.shopMoney.amount),
    subtotal: cents(body.current_subtotal_price), subtotalSet: cents(body.current_subtotal_price_set.shop_money.amount),
    discounts: cents(body.current_total_discounts), discountsSet: cents(body.current_total_discounts_set.shop_money.amount),
    shipping: cents(body.current_shipping_price_set.shop_money.amount),
    tax: cents(body.current_total_tax), taxSet: cents(body.current_total_tax_set.shop_money.amount),
    total: cents(body.current_total_price),
  };
}
const all = (subtotal: number, discounts: number, shipping: number, tax: number, total: number) => ({
  gqlSubtotal: subtotal, gqlTotal: total, subtotal, subtotalSet: subtotal, discounts, discountsSet: discounts, shipping, tax, taxSet: tax, total,
});
const refund = (number: number, body: Json) => w.ok("POST", `/orders/${number}/refunds`, { reason: "nm1", ...body }, 201);

test("item 4: a partial refund, then a full refund of every line and the shipping, bring every current figure down to 0", async () => {
  // A 20.00 and B 10.00 with SAVE10 (A 2.00 off, B 1.00 off: 27.00), shipping 0.41. Tax: A 1.80, B 0.90, shipping 0.04 (2.74). Total 30.15.
  const o = await placeOrder(w, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }],
    { codes: ["SAVE10"], tax: 274, shippingTax: 4, lineTax: { [w.shop.A.id]: 180, [w.shop.B.id]: 90 } });
  const line = (variant: { id: string }) => o.lines.find((l) => l.variantId === variant.id)!.id;
  assert.deepEqual(await current(o.legacyId), all(2700, 300, 41, 274, 3015));
  // B refunded: its 9.00 and its 0.90 tax. Subtotal 27.00 - 9.00 = 18.00; discounts 3.00 - 1.00 = 2.00; tax 2.74 - 0.90 = 1.84;
  // total 18.00 + 0.41 + 1.84 = 20.25.
  await refund(o.number, { refundLineItems: [{ lineItemId: line(w.shop.B), quantity: 1, restockType: "NO_RESTOCK" }] });
  assert.deepEqual(await current(o.legacyId), all(1800, 200, 41, 184, 2025));
  // A and all the shipping refunded: nothing is left.
  await refund(o.number, { refundLineItems: [{ lineItemId: line(w.shop.A), quantity: 1, restockType: "NO_RESTOCK" }], shipping: { fullRefund: true } });
  assert.deepEqual(await current(o.legacyId), all(0, 0, 0, 0, 0));
});

test("items 5 and 6: a taxed edit adds its tax to the current tax, not to the current subtotal", async () => {
  // One item at 5.00 with 0.50 tax, shipping 0.41 (no tax on it): total 5.91.
  const variantId = randomUUIDv7();
  const [{ productId }] = await w.db.select({ productId: variants.productId }).from(variants).where(eq(variants.id, w.shop.B.id));
  await w.db.insert(variants).values({ orgId: w.shop.orgId, id: variantId, legacyId: 13n, productId, title: "Mini", position: 13, priceMinor: 500n, currency: "CAD" });
  await w.db.insert(inventoryLevels).values({ orgId: w.shop.orgId, variantId, locationId: w.shop.locationId, onHand: 10 });
  await w.db.insert(inventoryAdjustments).values({ orgId: w.shop.orgId, id: randomUUIDv7(), variantId, locationId: w.shop.locationId, onHandDelta: 10, reason: "seed" });
  const mini = { id: variantId, gid: "gid://shopify/ProductVariant/13", title: "Mini" };
  const o = await placeOrder(w, [{ variant: mini, quantity: 1 }], { tax: 50, shippingTax: 0, lineTax: { [variantId]: 50 } });
  assert.deepEqual(await current(o.legacyId), all(500, 0, 41, 50, 591));
  // The edit takes it to two: 5.00 more and 0.50 more tax (Stripe Tax at 10%), a price difference of 5.50.
  await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
  w.stripe.taxRateBps = 1000;
  const s = (await w.ok("POST", `/orders/${o.number}/edit-sessions`, { by: "nm1" }, 201)).calculatedOrder as Json;
  await w.ok("PUT", `/edit-sessions/${s.id}/line-items/${o.lines[0].id}/quantity`, { quantity: 2 }, 200);
  const done = await w.ok("POST", `/edit-sessions/${s.id}/commit`, { by: "nm1", collectBalance: "later" }, 201);
  assert.deepEqual([done.orderEdit.priceDifferenceMinor, done.orderEdit.taxDifferenceMinor], ["550", "50"]);
  // Subtotal 10.00, tax 1.00, shipping 0.41: total 11.41.
  assert.deepEqual(await current(o.legacyId), all(1000, 0, 41, 100, 1141));
});
