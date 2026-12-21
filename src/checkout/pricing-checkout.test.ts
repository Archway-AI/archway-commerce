// The pricing engine through the checkout and the order: scheduled sale prices, automatic discounts, shipping zones and the rate the shopper picks,
// free shipping, once per customer, and Stripe Tax. A real Postgres and a fake Stripe, like checkout.test.ts and src/webhooks/stripe.test.ts.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { cartGid, writeCart } from "../cart/cart.ts";
import { loadPricingInputs } from "../pricing/load.ts";
import { checkInvariants, formatViolations } from "./invariants.ts";
import {
  checkouts, customers, discountCodes, orderDiscounts, orders, scheduledPrices, shippingRates, shippingZones, shops,
} from "../db/schema.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase, usedCount } from "./test-support.ts";
import type { Shop } from "./test-support.ts";

describe("pricing in the checkout and the order", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;

  const ordersOf = () => t.db.select().from(orders).where(eq(orders.orgId, shop.orgId)).orderBy(asc(orders.number));
  const hours = (n: number) => new Date(Date.now() + n * 3_600_000);
  const discount = (values: Partial<typeof discountCodes.$inferInsert>) =>
    t.db.insert(discountCodes).values({ orgId: shop.orgId, id: randomUUIDv7(), kind: "percentage", percentOff: "10.00", ...values }).returning().then((r) => r[0]);
  const zone = async (name: string, countries: string[], regions: string[] = []) => {
    const id = randomUUIDv7();
    await t.db.insert(shippingZones).values({ orgId: shop.orgId, id, name, countries, regions });
    return id;
  };
  const rate = async (zoneId: string | null, name: string, amountMinor: bigint, over: Partial<typeof shippingRates.$inferInsert> = {}) => {
    const id = randomUUIDv7();
    await t.db.insert(shippingRates).values({ orgId: shop.orgId, id, zoneId, name, kind: zoneId ? "flat" : "pickup", amountMinor, ...over });
    return id;
  };
  const completed = (c: Awaited<ReturnType<typeof beginCheckout>>, over: Partial<Parameters<typeof sessionObject>[0]> = {}) =>
    stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), ...over }));
  const sessionShipping = (c: Awaited<ReturnType<typeof beginCheckout>>) => c.session.params.shipping_options?.map((o) => o.shipping_rate_data?.fixed_amount?.amount);

  before(async () => { t = await testDatabase("prc"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 5 });
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });
  const invariantsHold = async () => {
    const found = await checkInvariants(t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  };

  describe("scheduled sale prices", () => {
    test("an open window sells the variant at the sale price, in Stripe's line and in the order", async () => {
      await t.db.insert(scheduledPrices).values({ orgId: shop.orgId, id: randomUUIDv7(), variantId: shop.A.id, priceMinor: 1500n, startsAt: hours(-1), endsAt: hours(5) });
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 2 }]);
      assert.equal(c.session.params.line_items?.[0].price_data?.unit_amount, 1500);
      assert.deepEqual([c.checkout.subtotalMinor, c.checkout.totalMinor], [3000n, 3500n]);
      await deliver(app, shop.orgId, completed(c));
      const [order] = await ordersOf();
      assert.equal(order.holdReason, null);
      assert.equal(order.subtotalMinor, 3000n);
      await invariantsHold();
    });

    test("a window that has not opened, or has closed, changes nothing", async () => {
      await t.db.insert(scheduledPrices).values([
        { orgId: shop.orgId, id: randomUUIDv7(), variantId: shop.A.id, priceMinor: 1000n, startsAt: hours(2), endsAt: null },
        { orgId: shop.orgId, id: randomUUIDv7(), variantId: shop.A.id, priceMinor: 1000n, startsAt: hours(-5), endsAt: hours(-1) },
      ]);
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }]);
      assert.equal(c.session.params.line_items?.[0].price_data?.unit_amount, 2000);
    });
  });

  describe("automatic discounts", () => {
    test("apply without a code, are recorded on the order under their title, and are not counted against a usage limit", async () => {
      const auto = await discount({ method: "automatic", code: null, title: "Summer sale", percentOff: "25.00" });
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 1 }]);
      // 30.00, 25% off = 7.50 (half up), shipping 5.00.
      assert.deepEqual([c.checkout.subtotalMinor, c.checkout.discountMinor, c.checkout.totalMinor], [3000n, 750n, 2750n]);
      assert.deepEqual(c.checkout.discountCodes, [], "an automatic discount is not a code");
      await deliver(app, shop.orgId, completed(c));
      const rows = await t.db.select().from(orderDiscounts).where(eq(orderDiscounts.orgId, shop.orgId));
      assert.deepEqual(rows.map((r) => [r.code, r.discountCodeId, r.amountMinor]), [["Summer sale", auto.id, 750n]]);
      await invariantsHold();
    });

    test("two order discounts that do not combine: the better one applies and the code is left unused", async () => {
      await discount({ method: "automatic", code: null, title: "Auto", percentOff: "20.00", combinesWithOrder: false });
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], ["SAVE10"]);
      assert.equal(c.checkout.discountMinor, 400n, "20 percent of 20.00, not 10 percent and not both");
      assert.deepEqual(c.checkout.discountCodes, []);
      assert.equal(await usedCount(t.db, shop.orgId, "SAVE10"), 0);
    });
  });

  describe("shipping zones and rates", () => {
    test("each rate of the zone is a Stripe shipping option, the selected one first, and the zone's countries are the allowed ones", async () => {
      const z = await zone("Canada", ["CA"]);
      await rate(z, "Express", 1500n, { position: 2 });
      await rate(z, "Standard", 600n, { position: 1 });
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.deepEqual(c.session.params.shipping_options?.map((o) => [o.shipping_rate_data?.display_name, o.shipping_rate_data?.fixed_amount?.amount]), [["Standard", 600], ["Express", 1500]]);
      assert.deepEqual(c.session.params.shipping_address_collection?.allowed_countries, ["CA"]);
      assert.equal(c.checkout.shippingMinor, 600n);
      assert.deepEqual(c.checkout.shippingOptions?.options.map((o) => o.id).length, 2);
    });

    test("the rate the shopper picks inside Stripe's page is the one the order takes", async () => {
      const z = await zone("Canada", ["CA"]);
      await rate(z, "Standard", 600n);
      await rate(z, "Express", 1500n, { position: 1 });
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.deepEqual(sessionShipping(c), [600, 1500]);
      await deliver(app, shop.orgId, completed(c, { amountTotal: 1000 + 1500, shipping: { amount: 1500, offered: [600, 1500], pickedIndex: 1 } }));
      const [order] = await ordersOf();
      assert.equal(order.holdReason, null, order.holdReason ?? "");
      assert.deepEqual([order.shippingMinor, order.totalMinor], [1500n, 2500n]);
      assert.deepEqual(order.shippingMethod, { title: "Express", amountMinor: "1500", kind: "shipping", rateId: (order.shippingMethod as { rateId: string }).rateId });
      await invariantsHold();
    });

    test("a shipping amount that was never offered holds the order", async () => {
      const z = await zone("Canada", ["CA"]);
      await rate(z, "Standard", 600n);
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c, { amountTotal: 1000 + 50, shipping: { amount: 50 } }));
      const [order] = await ordersOf();
      assert.match(order.holdReason ?? "", /not one of the rates this checkout offered/);
    });

    test("an address outside the zone that priced the checkout holds the order", async () => {
      const z = await zone("Canada", ["CA"]);
      await rate(z, "Standard", 600n);
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c, { amountTotal: 1600, shipping: { amount: 600 }, address: { country: "US" } }));
      const [order] = await ordersOf();
      assert.match(order.holdReason ?? "", /outside the zone/);
    });

    test("a cart with a delivery address is priced for it: the zone of that country, not the shop's", async () => {
      const ca = await zone("Canada", ["CA"]);
      await rate(ca, "Canada Post", 700n);
      const us = await zone("United States", ["US"]);
      await rate(us, "USPS", 1200n);
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const set = await writeCart(shop.ctx, { kind: "buyer", buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { country: "United States", province: "CA", zip: "94105" } }] } }, cartGid(cart));
      assert.deepEqual(set.userErrors, []);
      const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
      assert.equal(res.status, 200);
      assert.deepEqual(stripe.last().params.shipping_options?.map((o) => o.shipping_rate_data?.display_name), ["USPS"]);
      assert.deepEqual(stripe.last().params.shipping_address_collection?.allowed_countries, ["US"]);
    });

    test("a destination no zone covers is refused before anything is held", async () => {
      const us = await zone("United States", ["US"]);
      await rate(us, "USPS", 1200n);
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
      assert.equal(res.status, 409);
      assert.match(await res.text(), /do not ship to CA/);
      assert.equal(stripe.sessions.size, 0);
    });

    test("local pickup is offered with the zone's rates", async () => {
      const z = await zone("Canada", ["CA"]);
      await rate(z, "Standard", 600n);
      await rate(null, "Pick up in store", 0n);
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const names = c.session.params.shipping_options?.map((o) => o.shipping_rate_data?.display_name);
      assert.deepEqual([...names!].sort(), ["Pick up in store", "Standard"]);
      assert.equal(names![0], "Standard", "Stripe selects the first option, and a free pickup rate must not be the default");
      assert.equal(c.checkout.shippingMinor, 600n);
    });

    test("a cart of items that do not ship asks for no shipping", async () => {
      const { variants } = await import("../db/schema.ts");
      await t.db.update(variants).set({ requiresShipping: false }).where(eq(variants.id, shop.B.id));
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.equal(c.session.params.shipping_options, undefined);
      assert.equal(c.checkout.shippingMinor, 0n);
    });
  });

  describe("free shipping", () => {
    test("a free-shipping code zeroes the rates, is counted, and is recorded on the order with nothing taken off the items", async () => {
      await discount({ code: "SHIPFREE", kind: "free_shipping", class: "shipping", percentOff: null, usageLimit: 3 });
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], ["SHIPFREE"]);
      assert.deepEqual(sessionShipping(c), [0]);
      assert.deepEqual([c.checkout.shippingMinor, c.checkout.discountMinor, c.checkout.totalMinor], [0n, 0n, 1000n]);
      assert.equal(await usedCount(t.db, shop.orgId, "SHIPFREE"), 1);
      await deliver(app, shop.orgId, completed(c, { amountTotal: 1000, shipping: { amount: 0 } }));
      const rows = await t.db.select().from(orderDiscounts).where(eq(orderDiscounts.orgId, shop.orgId));
      assert.deepEqual(rows.map((r) => [r.code, r.kind, r.amountMinor]), [["SHIPFREE", "free_shipping", 0n]]);
      await invariantsHold();
    });

    test("a rate with a free-over threshold is free once the cart reaches it", async () => {
      const z = await zone("Canada", ["CA"]);
      await rate(z, "Standard", 800n, { freeOverMinor: 2500n });
      const small = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.deepEqual(sessionShipping(small), [800]);
      const big = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 2 }]);
      assert.deepEqual(sessionShipping(big), [0]);
    });
  });

  describe("once per customer", () => {
    test("a customer who has used the discount is told so in the cart; a guest who gives the email only at Stripe is held", async () => {
      await discount({ code: "ONCE", percentOff: "10.00", oncePerCustomer: true });
      const first = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], ["ONCE"]);
      await deliver(app, shop.orgId, completed(first, { email: "ada@example.com" }));
      const [one] = await ordersOf();
      assert.equal(one.holdReason, null);

      // The cart knows the email: the engine refuses the code.
      const known = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], ["ONCE"], "ada@example.com");
      assert.equal(known.checkout.discountMinor, 0n);
      assert.deepEqual(known.checkout.discountCodes, []);

      // The cart does not: the code applies, and the order is held when the email turns up.
      const guest = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], ["ONCE"]);
      assert.equal(guest.checkout.discountMinor, 100n);
      await deliver(app, shop.orgId, completed(guest, { email: "ada@example.com", paymentIntent: "pi_test_2" }));
      const second = (await ordersOf())[1];
      assert.match(second.holdReason ?? "", /once per customer/);
    });
  });

  describe("H5: customer-only pricing needs a verified customer, not a guest email", () => {
    test("a guest who gives an eligible customer's email gets no customer-only price, in the cart or at checkout", async () => {
      const [ada] = await t.db.insert(customers).values({ orgId: shop.orgId, id: randomUUIDv7(), legacyId: 9001n, email: "ada@example.com" }).returning();
      await discount({ code: "VIP", percentOff: "50.00", customerIds: [ada.id] });
      const guest = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], ["VIP"], "ada@example.com");
      assert.equal(guest.checkout.discountMinor, 0n);
      assert.deepEqual(guest.checkout.discountCodes, []);
    });

    test("the engine's customer is the verified customer only; the email never names one", async () => {
      const [ada] = await t.db.insert(customers).values({ orgId: shop.orgId, id: randomUUIDv7(), legacyId: 9002n, email: "ada2@example.com" }).returning();
      const cart = { buyerEmail: "ada2@example.com", buyerCountry: "CA", deliveryAddress: null };
      assert.equal((await loadPricingInputs(t.db, shop.orgId, cart)).customer.id, undefined);
      assert.equal((await loadPricingInputs(t.db, shop.orgId, { ...cart, verifiedCustomerId: ada.id })).customer.id, ada.id);
      assert.equal((await loadPricingInputs(t.db, shop.orgId, { ...cart, verifiedCustomerId: randomUUIDv7() })).customer.id, undefined);
    });
  });

  describe("tax", () => {
    test("with tax off, the session asks for no automatic tax and the order's tax is zero", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.equal(c.session.params.automatic_tax, undefined);
      assert.equal(c.session.params.line_items?.[0].price_data?.tax_behavior, undefined);
      assert.equal(c.checkout.taxMode, "none");
    });

    test("with Stripe Tax on, the session asks Stripe to compute tax on tax-exclusive prices, and the order takes Stripe's amount", async () => {
      await t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, shop.orgId));
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const params = c.session.params;
      assert.deepEqual(params.automatic_tax, { enabled: true });
      assert.equal(params.line_items?.[0].price_data?.tax_behavior, "exclusive");
      assert.equal(params.shipping_options?.[0].shipping_rate_data?.tax_behavior, "exclusive");
      assert.equal(c.checkout.taxMode, "stripe_tax");
      // 10.00 + 5.00 shipping, 13% tax = 1.95.
      await deliver(app, shop.orgId, completed(c, { amountTotal: 1500 + 195, shipping: { amount: 500 }, tax: { amount: 195 } }));
      const [order] = await ordersOf();
      assert.equal(order.holdReason, null, order.holdReason ?? "");
      assert.deepEqual([order.taxMinor, order.totalMinor, order.stripeAmountTotalMinor], [195n, 1695n, 1695n]);
      await invariantsHold();
    });

    test("a session whose tax calculation did not finish holds the order", async () => {
      await t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, shop.orgId));
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c, { amountTotal: 1500, shipping: { amount: 500 }, tax: { amount: 0, status: "requires_location_inputs" } }));
      const [order] = await ordersOf();
      assert.match(order.holdReason ?? "", /Stripe Tax did not finish/);
    });

    test("a digital-only cart still collects the address Stripe Tax needs", async () => {
      await t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, shop.orgId));
      const { variants } = await import("../db/schema.ts");
      await t.db.update(variants).set({ requiresShipping: false }).where(eq(variants.id, shop.B.id));
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.equal(c.session.params.billing_address_collection, "auto");
      assert.equal(c.session.params.shipping_options, undefined);
    });
  });

  test("the checkout row keeps what was offered", async () => {
    const z = await zone("Canada", ["CA"]);
    await rate(z, "Standard", 600n);
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const [row] = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.id, c.checkout.id)));
    assert.deepEqual(row.shippingOptions?.destination, { country: "CA", region: null });
    assert.deepEqual(row.shippingOptions?.countries, ["CA"]);
    assert.deepEqual(row.shippingOptions?.options.map((o) => [o.title, o.amountMinor, o.listMinor]), [["Standard", "600", "600"]]);
  });
});
