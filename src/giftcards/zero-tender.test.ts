// A gift card pays nothing of a gift card line (P0-1). When the cards applied to a cart can pay nothing at all (a physical gift card with free
// shipping, or one beside a fully discounted item), the checkout goes on as with no card applied, in every tax mode: Stripe collects the shipping
// address, the order takes that address, and the zone, region and market checks judge it. Real cart, checkout and webhook; Postgres; FakeStripe.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { writeCart } from "../cart/cart.ts";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { checkouts, discountCodes, orderGiftCards, orders, products, shippingRates, shippingZones, variants } from "../db/schema.ts";
import { marketWorld } from "../markets/test-support.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { issueGiftCard } from "./store.ts";

const OTTAWA = { country: "CA", address1: "12 Old St", city: "Ottawa", province: "ON", zip: "K1A 0B1" };

/** A physical gift card product (it ships) worth `priceMinor` in `currency`. */
async function physicalCard(w: OrderWorld, legacyId: bigint, priceMinor: bigint, currency: string) {
  const productId = randomUUIDv7();
  const id = randomUUIDv7();
  await w.db.insert(products).values({ orgId: w.shop.orgId, id: productId, legacyId, handle: `gift-card-${legacyId}`, title: "Gift card", isGiftCard: true });
  await w.db.insert(variants).values({ orgId: w.shop.orgId, id, legacyId: legacyId + 1n, productId, title: "Card", position: 1, priceMinor, currency, inventoryTracked: false, requiresShipping: true });
  return { id, gid: `gid://shopify/ProductVariant/${legacyId + 1n}` };
}

/** A free shipping zone. */
async function freeZone(w: OrderWorld, countries: string[], regions: string[] = []) {
  const zoneId = randomUUIDv7();
  await w.db.insert(shippingZones).values({ orgId: w.shop.orgId, id: zoneId, name: "Free", countries, regions });
  await w.db.insert(shippingRates).values({ orgId: w.shop.orgId, id: randomUUIDv7(), zoneId, name: "Free", kind: "flat", amountMinor: 0n });
}

/** A held card of CAD 50.00 the buyer applies; returns its code. */
const heldCard = (w: OrderWorld) => withTx(w.db, async (tx) => (await issueGiftCard(tx, w.shop.orgId, {
  initialMinor: 5000, currency: "CAD", codeSha256: null, lastCharacters: null, expiresAt: null, note: null,
}, "test", randomUUIDv7())).code!);

/** Opens the checkout of `lines` with a card applied and the Ottawa address on the cart; returns the open checkout. */
async function open(w: OrderWorld, country: string, lines: { gid: string; quantity: number }[], codes: string[] = []) {
  const { cart, userErrors } = await writeCart({ ...w.shop.ctx, country }, { kind: "create", input: {
    lines: lines.map((l) => ({ merchandiseId: l.gid, quantity: l.quantity })), discountCodes: codes, giftCardCodes: [await heldCard(w)],
    buyerIdentity: { email: "card@example.com", countryCode: country, deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
  } });
  assert.ok(cart, JSON.stringify(userErrors));
  const res = await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
  assert.ok(res.status === 200 || res.status === 303, `${res.status} ${await res.text()}`);
  const [checkout] = await w.db.select().from(checkouts).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.cartId, cart.cart.id), eq(checkouts.status, "open")));
  assert.equal(checkout.giftCardMinor ?? 0n, 0n, "the card pays nothing");
  assert.equal(checkout.giftDeliveryAddress, null, "the cart's address is not taken in place of the one Stripe collects");
  assert.ok(w.stripe.sessions.get(checkout.stripeSessionId!)!.params.shipping_address_collection, "Stripe collects the shipping address");
  return checkout;
}

/** Stripe reports the session paid in full, with the shipping address the shopper gave on Stripe's page. */
async function pay(w: OrderWorld, checkout: typeof checkouts.$inferSelect, address: { country: string; state: string; postalCode: string }) {
  const event = stripeEvent("checkout.session.completed", sessionObject({
    checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: Number(checkout.totalMinor), currency: checkout.currency.toLowerCase(),
    email: "card@example.com", paymentIntent: `pi_zero_${checkout.id}`, address,
  }));
  assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
  const [order] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, checkout.id)));
  const cards = await w.db.select().from(orderGiftCards).where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, order.id)));
  return { order, cards };
}

