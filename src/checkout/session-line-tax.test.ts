// VFREF M4. A standard checkout.session.completed event leaves the session's line items out (Stripe expands them only on request, and an event
// cannot be expanded: https://docs.stripe.com/expand#expansion-with-webhooks). With Stripe Tax on the session, the order must still take each
// line's own tax from Stripe, so a refund of an untaxed line returns no tax. The webhook route lists them through the shop's Stripe port.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { orderLines, orders, shops } from "../db/schema.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

let t: Awaited<ReturnType<typeof testDatabase>>;
let shop: Shop;
before(async () => { t = await testDatabase("line_tax"); shop = await seedShop(t.db, { stockA: 50 }); await t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, shop.orgId)); });
after(async () => { await t.drop(); });

async function placeTaxed(stripe: FakeStripe, pages: number) {
  const app = testApp(t.db, fakeDeps(stripe));
  const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 1 }]);
  const lines = c.checkout.lines as { lineId: string; variantId: string }[];
  const taxOf = (l: { variantId: string }) => (l.variantId === shop.A.id ? 130 : 0); // A is taxed, B is not
  const tax = lines.reduce((s, l) => s + taxOf(l), 0);
  // Stripe's list, in pages of `pages` items: the route must follow has_more to the end.
  stripe.sessionLineItems.set(c.sessionId, lines.map((l, i) => ({ id: `li_${i}`, metadata: { cart_line_id: l.lineId }, amount_tax: taxOf(l) })));
  stripe.lineItemPage = pages;
  const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) + tax, tax: { amount: tax }, paymentIntent: `pi_line_tax_${pages}` }));
  assert.equal("line_items" in (event.data.object as object), false, "the event carries no line items, as Stripe sends it");
  assert.equal((await deliver(app, shop.orgId, event)).status, 200);
  const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.stripeCheckoutSessionId, c.sessionId)));
  const rows = await t.db.select().from(orderLines).where(and(eq(orderLines.orgId, shop.orgId), eq(orderLines.orderId, order.id))).orderBy(asc(orderLines.sku));
  return { order, taxes: new Map(rows.map((r) => [r.variantId, r.taxMinor])) };
}

test("each line keeps Stripe's own tax when the completed event has no line items", async () => {
  const { order, taxes } = await placeTaxed(new FakeStripe(), 100);
  assert.equal(order.taxMinor, 130n);
  assert.deepEqual([taxes.get(shop.A.id), taxes.get(shop.B.id)], [130n, 0n], "not prorated across the untaxed line");
});

test("a list longer than one page is followed to the end", async () => {
  const stripe = new FakeStripe();
  const { taxes } = await placeTaxed(stripe, 1);
  assert.deepEqual([taxes.get(shop.A.id), taxes.get(shop.B.id)], [130n, 0n]);
  assert.ok(stripe.lineItemCalls.length >= 1);
});
