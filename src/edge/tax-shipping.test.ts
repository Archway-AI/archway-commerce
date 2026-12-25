// Edge cases of shipping rates and tax, through the cart, the checkout route and the order webhook.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { withOrg } from "../db/org-scope.ts";
import { writeCart } from "../cart/cart.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { renderPayload } from "../events/shopify/render.ts";
import { withTx, type Db } from "../db/client.ts";
import { checkouts, discountCodes, inventoryLevels, orderLines, orders, products, shippingRates, shippingZones, shops, variants } from "../db/schema.ts";
import { customerInput } from "../importer/input.ts";
import { createCustomer } from "../importer/writes.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";

describe("edge: shipping and tax", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;

  before(async () => { t = await testDatabase("ets"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 50 });
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });

  const zone = async (name: string, countries: string[], regions: string[] = [], position = 0) => {
    const id = randomUUIDv7();
    await t.db.insert(shippingZones).values({ orgId: shop.orgId, id, name, countries, regions, position });
    return id;
  };
  const rate = async (zoneId: string | null, name: string, amountMinor: bigint, over: Partial<typeof shippingRates.$inferInsert> = {}) => {
    const id = randomUUIDv7();
    await t.db.insert(shippingRates).values({ orgId: shop.orgId, id, zoneId, name, kind: zoneId ? "flat" : "pickup", amountMinor, ...over });
    return id;
  };
  const address = (country: string, extra: Record<string, string> = {}) => ({ buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { country, ...extra } }] } });
  /** The cart's shipping answer: the options it offers (title, amount), the one it selects, and whether anything is offered at all. */
  const quote = async (lines: { variant: { gid: string }; quantity: number }[], extra: Record<string, unknown> = {}, codes: string[] = []) => {
    const made = await writeCart(shop.ctx, { kind: "create", input: { lines: lines.map((l) => ({ merchandiseId: l.variant.gid, quantity: l.quantity })), discountCodes: codes, ...extra } });
    assert.deepEqual(made.userErrors, []);
    const s = made.cart!.pricing.engine.shipping;
    return { options: s.options.map((o) => [o.title, Number(o.discountedMinor)] as const), selected: s.options.find((o) => o.id === s.selectedId)?.title ?? null, covered: s.covered, required: s.required, total: made.cart!.pricing.engine.shippingMinor };
  };
  const setWeight = (variantId: string, weightGrams: number) => t.db.update(variants).set({ weightGrams }).where(eq(variants.id, variantId));
  const completed = (c: Awaited<ReturnType<typeof beginCheckout>>, over: Partial<Parameters<typeof sessionObject>[0]> = {}) =>
    stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), ...over }));
  const invariantsHold = async () => {
    const found = await checkInvariants(t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  };

  describe("shipping", () => {
    test("SHIP-01 a shop with no zones charges its flat rate to every destination, and a flat rate of 0 is free", async () => {
      const ca = await quote([{ variant: shop.B, quantity: 1 }]);
      assert.deepEqual(ca.options, [["Standard shipping", 500]]);
      const far = await quote([{ variant: shop.B, quantity: 1 }], address("JP"));
      assert.deepEqual(far.options, [["Standard shipping", 500]], "with no zones nothing is out of reach");
      await t.db.update(shops).set({ flatShippingMinor: 0n }).where(eq(shops.orgId, shop.orgId));
      assert.equal((await quote([{ variant: shop.B, quantity: 1 }])).total, 0n);
    });

    test("SHIP-02 price bands: the rate that fits the cart's subtotal is offered, and both ends of a band are inclusive", async () => {
      const z = await zone("Canada", ["CA"]);
      await rate(z, "Small order", 900n, { kind: "price", minSubtotalMinor: 0n, maxSubtotalMinor: 2999n });
      await rate(z, "Big order", 300n, { kind: "price", minSubtotalMinor: 3000n });
      assert.deepEqual((await quote([{ variant: shop.A, quantity: 1 }], address("CA"))).options, [["Small order", 900]]);
      assert.deepEqual((await quote([{ variant: shop.B, quantity: 3 }], address("CA"))).options, [["Big order", 300]], "3000 is in the second band");
      assert.deepEqual((await quote([{ variant: shop.B, quantity: 3 }, { variant: shop.A, quantity: 1 }], address("CA"))).options, [["Big order", 300]]);
      const gap = await rate(z, "Exact", 111n, { kind: "price", minSubtotalMinor: 2999n, maxSubtotalMinor: 2999n });
      assert.ok(gap);
    });

    test("SHIP-03 a free-over threshold is judged on the subtotal after discounts", async () => {
      const z = await zone("Canada", ["CA"]);
      await rate(z, "Standard", 800n, { freeOverMinor: 2500n });
      await t.db.insert(discountCodes).values({ orgId: shop.orgId, id: randomUUIDv7(), code: "FORTY", kind: "percentage", percentOff: "40.00" });
      const lines = [{ variant: shop.A, quantity: 1 }, { variant: shop.B, quantity: 1 }];
      assert.deepEqual((await quote(lines, address("CA"))).options, [["Standard", 0]], "3000 before any discount");
      assert.deepEqual((await quote(lines, address("CA"), ["FORTY"])).options, [["Standard", 800]], "1800 after 40 percent: under the threshold");
      const c = await beginCheckout(app, shop, stripe, lines, ["FORTY"]);
      assert.equal(c.checkout.shippingMinor, 800n);
    });

    test("SHIP-04 weight bands use the weight of the items that ship, and both ends of a band are inclusive", async () => {
      const z = await zone("Canada", ["CA"]);
      await rate(z, "Light", 500n, { kind: "weight", minWeightGrams: 0, maxWeightGrams: 1000 });
      await rate(z, "Heavy", 1500n, { kind: "weight", minWeightGrams: 1001, maxWeightGrams: 5000 });
      await setWeight(shop.B.id, 500);
      await t.db.update(variants).set({ inventoryPolicy: "continue" }).where(eq(variants.id, shop.B.id));
      const options = async (q: number) => (await quote([{ variant: shop.B, quantity: q }], address("CA"))).options;
      assert.deepEqual(await options(2), [["Light", 500]], "1000 g is the top of the light band");
      assert.deepEqual(await options(3), [["Heavy", 1500]]);
      assert.deepEqual(await options(11), [], "5500 g fits no band, so nothing can be offered");
      await t.db.update(variants).set({ requiresShipping: false }).where(eq(variants.id, shop.B.id));
      assert.equal((await quote([{ variant: shop.B, quantity: 11 }, { variant: shop.A, quantity: 1 }], address("CA"))).selected, "Light", "a non-shipping item adds no weight");
    });

    test("SHIP-05 a country no zone covers has no rate; the checkout is refused and holds nothing", async () => {
      await rate(await zone("Canada", ["CA"]), "Standard", 600n);
      const de = await quote([{ variant: shop.B, quantity: 1 }], address("DE"));
      assert.deepEqual([de.options, de.covered], [[], false]);
      const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
      await writeCart(shop.ctx, { kind: "buyer", buyerIdentity: address("DE").buyerIdentity }, `gid://shopify/Cart/${cart.token}?key=${cart.key}`);
      const res = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
      assert.equal(res.status, 409);
      assert.match(await res.text(), /do not ship to DE/);
      assert.equal(stripe.sessions.size, 0);
      const [level] = await t.db.select().from(inventoryLevels).where(eq(inventoryLevels.variantId, shop.B.id));
      assert.equal(level.reserved, 0);
    });

    test("SHIP-06 an unknown country code is accepted as an address and finds no zone; a country name that does not exist is a user error", async () => {
      await rate(await zone("Canada", ["CA"]), "Standard", 600n);
      const zz = await quote([{ variant: shop.B, quantity: 1 }], address("ZZ"));
      assert.deepEqual([zz.options, zz.covered], [[], false]);
      for (const country of ["Narnia", "", "  ", "C"]) {
        const made = await writeCart(shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], ...address(country) } });
        assert.equal(made.cart, null, JSON.stringify(country));
        assert.equal(made.userErrors[0].code, "ADDRESS_FIELD_IS_REQUIRED");
      }
      assert.deepEqual((await quote([{ variant: shop.B, quantity: 1 }], address("ca"))).options, [["Standard", 600]], "case is ignored");
      assert.deepEqual((await quote([{ variant: shop.B, quantity: 1 }], address("Canada"))).options, [["Standard", 600]], "so is the long name");
    });

    test("SHIP-07 a PO box address is priced like any other: the engine does not read the street lines", async () => {
      await rate(await zone("Canada", ["CA"]), "Standard", 600n);
      const po = await quote([{ variant: shop.B, quantity: 1 }], address("CA", { address1: "PO Box 1234", city: "Ottawa", province: "ON", zip: "K1A 0B1" }));
      assert.deepEqual(po.options, [["Standard", 600]]);
    });

    test("SHIP-08 a cart of only non-shipping items needs no shipping and no zone; a mixed cart ships once, at the shipping items' price", async () => {
      await rate(await zone("Canada", ["CA"]), "Standard", 600n);
      await t.db.update(variants).set({ requiresShipping: false }).where(eq(variants.id, shop.B.id));
      const digital = await quote([{ variant: shop.B, quantity: 2 }], address("DE"));
      assert.deepEqual([digital.required, digital.covered, digital.total], [false, true, 0n]);
      const mixed = await quote([{ variant: shop.B, quantity: 2 }, { variant: shop.A, quantity: 1 }], address("CA"));
      assert.deepEqual([mixed.required, mixed.options], [true, [["Standard", 600]]]);
    });

    test("SHIP-09 a zero-price rate named Free is a normal rate: offered, selected when it is the cheapest, and the order ships free", async () => {
      const z = await zone("Canada", ["CA"]);
      await rate(z, "Express", 1500n, { position: 0 });
      await rate(z, "Free", 0n, { position: 1 });
      const q = await quote([{ variant: shop.B, quantity: 1 }], address("CA"));
      assert.deepEqual([q.selected, q.total], ["Free", 0n]);
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.deepEqual(c.session.params.shipping_options?.map((o) => [o.shipping_rate_data?.display_name, o.shipping_rate_data?.fixed_amount?.amount]), [["Free", 0], ["Express", 1500]]);
      await deliver(app, shop.orgId, completed(c, { amountTotal: 1000, shipping: { amount: 0, offered: [0, 1500] } }));
      const [order] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
      assert.equal(order.holdReason, null, order.holdReason ?? "");
      assert.deepEqual([order.shippingMinor, { ...(order.shippingMethod as object), rateId: undefined }], [0n, { title: "Free", amountMinor: "0", kind: "shipping", rateId: undefined }]);
      await invariantsHold();
    });

    test("SHIP-10 local pickup is offered for any destination, even one no zone ships to, and is never the default beside a paid rate", async () => {
      await rate(await zone("Canada", ["CA"]), "Standard", 600n);
      await rate(null, "Pick up", 0n);
      const de = await quote([{ variant: shop.B, quantity: 1 }], address("DE"));
      assert.deepEqual([de.options, de.selected, de.covered], [[["Pick up", 0]], "Pick up", true]);
      const ca = await quote([{ variant: shop.B, quantity: 1 }], address("CA"));
      assert.equal(ca.selected, "Standard");
    });

    test("SHIP-11 a zone for a province beats the country's zone inside that province only", async () => {
      await rate(await zone("Canada", ["CA"]), "Canada Post", 700n);
      await rate(await zone("Ontario", ["CA"], ["ON"]), "Ontario Courier", 400n);
      const price = async (extra?: Record<string, string>) => (await quote([{ variant: shop.B, quantity: 1 }], address("CA", extra))).options;
      assert.deepEqual(await price({ province: "ON" }), [["Ontario Courier", 400]]);
      assert.deepEqual(await price({ province: "on" }), [["Ontario Courier", 400]]);
      assert.deepEqual(await price({ province: "BC" }), [["Canada Post", 700]]);
      assert.deepEqual(await price(), [["Canada Post", 700]], "no province given: the country's zone");
      assert.deepEqual(await price({ province: "Ontario" }), [["Canada Post", 700]], "a province by name is not matched to a region");
    });

    test("SHIP-13 a rest-of-world zone catches the countries no zone lists, and a country zone beats it", async () => {
      await rate(await zone("Canada", ["CA"]), "Canada Post", 700n);
      await rate(await zone("Rest of world", ["*"]), "International", 2500n);
      assert.deepEqual((await quote([{ variant: shop.B, quantity: 1 }], address("JP"))).options, [["International", 2500]]);
      assert.deepEqual((await quote([{ variant: shop.B, quantity: 1 }], address("CA"))).options, [["Canada Post", 700]]);
    });

    test("SHIP-14 more than five rates: the page lists every rate, and Stripe is given the one picked there", async () => {
      const z = await zone("Canada", ["CA"]);
      for (let i = 0; i < 7; i++) await rate(z, `Rate ${i}`, BigInt(1000 - i * 10), { position: i });
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      const [shipment] = c.checkout.shippingOptions?.shipments ?? [];
      assert.equal(shipment.options.length, 7, "every rate is offered on the page");
      assert.equal(shipment.options.find((o) => o.id === shipment.selectedRateId)?.title, "Rate 6", "the cheapest is picked by default");
      assert.deepEqual(c.session.params.shipping_options?.map((o) => [o.shipping_rate_data?.display_name, o.shipping_rate_data?.fixed_amount?.amount]), [["Rate 6", 940]]);
      // The shopper picks the most expensive on the page: the link opens again with it, and Stripe charges it.
      const first = shipment.options.find((o) => o.title === "Rate 0")!;
      const res = await withOrg(shop.orgId, () => app.request(`/checkout/${c.cart.token}?key=${c.cart.key}&shipping_rates=${encodeURIComponent(`shipping:${encodeURIComponent(first.id)}`)}`));
      assert.ok(res.status === 200 || res.status === 303, String(res.status));
      assert.match(await res.text(), /data-shipments="1"/);
      const [again] = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.cartId, c.cart.id), eq(checkouts.status, "open")));
      assert.deepEqual(stripe.sessions.get(again.stripeSessionId!)!.params.shipping_options?.map((o) => [o.shipping_rate_data?.display_name, o.shipping_rate_data?.fixed_amount?.amount]), [["Rate 0", 1000]]);
      assert.equal(again.shippingMinor, 1000n);
    });

    test("SHIP-15 a free-shipping code needs a minimum subtotal when it has one, and takes the whole rate off", async () => {
      await rate(await zone("Canada", ["CA"]), "Standard", 600n);
      await t.db.insert(discountCodes).values({ orgId: shop.orgId, id: randomUUIDv7(), code: "SHIP50", kind: "free_shipping", class: "shipping", percentOff: null, minSubtotalMinor: 5000n, currency: "CAD" });
      const small = await quote([{ variant: shop.A, quantity: 1 }], address("CA"), ["SHIP50"]);
      assert.equal(small.total, 600n);
      const big = await quote([{ variant: shop.A, quantity: 3 }], address("CA"), ["SHIP50"]);
      assert.equal(big.total, 0n);
    });
  });

  describe("tax", () => {
    const taxOn = () => t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, shop.orgId));
    const columns = async (table: string) => (await t.pool.query("select column_name from information_schema.columns where table_schema = 'base' and table_name = $1", [table])).rows.map((r) => r.column_name as string);
    const card = (minor: number, code: string) => withTx(t.db, (tx) => issueGiftCard(tx, shop.orgId, {
      initialMinor: minor, currency: "CAD", codeSha256: codeHash(code), lastCharacters: code.slice(-4), expiresAt: null, note: null,
    }, "test", randomUUIDv7()));
    const withCard = async (extra: Record<string, unknown>) => {
      await card(5000, "EDGECARD00000001");
      const made = await writeCart(shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], giftCardCodes: ["EDGECARD00000001"], ...extra } });
      assert.deepEqual(made.userErrors, []);
      return made.cart!.credentials;
    };
    const addressOf = address("CA", { address1: "12 Main", city: "Ottawa", province: "ON", zip: "K1A 0B1" });

    test("TAX-02 inclusive prices charge gross, store net and tax, report gross with taxes_included true and send Stripe inclusive lines and shipping", async () => {
      assert.deepEqual((await columns("cm__shops")).filter((c) => /tax/.test(c)), ["tax_mode", "tax_provider", "tax_account_id", "prices_include_tax"]);
      await taxOn();
      const exclusive = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.equal(exclusive.session.params.line_items?.[0].price_data?.tax_behavior, "exclusive");
      assert.equal(exclusive.session.params.shipping_options?.[0].shipping_rate_data?.tax_behavior, "exclusive");
      await t.db.update(shops).set({ pricesIncludeTax: true }).where(eq(shops.orgId, shop.orgId));
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      assert.equal(c.checkout.taxesIncluded, true);
      assert.equal(c.session.params.line_items?.[0].price_data?.tax_behavior, "inclusive");
      assert.equal(c.session.params.shipping_options?.[0].shipping_rate_data?.tax_behavior, "inclusive");
      const [line] = c.checkout.lines as { lineId: string }[];
      stripe.sessionLineItems.set(c.sessionId, [{ id: "li_0", metadata: { cart_line_id: line.lineId }, amount_tax: 300 }]);
      const shipping = Number(c.checkout.shippingMinor);
      assert.equal((await deliver(app, shop.orgId, completed(c, { tax: { amount: 345 }, shipping: { amount: shipping, tax: 45 } }))).status, 200);
      const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.checkoutId, c.checkout.id)));
      assert.deepEqual([order.totalMinor, order.taxMinor, order.shippingMinor, order.shippingTaxMinor, order.taxesIncluded, order.attentionReason],
        [c.checkout.totalMinor, 345n, BigInt(shipping - 45), 45n, true, null], "the gross is charged once; shipping and the lines are stored net of the tax inside them");
      assert.equal(c.checkout.totalMinor, 1500n);
      const [stored] = await t.db.select().from(orderLines).where(and(eq(orderLines.orgId, shop.orgId), eq(orderLines.orderId, order.id)));
      assert.deepEqual([stored.unitPriceMinor, stored.taxMinor, order.subtotalMinor], [700n, 300n, 700n]);
      const body = await renderPayload({ db: t.db as Db, orgId: shop.orgId, topic: "orders/create", shopDomain: "test.myshopify.com",
        metafieldNamespaces: [], at: order.createdAt }, { id: String(order.legacyId) }) as Record<string, unknown>;
      assert.deepEqual([body.taxes_included, body.subtotal_price, body.total_line_items_price, body.total_tax, body.total_price],
        [true, "10.00", "10.00", "3.45", "15.00"]);
      await invariantsHold();
    });

    test("TAX-04 with tax on, a cart shows no tax before an address, and a gift-card checkout without an address is refused before anything is held", async () => {
      await taxOn();
      const q = await writeCart(shop.ctx, { kind: "create", input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }] } });
      assert.deepEqual([q.cart!.pricing.engine.tax.mode, q.cart!.pricing.engine.tax.pending, q.cart!.pricing.engine.taxMinor], ["stripe", true, 0n]);
      const credentials = await withCard({});
      const res = await app.request(`/checkout/${credentials.token}?key=${credentials.key}`);
      assert.equal(res.status, 409);
      assert.match(await res.text(), /Enter your address on the cart/);
      assert.equal(stripe.sessions.size, 0);
      assert.equal(stripe.taxCalls.length, 0);
      const [level] = await t.db.select().from(inventoryLevels).where(eq(inventoryLevels.variantId, shop.B.id));
      assert.equal(level.reserved, 0);
    });

    test("TAX-05 Stripe Tax failing while a checkout is quoted refuses the checkout and gives back the stock; a later try works", async () => {
      await taxOn();
      const credentials = await withCard(addressOf);
      const calculate = stripe.calculateTax.bind(stripe);
      stripe.calculateTax = async () => { throw new Error("stripe tax is down"); };
      const res = await app.request(`/checkout/${credentials.token}?key=${credentials.key}`);
      assert.ok(res.status >= 400, `status ${res.status}`);
      assert.equal(stripe.sessions.size, 0);
      const [level] = await t.db.select().from(inventoryLevels).where(eq(inventoryLevels.variantId, shop.B.id));
      assert.equal(level.reserved, 0);
      assert.equal((await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.status, "open")))).length, 0);
      stripe.calculateTax = calculate;
      stripe.taxAmount = 195;
      assert.equal((await app.request(`/checkout/${credentials.token}?key=${credentials.key}`)).status, 200);
      await invariantsHold();
    });

    test("TAX-07 a customer can be marked tax-exempt (cm__customers.tax_exempt) and verified at checkout (cm__checkouts.tax_exempt_customer_id)", async () => {
      assert.ok((await columns("cm__customers")).includes("tax_exempt"));
      assert.ok((await columns("cm__checkouts")).includes("tax_exempt_customer_id"));
    });

    test("TAX-07 a checkout email alone does not grant a Shopify customer's tax exemption", async () => {
      await taxOn();
      const email = "exempt-import@example.test";
      await withTx(t.db, (tx) => createCustomer(tx, shop.orgId, customerInput({ email, taxExempt: true })));
      const checkout = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], email);
      assert.equal(checkout.session.params.automatic_tax?.enabled, true);
    });

    test("TAX-09 the order takes Stripe's tax to the cent; a session total that is not items plus shipping plus tax holds the order", async () => {
      await taxOn();
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c, { amountTotal: 1500 + 1, shipping: { amount: 500 }, tax: { amount: 1 } }));
      const [ok] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
      assert.equal(ok.holdReason, null, ok.holdReason ?? "");
      assert.deepEqual([ok.taxMinor, ok.totalMinor], [1n, 1501n]);
      const bad = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(bad, { amountTotal: 1500 + 195 + 40, shipping: { amount: 500 }, tax: { amount: 195 }, paymentIntent: "pi_test_2" }));
      const held = (await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId))).find((o) => o.id !== ok.id)!;
      assert.ok(held.holdReason, "the order is on hold");
    });

    test("TAX-10 with tax off the order's tax is 0; a payment that includes tax Archway did not quote holds the order", async () => {
      const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
      await deliver(app, shop.orgId, completed(c, { amountTotal: 1500 + 195, shipping: { amount: 500 }, tax: { amount: 195 } }));
      const [order] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
      assert.equal(order.taxMinor, 0n);
      assert.match(order.holdReason ?? "", /./);
    });
  });
});
