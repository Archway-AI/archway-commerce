// Edge cases of the cart and of discount pricing, against the Storefront cart code, the Wasm pricing engine and the checkout route.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, beforeEach, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { priceCart } from "../cart/pricing.ts";
import type { PriceLine } from "../cart/pricing.ts";
import type { EngineDiscount } from "../pricing/engine.ts";
import { cartGid, lineGid, readCart, writeCart } from "../cart/cart.ts";
import type { CartChange } from "../cart/cart.ts";
import { createDiscount } from "../admin/pricing.ts";
import { discountInput } from "../admin/pricing-input.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { carts, cartLines, checkouts, discountCodes, inventoryAdjustments, inventoryLevels, orders, products, shops, variants } from "../db/schema.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, newCart, seedShop, sessionObject, setTestOnHand, stripeEvent, testApp, testDatabase, usedCount } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";

describe("edge: cart", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;

  before(async () => { t = await testDatabase("ecp"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 5 });
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });

  type LineInput = { merchandiseId: string; quantity: number; attributes?: { key: string; value: string }[] };
  const line = (v: { gid: string }, quantity = 1, attributes?: { key: string; value: string }[]): LineInput => ({ merchandiseId: v.gid, quantity, attributes });
  const create = (lines: LineInput[], extra: Record<string, unknown> = {}) => writeCart(shop.ctx, { kind: "create", input: { lines, ...extra } });
  const change = (c: { cart: { credentials: { token: string; key: string } } | null }, ch: CartChange) => writeCart(shop.ctx, ch, cartGid(c.cart!.credentials));
  const qtys = (c: { cart: { entries: { line: { quantity: number } }[] } | null }) => c.cart!.entries.map((e) => e.line.quantity);
  const savedLines = async (token: string) => {
    const [cart] = await t.db.select().from(carts).where(and(eq(carts.orgId, shop.orgId), eq(carts.token, token)));
    return t.db.select().from(cartLines).where(and(eq(cartLines.orgId, shop.orgId), eq(cartLines.cartId, cart.id)));
  };
  const setOnHand = (variantId: string, onHand: number) => setTestOnHand(t.db, shop.orgId, variantId, shop.locationId, onHand);
  const checkoutAt = (cart: { token: string; key: string }) => app.request(`/checkout/${cart.token}?key=${cart.key}`);

  test("CART-01 quantity above the stock is cut to the stock with a warning, not an error", async () => {
    const c = await create([line(shop.A, 9)]);
    assert.deepEqual(c.userErrors, []);
    assert.deepEqual(qtys(c), [5]);
    assert.deepEqual(c.warnings.map((w) => w.code), ["MERCHANDISE_NOT_ENOUGH_STOCK"]);
    assert.deepEqual((await savedLines(c.cart!.credentials.token)).map((l) => l.quantity), [5]);
    const more = await change(c, { kind: "add", lines: [line(shop.A, 1)] });
    assert.deepEqual(qtys(more), [5], "adding to a line already at the stock keeps it there");
    assert.deepEqual(more.warnings.map((w) => w.code), ["MERCHANDISE_NOT_ENOUGH_STOCK"]);
  });

  test("CART-02 quantity zero or negative on add is a user error and writes no cart", async () => {
    for (const quantity of [0, -1]) {
      const c = await create([line(shop.A, quantity)]);
      assert.equal(c.cart, null);
      assert.equal(c.userErrors[0].code, "MINIMUM_NOT_MET");
      assert.deepEqual(c.userErrors[0].field, ["input", "lines", "0", "quantity"]);
    }
    assert.equal((await t.db.select().from(carts).where(eq(carts.orgId, shop.orgId))).length, 0);
  });

  test("CART-03 updating a line to quantity 0 removes it; a negative update is refused and keeps it", async () => {
    const c = await create([line(shop.A, 2), line(shop.B, 1)]);
    const [a] = c.cart!.entries.filter((e) => e.variant.id === shop.A.id);
    const id = lineGid(c.cart!.credentials.token, a.line.id);
    const bad = await change(c, { kind: "update", lines: [{ id, quantity: -3 }] });
    assert.equal(bad.userErrors[0].code, "MINIMUM_NOT_MET");
    assert.equal((await savedLines(c.cart!.credentials.token)).length, 2);
    const ok = await change(c, { kind: "update", lines: [{ id, quantity: 0 }] });
    assert.deepEqual(ok.userErrors, []);
    assert.deepEqual(ok.cart!.entries.map((e) => e.variant.id), [shop.B.id]);
    assert.equal((await savedLines(c.cart!.credentials.token)).length, 1);
  });

  test("CART-04 the same variant added twice merges into one line; different attributes keep two lines", async () => {
    const c = await create([line(shop.B, 1), line(shop.B, 2)]);
    assert.deepEqual(qtys(c), [3]);
    const again = await change(c, { kind: "add", lines: [line(shop.B, 4)] });
    assert.deepEqual(qtys(again), [7]);
    const engraved = await change(c, { kind: "add", lines: [line(shop.B, 1, [{ key: "engraving", value: "Ada" }])] });
    assert.deepEqual(qtys(engraved).sort(), [1, 7]);
    const same = await change(c, { kind: "add", lines: [line(shop.B, 2, [{ key: "engraving", value: "Ada" }])] });
    assert.deepEqual(qtys(same).sort(), [3, 7]);
  });

  test("CART-06 a draft or archived product cannot be added, and one archived after adding fails the checkout, not the cart", async () => {
    const [prod] = await t.db.select().from(products).where(eq(products.orgId, shop.orgId));
    await t.db.update(products).set({ status: "draft" }).where(eq(products.id, prod.id));
    const draft = await create([line(shop.B)]);
    assert.equal(draft.cart, null);
    assert.match(draft.userErrors[0].message, /does not exist/);
    await t.db.update(products).set({ status: "active", publishedAt: new Date(Date.now() + 3_600_000) }).where(eq(products.id, prod.id));
    assert.equal((await create([line(shop.B)])).cart, null, "scheduled for later counts as not yet published");
    await t.db.update(products).set({ status: "active", publishedAt: null }).where(eq(products.id, prod.id));
    const c = await create([line(shop.B)]);
    assert.deepEqual(c.userErrors, []);
    await t.db.update(products).set({ status: "archived" }).where(eq(products.id, prod.id));
    const seen = await readCart(shop.ctx, cartGid(c.cart!.credentials));
    assert.equal(seen!.entries.length, 1, "the cart still lists the line");
    const res = await checkoutAt(c.cart!.credentials);
    assert.equal(res.status, 409);
    assert.match(await res.text(), /no longer available/);
    assert.equal(stripe.sessions.size, 0);
    assert.equal((await t.db.select().from(checkouts).where(eq(checkouts.orgId, shop.orgId))).length, 0);
  });

  test("CART-07 a variant that sells out while in the cart stays in the cart, shows unavailable, and is refused at checkout", async () => {
    const c = await create([line(shop.A, 2)]);
    await setOnHand(shop.A.id, 0);
    const seen = await readCart(shop.ctx, cartGid(c.cart!.credentials));
    assert.deepEqual(seen!.entries.map((e) => e.line.quantity), [2]);
    const res = await checkoutAt(c.cart!.credentials);
    assert.equal(res.status, 409);
    assert.match(await res.text(), /out of stock/);
    assert.equal(stripe.sessions.size, 0);
    const next = await change(c, { kind: "note", note: "still there" });
    assert.deepEqual(next.cart!.entries.map((e) => e.line.quantity), [0], "the next write answers with the line at quantity 0, as Shopify does");
    assert.deepEqual(next.warnings.map((w) => w.code), ["MERCHANDISE_OUT_OF_STOCK"]);
    assert.deepEqual((await savedLines(c.cart!.credentials.token)), []);
  });

  test("CART-08 a price changed after the cart was made shows in the cart and is the price at checkout and on the order", async () => {
    const c = await newCart(shop, [{ variant: shop.B, quantity: 2 }]);
    const before = await readCart(shop.ctx, `gid://shopify/Cart/${c.token}?key=${c.key}`);
    assert.equal(before!.pricing.subtotalMinor, 2000n);
    await t.db.update(variants).set({ priceMinor: 1250n }).where(eq(variants.id, shop.B.id));
    const after = await readCart(shop.ctx, `gid://shopify/Cart/${c.token}?key=${c.key}`);
    assert.equal(after!.pricing.subtotalMinor, 2500n);
    assert.equal((await checkoutAt(c)).status, 200);
    const [checkout] = await t.db.select().from(checkouts).where(eq(checkouts.orgId, shop.orgId));
    assert.equal(checkout.subtotalMinor, 2500n);
    assert.equal(stripe.last().params.line_items?.[0].price_data?.unit_amount, 1250);
  });

  test("CART-09 a price changed after the checkout started does not change that checkout or its order", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await t.db.update(variants).set({ priceMinor: 9999n }).where(eq(variants.id, shop.B.id));
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), shipping: { amount: 500 } })));
    const [order] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    assert.equal(order.holdReason, null, order.holdReason ?? "");
    assert.equal(order.subtotalMinor, 1000n);
  });

  test("CART-10 stock reduced between the cart and payment: checkout is refused, nothing is held; a stock that still fits is held", async () => {
    const c = await newCart(shop, [{ variant: shop.A, quantity: 4 }]);
    await setOnHand(shop.A.id, 3);
    const res = await checkoutAt(c);
    assert.equal(res.status, 409);
    assert.equal(stripe.sessions.size, 0);
    const [level] = await t.db.select().from(inventoryLevels).where(eq(inventoryLevels.variantId, shop.A.id));
    assert.equal(level.reserved, 0);
    await setOnHand(shop.A.id, 4);
    assert.equal((await checkoutAt(c)).status, 200);
    const [held] = await t.db.select().from(inventoryLevels).where(eq(inventoryLevels.variantId, shop.A.id));
    assert.equal(held.reserved, 4);
    const found = await checkInvariants(t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  });

  test("CART-11 line attributes and the cart note are kept, shown in the cart, and carried to the checkout and the order", async () => {
    const c = await create([line(shop.B, 1, [{ key: "gift", value: "yes" }])], { note: "Leave at door", attributes: [{ key: "src", value: "email" }, { key: "src", value: "sms" }] });
    assert.deepEqual(c.cart!.entries[0].line.attributes, [{ key: "gift", value: "yes" }]);
    assert.equal(c.cart!.cart.note, "Leave at door");
    assert.deepEqual(c.cart!.cart.attributes, [{ key: "src", value: "sms" }], "a repeated key keeps its last value");
    const upd = await change(c, { kind: "note", note: "Ring twice" });
    assert.equal(upd.cart!.cart.note, "Ring twice");
    assert.equal((await change(c, { kind: "attributes", attributes: [] })).cart!.cart.attributes.length, 0);
    await change(c, { kind: "attributes", attributes: [{ key: "src", value: "web" }] });
    assert.equal((await checkoutAt(c.cart!.credentials)).status, 200);
    const [co] = await t.db.select().from(checkouts).where(eq(checkouts.orgId, shop.orgId));
    assert.equal(co.note, "Ring twice");
    assert.deepEqual(co.attributes, [{ key: "src", value: "web" }]);
    assert.deepEqual((co.lines as { attributes: unknown }[])[0].attributes, [{ key: "gift", value: "yes" }]);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: co.id, orgId: shop.orgId, sessionId: co.stripeSessionId!, amountTotal: Number(co.totalMinor), shipping: { amount: 500 } })));
    const [order] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    assert.equal(order.note, "Ring twice");
    assert.deepEqual(order.attributes, [{ key: "src", value: "web" }]);
  });

  test("CART-12 an unknown, malformed or wrong-kind merchandise id is a user error and writes no cart", async () => {
    for (const merchandiseId of ["gid://shopify/ProductVariant/999999", "gid://shopify/ProductVariant/abc", "11", "gid://shopify/Product/100", "gid://shopify/ProductVariant/0", "gid://shopify/ProductVariant/99999999999999999999", ""]) {
      const c = await create([{ merchandiseId, quantity: 1 }]);
      assert.equal(c.cart, null, merchandiseId);
      assert.equal(c.userErrors.length, 1, merchandiseId);
    }
    assert.equal((await t.db.select().from(carts).where(eq(carts.orgId, shop.orgId))).length, 0);
    const c = await create([line(shop.B)]);
    const bad = await change(c, { kind: "update", lines: [{ id: "gid://shopify/CartLine/not-a-uuid", quantity: 2 }] });
    assert.equal(bad.userErrors[0].code, "INVALID_MERCHANDISE_LINE");
    const gone = await writeCart(shop.ctx, { kind: "note", note: "x" }, "gid://shopify/Cart/c1-missing?key=nope");
    assert.equal(gone.userErrors[0].field[0], "cartId");
  });

  test("CART-13 more than 250 lines in one call is refused; the cart's own total number of lines has no limit, as Shopify documents none", async () => {
    await t.db.update(variants).set({ inventoryPolicy: "continue" }).where(eq(variants.id, shop.B.id));
    const many = (n: number, tag: string) => Array.from({ length: n }, (_, i) => line(shop.B, 1, [{ key: "n", value: `${tag}${i}` }]));
    const over = await create(many(251, "a"));
    assert.equal(over.userErrors[0].code, "MAXIMUM_EXCEEDED");
    const c = await create(many(250, "a"));
    assert.deepEqual(c.userErrors, []);
    const more = await change(c, { kind: "add", lines: many(250, "b") });
    assert.deepEqual(more.userErrors, [], "GAP: a second call takes the cart past 250 lines");
    assert.equal((await savedLines(c.cart!.credentials.token)).length, 500);
  });

  test("CART-14 a cart is in the shop's currency; a variant in another currency is not applicable, and the buyer country picks the shipping zone only", async () => {
    const other = randomUUIDv7();
    const [prod] = await t.db.select().from(products).where(eq(products.orgId, shop.orgId));
    await t.db.insert(variants).values({ orgId: shop.orgId, id: other, legacyId: 77n, productId: prod.id, title: "USD one", position: 7, priceMinor: 500n, currency: "USD" });
    const c = await create([{ merchandiseId: "gid://shopify/ProductVariant/77", quantity: 1 }]);
    assert.equal(c.cart, null);
    assert.equal(c.userErrors[0].code, "MERCHANDISE_NOT_APPLICABLE");
    const ok = await create([line(shop.B)], { buyerIdentity: { countryCode: "US" } });
    assert.equal(ok.cart!.cart.currency, "CAD");
    assert.equal(ok.cart!.cart.buyerCountry, "US");
    assert.equal(ok.cart!.pricing.subtotalMinor, 1000n, "the price does not change with the country");
  });

  test("CART-16 buyer email is lowercased; surrounding spaces are removed", async () => {
    const c = await create([line(shop.B)], { buyerIdentity: { email: "  Ada.Lovelace@Example.COM " } });
    assert.deepEqual(c.userErrors, []);
    assert.equal(c.cart!.cart.buyerEmail, "ada.lovelace@example.com");
  });

  test("CART-17 an inventory policy of continue sells past the stock with no warning", async () => {
    await t.db.update(variants).set({ inventoryPolicy: "continue" }).where(eq(variants.id, shop.A.id));
    const c = await create([line(shop.A, 50)]);
    assert.deepEqual(qtys(c), [50]);
    assert.deepEqual(c.warnings, []);
  });

  test("CART-18 a quantity beyond 2^31-1 in total is refused as CART_TOO_LARGE", async () => {
    await t.db.update(variants).set({ inventoryPolicy: "continue" }).where(eq(variants.id, shop.A.id));
    const c = await create([line(shop.A, 2_147_483_647)]);
    assert.deepEqual(c.userErrors, []);
    const more = await change(c, { kind: "add", lines: [line(shop.A, 1)] });
    assert.equal(more.userErrors[0].code, "CART_TOO_LARGE");
  });

  test("CART-19 free shipping for selected countries: the cart's reason and the checkout's charge follow the delivery country", async () => {
    await t.db.update(shops).set({ flatShippingMinor: 900n }).where(eq(shops.orgId, shop.orgId));
    await setOnHand(shop.B.id, 100);
    await t.db.transaction((tx) => createDiscount(tx, shop.orgId, discountInput({ kind: "free_shipping", code: "SHIPNA", countries: ["ca", "US"] })));
    for (const [country, warnings, shipping, total] of [["FR", ["DISCOUNT_CURRENTLY_INACTIVE"], 900n, 5900n], ["CA", [], 0n, 5000n], ["us", [], 0n, 5000n]] as const) {
      const c = await create([line(shop.B, 5)], { discountCodes: ["SHIPNA"], buyerIdentity: { deliveryAddressPreferences: [{ deliveryAddress: { country } }] } });
      assert.deepEqual(c.warnings.map((w) => w.code), warnings, country);
      const res = await checkoutAt(c.cart!.credentials);
      assert.ok(res.status === 200 || res.status === 303, `${country}: checkout answered ${res.status}`);
      const [checkout] = await t.db.select().from(checkouts).where(and(eq(checkouts.orgId, shop.orgId), eq(checkouts.cartId, c.cart!.cart.id)));
      assert.deepEqual([checkout.subtotalMinor, checkout.shippingMinor, checkout.totalMinor], [5000n, shipping, total], country);
    }
  });
});