describe("tax mode none: applied cards that can pay nothing", () => {
  test("a Canadian market cart paid with an address in another market is held and issues no card", async () => {
    // US primary, CA and GB markets, a free rest of world zone, CHECKOUT_SHIPPING_COUNTRIES US, CA. The card is CAD 100.00 in the CA market.
    const w = await marketWorld("zerotmkt", { shippingCountries: ["US", "CA"] });
    try {
      await freeZone(w, ["*"]);
      const card = await physicalCard(w, 940n, 10000n, "USD");
      await w.ok("PUT", `/markets/${w.ca.uuid}/prices`, { prices: [{ variantId: card.gid, price: { amount: "100.00", currencyCode: "CAD" } }] });
      const checkout = await open(w, "CA", [{ gid: card.gid, quantity: 1 }]);
      assert.equal(checkout.totalMinor, 10000n);
      const { order, cards } = await pay(w, checkout, { country: "US", state: "NY", postalCode: "10001" });
      assert.equal(order.shippingAddress?.countryCode, "US", "the address Stripe collected");
      assert.match(order.holdReason ?? "", /shipping address is in US, outside the market/);
      assert.deepEqual(cards, []);
    } finally { await w.done(); }
  });

  describe("a Canadian shop", () => {
    let w: OrderWorld;
    let card: { id: string; gid: string };
    before(async () => { w = await orderWorld("zerotca"); card = await physicalCard(w, 950n, 10000n, "CAD"); });
    after(async () => { await w.done(); });

    test("an order paid with an address outside the zone's regions is held and issues no card", async () => {
      await freeZone(w, ["CA"], ["CA-ON"]);
      const checkout = await open(w, "CA", [{ gid: card.gid, quantity: 1 }]);
      const { order, cards } = await pay(w, checkout, { country: "CA", state: "QC", postalCode: "H2Y 1C6" });
      assert.equal(order.shippingAddress?.provinceCode, "QC", "the address Stripe collected");
      assert.match(order.holdReason ?? "", /outside the regions/);
      assert.deepEqual(cards, []);
    });

    test("a card beside a fully discounted item ships to the address Stripe collected", async () => {
      await w.db.insert(discountCodes).values({ orgId: w.shop.orgId, id: randomUUIDv7(), code: "FREEALL", kind: "percentage", percentOff: "100.00" });
      const checkout = await open(w, "CA", [{ gid: card.gid, quantity: 1 }, { gid: w.shop.B.gid, quantity: 1 }], ["FREEALL"]);
      assert.equal(checkout.totalMinor, 10000n, "the shirt is free; the card is paid in money");
      const { order } = await pay(w, checkout, { country: "CA", state: "ON", postalCode: "M5V 1L9" });
      assert.equal(order.shippingAddress?.zip, "M5V 1L9", "Toronto, the address Stripe collected, not the cart's Ottawa");
    });
  });

  describe("a gift card under Stripe's minimum charge", () => {
    let w: OrderWorld;
    before(async () => { w = await orderWorld("zerotmin"); });
    after(async () => { await w.done(); });

    test("is refused at checkout start, before Stripe", async () => {
      const small = await physicalCard(w, 960n, 30n, "CAD");
      await freeZone(w, ["CA"]);
      const { cart, userErrors } = await writeCart(w.shop.ctx, { kind: "create", input: {
        lines: [{ merchandiseId: small.gid, quantity: 1 }], giftCardCodes: [await heldCard(w)],
        buyerIdentity: { email: "card@example.com", deliveryAddressPreferences: [{ deliveryAddress: OTTAWA }] },
      } });
      assert.ok(cart, JSON.stringify(userErrors));
      const sessions = w.stripe.sessions.size;
      const res = await w.app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
      assert.equal(res.status, 409);
      assert.match(await res.text(), /smallest payment the card processor takes/);
      assert.equal(w.stripe.sessions.size, sessions);
    });
  });
});
