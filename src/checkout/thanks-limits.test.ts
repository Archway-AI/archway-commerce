// P1-6: the thank-you page is opened by the Stripe session id alone. It shows a gift card's full code only for a day after the card was issued
// (then its last characters), it opens for as long as the signed status link does (90 days from the order), and never once the customer is erased.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { orderGiftCards, orders, products, variants } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("the thank-you page of an order with gift cards", () => {
  let w: OrderWorld;
  const card = { id: randomUUIDv7(), gid: "gid://shopify/ProductVariant/911", title: "$50" };
  const DAY = 24 * 3600 * 1000;
  before(async () => {
    w = await orderWorld("thankslimits");
    const productId = randomUUIDv7();
    await w.db.insert(products).values({ orgId: w.shop.orgId, id: productId, legacyId: 910n, handle: "gift-card", title: "Gift card", isGiftCard: true });
    await w.db.insert(variants).values({ orgId: w.shop.orgId, id: card.id, legacyId: 911n, productId, title: "$50", position: 1, priceMinor: 5000n, currency: "CAD", inventoryTracked: false, requiresShipping: false });
  });
  after(async () => { await w.done(); });

  const bought = async () => {
    const order = await w.place([{ variant: card, quantity: 1 }]);
    const [issued] = await w.db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, order.id)));
    return { order, code: issued.code };
  };
  const thanks = async (sessionId: string) => {
    const res = await w.app.request(`/orders/thanks?session_id=${encodeURIComponent(sessionId)}`);
    return { status: res.status, html: await res.text() };
  };
  const age = async (orderId: string, ms: number) => {
    const at = new Date(Date.now() - ms);
    await w.db.update(orderGiftCards).set({ createdAt: at }).where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, orderId)));
    await w.db.update(orders).set({ placedAt: at }).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, orderId)));
  };

  test("shows the code when the card is new, and only its last characters a day later", async () => {
    const { order, code } = await bought();
    assert.ok((await thanks(order.stripeCheckoutSessionId!)).html.includes(code), "a new card's code is shown");
    await age(order.id, DAY + 60_000);
    const later = await thanks(order.stripeCheckoutSessionId!);
    assert.equal(later.status, 200);
    assert.ok(!later.html.includes(code), "the full code is gone");
    assert.ok(later.html.includes(code.slice(-4)), "its last characters still name the card");
  });

  test("stops opening 90 days after the order", async () => {
    const { order, code } = await bought();
    await age(order.id, 90 * DAY + 60_000);
    const old = await thanks(order.stripeCheckoutSessionId!);
    assert.equal(old.status, 404);
    assert.ok(!old.html.includes(code.slice(-4)));
  });

  test("stops opening once the customer is erased", async () => {
    const { order, code } = await bought();
    await w.ok("POST", `/customers/${order.customerId}/privacy/redact`, { by: "owner", force: true });
    const erased = await thanks(order.stripeCheckoutSessionId!);
    assert.equal(erased.status, 404);
    assert.ok(!erased.html.includes(code));
  });
});