const NOW = 1_800_000_000;
let seq = 0;
const def = (over: Partial<EngineDiscount> & { code?: string | null } = {}): EngineDiscount =>
  ({ id: `d${++seq}`, title: over.code ?? "auto", method: "code", code: `C${seq}`, kind: "percentage", class: "order", combinesWith: { product: true, order: true, shipping: true }, basisPoints: 1000, ...over });
const asCodes = (...ds: EngineDiscount[]) => ds.map((d) => ({ code: d.code!, definition: d }));
const price = (lines: PriceLine[], ds: EngineDiscount[], ctx: Parameters<typeof priceCart>[3] = {}) =>
  priceCart(lines, [...asCodes(...ds.filter((d) => d.method === "code")), ...[]], "CAD", { now: new Date(NOW * 1000), automatic: ds.filter((d) => d.method === "automatic"), ...ctx });
const one = (unitMinor: bigint, quantity = 1, over: Partial<PriceLine> = {}): PriceLine => ({ id: `l${++seq}`, quantity, unitMinor, ...over });

describe("edge: discount pricing (engine)", () => {
  test("PRICE-01 two order codes that both allow combining stack: each is a share of the same base, not of what the other left", () => {
    const r = price([one(10_000n)], [def({ code: "A", basisPoints: 1000 }), def({ code: "B", basisPoints: 1000 })]);
    assert.deepEqual(r.discountCodes.map((d) => d.applicable), [true, true]);
    assert.equal(r.discountMinor, 2000n);
  });

  test("PRICE-02 two order codes that do not combine: the bigger saving applies, the other is DISCOUNT_CODE_NOT_HONOURED", () => {
    const no = { product: true, order: false, shipping: true };
    const r = price([one(10_000n)], [def({ code: "SMALL", basisPoints: 500, combinesWith: no }), def({ code: "BIG", basisPoints: 2000, combinesWith: no })]);
    assert.deepEqual(r.discountCodes.map((d) => [d.code, d.applicable]), [["SMALL", false], ["BIG", true]]);
    assert.equal((r.discountCodes[0] as { reason: string }).reason, "DISCOUNT_CODE_NOT_HONOURED");
    assert.equal(r.discountMinor, 2000n);
  });

  test("PRICE-03 an automatic discount and a code stack when each allows the other, and not when the automatic one forbids it", () => {
    const auto = def({ method: "automatic", code: null, title: "Auto", basisPoints: 1000 });
    const both = price([one(10_000n)], [auto, def({ code: "CODE", basisPoints: 1000 })]);
    assert.equal(both.discountMinor, 2000n);
    assert.deepEqual(both.applications.map((a) => a.applicable), [true, true]);
    const alone = price([one(10_000n)], [{ ...auto, combinesWith: { product: true, order: false, shipping: true } }, def({ code: "CODE", basisPoints: 500 })]);
    assert.equal(alone.discountMinor, 1000n);
    assert.equal(alone.discountCodes[0].applicable, false);
  });

  test("PRICE-04 a discount is taken off the sale price, not the compare-at or list price", () => {
    const sale = [{ priceMinor: 6000n, startsAt: NOW - 100, endsAt: NOW + 100 }];
    const r = price([one(10_000n, 1, { scheduled: sale }), one(8000n, 1, { compareAtMinor: 12_000n })], [def({ code: "TEN", basisPoints: 1000 })]);
    assert.equal(r.subtotalMinor, 14_000n);
    assert.equal(r.discountMinor, 1400n);
    assert.deepEqual([r.lines[0].unitMinor, r.lines[0].listMinor, r.lines[0].compareAtMinor], [6000n, 10_000n, 10_000n]);
    assert.equal(r.lines[1].compareAtMinor, 12_000n);
    const early = price([one(10_000n, 1, { scheduled: [{ priceMinor: 6000n, startsAt: NOW + 10, endsAt: null }] })], []);
    assert.equal(early.subtotalMinor, 10_000n, "a sale that has not started does not apply");
    const dearer = price([one(10_000n, 1, { scheduled: [{ priceMinor: 12_000n, startsAt: NOW - 10, endsAt: null }] })], []);
    assert.equal(dearer.subtotalMinor, 10_000n, "a scheduled price never raises the price");
  });

  test("PRICE-05 minimum subtotal and quantity use eligible items after combinable discounts", () => {
    const lines = [one(2500n, 2)];
    assert.equal(price(lines, [def({ code: "MIN", minimumSubtotalMinor: 5000n })]).discountMinor, 500n);
    const below = price(lines, [def({ code: "MIN", minimumSubtotalMinor: 5001n })]);
    assert.equal((below.discountCodes[0] as { reason: string }).reason, "DISCOUNT_PURCHASE_NOT_IN_RANGE");
    assert.equal(price(lines, [def({ code: "Q", minimumQuantity: 2 })]).discountMinor, 500n);
    const fewer = price(lines, [def({ code: "Q", minimumQuantity: 3 })]);
    assert.equal((fewer.discountCodes[0] as { reason: string }).reason, "DISCOUNT_QUANTITY_NOT_IN_RANGE");
    const half = def({ code: "HALF", class: "product", basisPoints: 5000 });
    assert.equal(price(lines, [def({ minimumSubtotalMinor: 2500n }), half]).discountMinor, 2750n);
    const shipping = def({ kind: "free_shipping", class: "shipping", minimumSubtotalMinor: 2501n });
    assert.partialDeepStrictEqual(price([one(5000n, 1, { requiresShipping: true })], [shipping, half]).discountCodes[0],
      { applicable: false, reason: "DISCOUNT_PURCHASE_NOT_IN_RANGE" });
    const bxgy = def({ kind: "buy_x_get_y", class: "product", buyQuantity: 1, getQuantity: 1, basisPoints: 10000 });
    const product = def({ class: "product", minimumSubtotalMinor: 2501n });
    for (const codes of [[bxgy, product], [product, bxgy]]) {
      const result = price(lines, codes);
      assert.partialDeepStrictEqual(result.discountCodes.find((d) => d.code === product.code), { applicable: false, reason: "DISCOUNT_PURCHASE_NOT_IN_RANGE" });
      assert.equal(result.discountMinor, 2500n);
    }
    const another = { ...bxgy, id: "another", code: "ANOTHER", minimumSubtotalMinor: 2501n };
    assert.equal(price(lines, [bxgy, another]).discountCodes.filter((d) => d.applicable).length, 1);
    assert.partialDeepStrictEqual(price(lines, [bxgy, def({ minimumQuantity: 2 })]).discountCodes[1], { applicable: false, reason: "DISCOUNT_QUANTITY_NOT_IN_RANGE" });
  });

  test("PRICE-05 product and order minimums are independent of code entry order", () => {
    for (const discountClass of ["order", "product"] as const) {
      const half = def({ code: "HALF", class: discountClass, basisPoints: 5000 });
      const min = def({ code: "MIN", class: discountClass, minimumSubtotalMinor: 5000n });
      const lines = [one(5000n)];
      const forward = price(lines, [half, min]);
      const reverse = price(lines, [min, half]);
      assert.deepEqual(forward.discountCodes, reverse.discountCodes.toReversed());
      assert.equal(forward.discountMinor, 3000n);
      assert.equal(reverse.discountMinor, forward.discountMinor);
    }
  });

  test("PRICE-05 rounding across order discounts leaves the same eligible quantity for shipping", () => {
    const lines = [one(2n, 1, { requiresShipping: true }), one(3n, 1, { requiresShipping: true })];
    const first = def({ id: "one", kind: "fixed_amount", amountMinor: 1n, currency: "CAD" });
    const second = def({ id: "two", kind: "fixed_amount", amountMinor: 2n, currency: "CAD" });
    const shipping = def({ kind: "free_shipping", class: "shipping", minimumQuantity: 2 });
    // Taking two cents first rounds both onto the second line, then the last cent empties it.
    for (const codes of [[first, second], [second, first]]) {
      const result = price(lines, [...codes, shipping]);
      assert.deepEqual(result.lines.map((line) => line.totalMinor), [1n, 1n]);
      assert.equal(result.discountCodes[2].applicable, true);
    }
  });

  test("PRICE-05 a failed order minimum leaves a non-combinable rival available", () => {
    const product = def({ class: "product", basisPoints: 5000 });
    const min = def({ code: "MIN", basisPoints: 6000, minimumSubtotalMinor: 2501n, combinesWith: { product: true, order: false, shipping: true } });
    const rival = def({ code: "RIVAL" });
    const result = price([one(5000n)], [min, product, rival]);
    assert.partialDeepStrictEqual(result.discountCodes[0], { applicable: false, reason: "DISCOUNT_PURCHASE_NOT_IN_RANGE" });
    assert.partialDeepStrictEqual(result.discountCodes[2], { applicable: true, amountMinor: 250n });
    assert.equal(result.discountMinor, 2750n);
  });

  test("PRICE-08 a code that has not started, has ended, or is switched off is DISCOUNT_CURRENTLY_INACTIVE; the window is [start, end)", () => {
    const r = (o: Partial<EngineDiscount>) => price([one(1000n)], [def({ code: "W", ...o })]);
    for (const o of [{ startsAt: NOW + 1 }, { endsAt: NOW }, { endsAt: NOW - 1 }, { active: false }]) {
      assert.equal((r(o).discountCodes[0] as { reason: string }).reason, "DISCOUNT_CURRENTLY_INACTIVE", JSON.stringify(o));
    }
    assert.equal(r({ startsAt: NOW }).discountCodes[0].applicable, true);
    assert.equal(r({ endsAt: NOW + 1 }).discountCodes[0].applicable, true);
  });

  test("PRICE-09 a percentage rounds half up to the minor unit, and a discount over three lines sums exactly with no line below zero", () => {
    assert.equal(price([one(1005n)], [def({ basisPoints: 1000 })]).discountMinor, 101n, "100.5 rounds up");
    assert.equal(price([one(1004n)], [def({ basisPoints: 1000 })]).discountMinor, 100n);
    const r = price([one(333n), one(333n), one(334n)], [def({ code: "T", basisPoints: 3333 })]);
    const allocated = r.lines.map((l) => l.allocations.get("T") ?? 0n);
    assert.equal(r.discountMinor, 333n);
    assert.equal(allocated.reduce((a, b) => a + b, 0n), 333n);
    assert.equal(r.lines.reduce((a, l) => a + l.totalMinor, 0n), r.subtotalMinor - 333n);
    assert.ok(r.lines.every((l) => l.totalMinor >= 0n));
    const cents = price([one(1n), one(1n), one(1n)], [def({ code: "H", basisPoints: 5000 })]);
    assert.equal(cents.lines.reduce((a, l) => a + (l.allocations.get("H") ?? 0n), 0n), cents.discountMinor);
  });

  test("PRICE-10 a fixed amount larger than the subtotal takes the whole subtotal and no more", () => {
    const r = price([one(700n), one(300n)], [def({ code: "BIG", kind: "fixed_amount", amountMinor: 5000n, currency: "CAD" })]);
    assert.equal(r.discountMinor, 1000n);
    assert.equal(r.totalMinor, 0n);
    assert.ok(r.lines.every((l) => l.totalMinor === 0n));
    const applicationAmount = r.applications[0].amountMinor;
    assert.equal(applicationAmount, 1000n, "the discount is recorded at what it took, not at its face value");
  });

  test("PRICE-12 a fixed-amount discount in another currency is not honoured; one with no minimum on a free item takes nothing", () => {
    const r = price([one(1000n)], [def({ code: "USD5", kind: "fixed_amount", amountMinor: 500n, currency: "USD" })]);
    assert.equal((r.discountCodes[0] as { reason: string }).reason, "DISCOUNT_CODE_NOT_HONOURED");
    const zero = price([one(0n)], [def({ code: "Z" })]);
    assert.equal(zero.discountCodes[0].applicable, false);
  });

  test("PRICE-16 a product discount is on the line it cuts, an order discount is spread over the lines but is not on them", () => {
    const r = price([one(6000n), one(4000n)], [def({ code: "ORD", basisPoints: 1000 }), def({ code: "PROD", class: "product", basisPoints: 1000 })]);
    assert.equal(r.discountMinor, 1000n + 900n);
    const [a] = r.lines;
    assert.equal(a.allocations.get("PROD"), 600n);
    assert.equal(a.allocations.get("ORD"), 540n, "the order discount is 10 percent of what the product discount left");
    assert.equal(a.lineLevelTotalMinor, 5400n, "the line shows the product discount only");
    assert.equal(a.totalMinor, 4860n);
    assert.equal(r.lineLevelSubtotalMinor, 5400n + 3600n);
    assert.equal(r.totalMinor, 8100n);
  });

  test("PRICE-17 buy 2 get 1 free: the free unit is the cheapest eligible one, and a cart below 3 units gets nothing", () => {
    const bxgy = def({ code: "B2G1", kind: "buy_x_get_y", class: "product", basisPoints: 10_000, buyQuantity: 2, getQuantity: 1 });
    const r = price([one(1000n, 2), one(400n, 1)], [bxgy]);
    assert.equal(r.discountMinor, 400n);
    assert.equal(price([one(1000n, 2)], [bxgy]).discountCodes[0].applicable, false);
  });

  test("PRICE-18 a percentage over 100 percent or at 0 is refused outright by the engine", () => {
    assert.throws(() => price([one(1000n)], [def({ basisPoints: 10_001 })]));
    assert.throws(() => price([one(1000n)], [def({ basisPoints: 0 })]));
  });

  test("PRICE-19 stacked discounts never take the total below zero, whichever order they apply in", () => {
    const ds = [def({ code: "A", kind: "fixed_amount", amountMinor: 900n, currency: "CAD" }), def({ code: "B", kind: "fixed_amount", amountMinor: 900n, currency: "CAD" }), def({ code: "C", basisPoints: 10_000 })];
    for (const order of [ds, [...ds].reverse()]) {
      const r = price([one(1000n)], order);
      assert.equal(r.totalMinor, 0n);
      assert.equal(r.discountMinor, 1000n);
      assert.ok(r.lines.every((l) => l.totalMinor >= 0n));
    }
  });
});

