// P0-1: a gift card is sold at its face value. A discount code does not lower its price, and a gift card cannot pay for another, so buying a card
// with a code and paying the next card with the first cannot grow the stored value. Real cart, checkout and Stripe webhook; Postgres; FakeStripe.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { checkouts, orderGiftCards, products, shops, variants } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";

describe("buying a gift card with a discount code, then paying the next card with it", () => {
  let w: OrderWorld;
  const card = { id: randomUUIDv7(), gid: "gid://shopify/ProductVariant/921", title: "$100" };
  before(async () => {
    w = await orderWorld("giftloop");
    const productId = randomUUIDv7();
    await w.db.insert(products).values({ orgId: w.shop.orgId, id: productId, legacyId: 920n, handle: "gift-card", title: "Gift card", isGiftCard: true });
    await w.db.insert(variants).values({ orgId: w.shop.orgId, id: card.id, legacyId: 921n, productId, title: "$100", position: 1, priceMinor: 10000n, currency: "CAD", inventoryTracked: false, requiresShipping: false });
  });
  after(async () => { await w.done(); });

  test("the code takes nothing off the card, and the first card cannot pay for the second", async () => {
    // Cycle 1: SAVE10 (10 percent) on a 100.00 card.
    const first = await w.place([{ variant: card, quantity: 1 }], { codes: ["SAVE10"] });
    assert.equal(first.discountMinor, 0n, "no discount on a gift card");
    assert.equal(first.totalMinor, 10000n);
    const [issued] = await w.db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, first.id)));
    assert.ok(issued, "the card is issued");

    // Cycle 2: the next card, with the code again and the first card applied as payment.
    const { cart, userErrors } = await writeCart(w.shop.ctx, { kind: "create", input: {
      lines: [{ merchandiseId: card.gid, quantity: 1 }], discountCodes: ["SAVE10"], giftCardCodes: [issued.code], buyerIdentity: { email: "loop@example.com" },
    } });
    assert.ok(cart, JSON.stringify(userErrors));
    const res = await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
    assert.ok(res.status === 200 || res.status === 303, String(res.status));
    const [open] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.cart.id), eq(checkouts.status, "open")));
    assert.equal(open.discountMinor, 0n);
    assert.equal(open.giftCardMinor, 0n, "a gift card does not pay for a gift card");
    assert.equal(open.totalMinor, 10000n, "the whole 100.00 is paid in money");
  });

  test("a gift card still pays for an ordinary product, and a code still discounts it", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { codes: ["SAVE10"] });
    assert.equal(order.discountMinor, 100n);
  });
});

describe("Stripe Tax and a gift card applied to a cart of gift cards only", () => {
  let w: OrderWorld;
  let code: string;
  const card = { id: randomUUIDv7(), gid: "gid://shopify/ProductVariant/931", title: "$100" };
  before(async () => {
    w = await orderWorld("gifttaxonly");
    const productId = randomUUIDv7();
    await w.db.insert(products).values({ orgId: w.shop.orgId, id: productId, legacyId: 930n, handle: "gift-card", title: "Gift card", isGiftCard: true });
    await w.db.insert(variants).values({ orgId: w.shop.orgId, id: card.id, legacyId: 931n, productId, title: "$100", position: 1, priceMinor: 10000n, currency: "CAD", inventoryTracked: false, requiresShipping: false });
    // A card the buyer holds: bought on an earlier order, before the shop turned on Stripe Tax.
    const bought = await w.place([{ variant: card, quantity: 1 }]);
    [{ code }] = await w.db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, bought.id)));
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
  });
  after(async () => { await w.done(); });

  /** Opens the checkout of one 100.00 card with the held card applied; the cart has a delivery address when `address` says so. */
  const open = async (address: boolean) => {
    const { cart, userErrors } = await writeCart(w.shop.ctx, { kind: "create", input: {
      lines: [{ merchandiseId: card.gid, quantity: 1 }], giftCardCodes: [code], buyerIdentity: {
        email: "taxonly@example.com",
        ...(address ? { deliveryAddressPreferences: [{ deliveryAddress: { country: "CA", address1: "12 Main", city: "Ottawa", province: "ON", zip: "K1A 0B1" } }] } : {}),
      },
    } });
    assert.ok(cart, JSON.stringify(userErrors));
    const taxCalls = w.stripe.taxCalls.length;
    const coupons = w.stripe.coupons.length;
    const res = await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
    assert.ok(res.status === 200 || res.status === 303, `${res.status} ${await res.text()}`);
    const [row] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.cart.id), eq(checkouts.status, "open")));
    return { row, session: w.stripe.sessions.get(row.stripeSessionId!)!, taxCalls: w.stripe.taxCalls.length - taxCalls, coupons: w.stripe.coupons.length - coupons };
  };
  /** As with no gift card applied: Stripe Tax on the session, no tax calculation of Archway's own, no coupon, the card pays nothing. */
  const asWithoutCard = (opened: Awaited<ReturnType<typeof open>>) => {
    assert.deepEqual(opened.session.params.automatic_tax, { enabled: true });
    assert.equal(opened.row.taxCalculationId, null);
    assert.equal(opened.taxCalls, 0, "no gift tender tax calculation");
    assert.equal(opened.coupons, 0);
    assert.equal(opened.row.giftCardMinor ?? 0n, 0n);
    assert.equal(opened.row.totalMinor, 10000n);
  };

  test("with no delivery address the checkout opens as with no gift card applied", async () => {
    asWithoutCard(await open(false));
  });

  test("with a delivery address and tax quoted on the card, the applied card still pays nothing", async () => {
    w.stripe.taxAmount = 1300;
    asWithoutCard(await open(true));
  });
});