describe("edge: discount codes through the cart and checkout", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  before(async () => { t = await testDatabase("ecp2"); });
  after(async () => { await t.drop(); });
  beforeEach(async () => {
    shop = await seedShop(t.db, { stockA: 5 });
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });
  const code = (c: string, values: Partial<typeof discountCodes.$inferInsert> = {}) =>
    t.db.insert(discountCodes).values({ orgId: shop.orgId, id: randomUUIDv7(), code: c, kind: "percentage", percentOff: "10.00", ...values });
  const withCodes = (codes: string[], lines: { merchandiseId: string; quantity: number }[] = [{ merchandiseId: shop.B.gid, quantity: 1 }]) =>
    writeCart(shop.ctx, { kind: "create", input: { lines, discountCodes: codes } });
  const otherProduct = async () => {
    const productId = randomUUIDv7(), id = randomUUIDv7();
    await t.db.insert(products).values({ orgId: shop.orgId, id: productId, legacyId: 200n, handle: "mug", title: "Mug" });
    await t.db.insert(variants).values({ orgId: shop.orgId, id, legacyId: 21n, productId, title: "Default Title", position: 1, priceMinor: 3000n, currency: "CAD" });
    await t.db.insert(inventoryLevels).values({ orgId: shop.orgId, variantId: id, locationId: shop.locationId, onHand: 5 });
    await t.db.insert(inventoryAdjustments).values({ orgId: shop.orgId, id: randomUUIDv7(), variantId: id, locationId: shop.locationId, onHandDelta: 5, reason: "seed" });
    return { productId, id, gid: "gid://shopify/ProductVariant/21" };
  };

  test("PRICE-13 a code is matched whatever its case; spaces around it are ignored", async () => {
    for (const typed of ["save10", "SaVe10", "  SAVE10 ", "SAVE10\n"]) {
      const c = await withCodes([typed]);
      assert.equal(c.cart!.pricing.discountMinor, 100n, JSON.stringify(typed));
      assert.deepEqual(c.warnings, [], JSON.stringify(typed));
    }
    const unknown = await withCodes(["NOPE"]);
    assert.deepEqual(unknown.warnings.map((w) => w.code), ["DISCOUNT_NOT_FOUND"]);
    assert.equal(unknown.cart!.pricing.discountMinor, 0n);
  });

  test("PRICE-14 a code for one product does nothing on a cart without it, and takes only that product's lines on a cart with it", async () => {
    const mug = await otherProduct();
    const [tee] = await t.db.select().from(products).where(and(eq(products.orgId, shop.orgId), eq(products.handle, "tee")));
    await code("MUGONLY", { percentOff: "50.00", appliesTo: "products", productIds: [mug.productId] });
    const none = await withCodes(["MUGONLY"]);
    assert.deepEqual(none.warnings.map((w) => w.code), ["DISCOUNT_NO_ENTITLED_LINE_ITEMS"]);
    assert.equal(none.cart!.pricing.discountMinor, 0n);
    const mixed = await withCodes(["MUGONLY"], [{ merchandiseId: shop.B.gid, quantity: 1 }, { merchandiseId: mug.gid, quantity: 2 }]);
    assert.deepEqual(mixed.warnings, []);
    assert.equal(mixed.cart!.pricing.discountMinor, 3000n);
    assert.deepEqual(mixed.cart!.pricing.lines.map((l) => l.allocations.size), [0, 1].reverse().map((n) => n), "only the mug line is cut");
    assert.ok(tee);
  });

  test("PRICE-11 a 100 percent code takes the items to zero and shipping is still due; with free shipping too the order is placed with no payment", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], ["FREE"]);
    assert.deepEqual([c.checkout.subtotalMinor, c.checkout.discountMinor, c.checkout.shippingMinor, c.checkout.totalMinor], [1000n, 1000n, 500n, 500n]);
    // With free shipping too the cart totals zero: it is placed with no Stripe session and no payment (src/edge/zero-total.test.ts), once it has an email and a delivery address.
    await t.db.update(shops).set({ flatShippingMinor: 0n }).where(eq(shops.orgId, shop.orgId));
    await t.pool.query("update base.cm__variants set requires_shipping = false where org_id = $1", [shop.orgId]);
    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], ["FREE"], "free@example.com");
    const sessions = stripe.sessions.size;
    const review = await app.request(`/checkout/${cart.token}?key=${cart.key}`);
    assert.equal(review.status, 200);
    const reviewHtml = await review.text();
    const action = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
    const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
    const placed = await app.request(action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
      body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
    });
    assert.equal(placed.status, 303);
    assert.equal(stripe.sessions.size, sessions, "no Stripe session");
    const [order] = await t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.email, "free@example.com")));
    assert.equal(order.holdReason, null, order.holdReason ?? "");
    assert.deepEqual([order.totalMinor, order.financialStatus], [0n, "paid"]);
    assert.equal(await usedCount(t.db, shop.orgId, "FREE"), 2);
  });

  test("PRICE-20 a code's use is counted when the checkout starts and given back when the session expires", async () => {
    await code("ONE", { usageLimit: 1 });
    const first = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], ["ONE"]);
    assert.equal(await usedCount(t.db, shop.orgId, "ONE"), 1);
    const second = await withCodes(["ONE"]);
    assert.deepEqual(second.warnings.map((w) => w.code), ["DISCOUNT_USAGE_LIMIT_REACHED"]);
    stripe.sessions.get(first.sessionId)!.status = "expired";
    const res = await deliver(app, shop.orgId, stripeEvent("checkout.session.expired", { id: first.sessionId, object: "checkout.session", client_reference_id: first.checkout.id, metadata: { org_id: shop.orgId, checkout_id: first.checkout.id } }));
    assert.equal(res.status, 200);
    assert.equal(await usedCount(t.db, shop.orgId, "ONE"), 0);
    assert.deepEqual((await withCodes(["ONE"])).warnings, []);
  });

  test("PRICE-21 a discount made in the admin combines with nothing unless it says which classes it combines with; the second code is then not applied", async () => {
    const make = (c: string, combinesWith?: { product?: boolean; order?: boolean; shipping?: boolean }) =>
      t.db.transaction((tx) => createDiscount(tx, shop.orgId, discountInput({ kind: "percentage", code: c, percentOff: "10.00", ...(combinesWith ? { combinesWith } : {}) })));
    const a = await make("TENA");
    assert.deepEqual(a.combinesWith, { product: false, order: false, shipping: false }, "the default is Shopify's: combine with nothing");
    await make("TENB");
    const alone = await withCodes(["TENA", "TENB"]);
    assert.equal(alone.cart!.pricing.discountMinor, 100n, "only one of the two is taken off");
    assert.deepEqual(alone.cart!.pricing.discountCodes.map((d) => d.applicable).sort(), [false, true]);

    await make("OPTA", { order: true });
    await make("OPTB", { order: true });
    const opted = await withCodes(["OPTA", "OPTB"]);
    assert.deepEqual(opted.cart!.pricing.discountCodes.map((d) => d.applicable), [true, true], "two order discounts that opted in combine");
    assert.equal(opted.cart!.pricing.discountMinor, 200n);
  });

  test("PRICE-22 an order-wide code is recorded on the order with the amount it took, and the invariants hold", async () => {
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 2 }], ["SAVE10", "FIVEOFF"]);
    assert.deepEqual([c.checkout.subtotalMinor, c.checkout.discountMinor], [4000n, 400n + 500n]);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), shipping: { amount: 500 } })));
    const [order] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    assert.equal(order.holdReason, null, order.holdReason ?? "");
    assert.equal(order.totalMinor, 4000n - 900n + 500n);
    const found = await checkInvariants(t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  });
});
