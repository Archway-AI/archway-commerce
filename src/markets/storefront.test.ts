// Markets through the Storefront API: @inContext(country, language), localization, MoneyV2 in the presentment currency on products, variants and carts.
// Through the real GraphQL route, on a real Postgres. The shop sells in CAD from Canada; the United Kingdom sells in GBP.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { exchangeRates, marketCountries, marketPrices, markets, shops } from "../db/schema.ts";
import { createApp } from "../server.ts";
import { fakeDeps, FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";

const TOKEN = "storefront-token-for-market-tests";

describe("markets in the Storefront API", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;

  const call = async (query: string, variables: Record<string, unknown> = {}) => {
    const res = await app.request("/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN }, body: JSON.stringify({ query, variables }),
    });
    const json = (await res.json()) as { data?: any; errors?: unknown };
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data;
  };
  const market = async (name: string, handle: string, legacyId: bigint, country: string, currency: string, o: Partial<typeof markets.$inferInsert> = {}) => {
    const id = randomUUIDv7();
    await t.db.insert(markets).values({ orgId: shop.orgId, id, legacyId, handle, name, currency, ...o });
    await t.db.insert(marketCountries).values({ orgId: shop.orgId, country, marketId: id });
    return id;
  };
  const rate = (quote: string, value: string) => t.db.insert(exchangeRates).values({ orgId: shop.orgId, id: randomUUIDv7(), baseCurrency: "CAD", quoteCurrency: quote, rate: value, source: "test", fetchedAt: new Date() });

  const PRODUCT = `product(handle: "tee") { priceRange { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }
    compareAtPriceRange { minVariantPrice { amount currencyCode } }
    variants(first: 5) { nodes { title price { amount currencyCode } compareAtPrice { amount currencyCode } } } }`;
  const prices = (data: any) => Object.fromEntries(data.product.variants.nodes.map((v: any) => [v.title, v.price]));

  before(async () => {
    t = await testDatabase("sfm");
    shop = await seedShop(t.db, { stockA: 5 });
    await t.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") }).where(eq(shops.orgId, shop.orgId));
    app = await createApp(t.db, fakeDeps(new FakeStripe()));
    await market("Canada", "canada", 1n, "CA", "CAD", { isPrimary: true });
    const uk = await market("United Kingdom", "united-kingdom", 2n, "GB", "GBP", { rounding: "ends_99", taxInclusive: true });
    await market("Germany", "germany", 3n, "DE", "EUR");
    await rate("GBP", "0.5800000000");
    await t.db.insert(marketPrices).values({ orgId: shop.orgId, marketId: uk, variantId: shop.B.id, priceMinor: 800n, compareAtMinor: 1000n });
  });
  after(async () => { await t.drop(); });

  test("a shopper in the primary market sees the shop's prices and currency", async () => {
    const data = await call(`query @inContext(country: CA) { ${PRODUCT} }`);
    assert.deepEqual(prices(data), { Small: { amount: "20.0", currencyCode: "CAD" }, Large: { amount: "10.0", currencyCode: "CAD" } });
    assert.deepEqual(data.product.priceRange.minVariantPrice, { amount: "10.0", currencyCode: "CAD" });
  });

  test("a shopper in the UK sees GBP: converted and put on .99, or a fixed price where there is one", async () => {
    const data = await call(`query @inContext(country: GB, language: EN) { ${PRODUCT} }`);
    assert.deepEqual(prices(data), { Small: { amount: "11.99", currencyCode: "GBP" }, Large: { amount: "8.0", currencyCode: "GBP" } }, "CAD 20.00 x 0.58 = 11.60, nearest .99 is 11.99; Large is fixed at 8.00");
    assert.deepEqual(data.product.priceRange, { minVariantPrice: { amount: "8.0", currencyCode: "GBP" }, maxVariantPrice: { amount: "11.99", currencyCode: "GBP" } });
    assert.deepEqual(data.product.compareAtPriceRange.minVariantPrice, { amount: "10.0", currencyCode: "GBP" });
    assert.equal(data.product.variants.nodes.find((v: any) => v.title === "Large").compareAtPrice.amount, "10.0");
    assert.equal(data.product.variants.nodes.find((v: any) => v.title === "Small").compareAtPrice, null);
  });

  test("a country with no stored rate, or in no market, is sold to in the shop currency", async () => {
    for (const country of ["DE", "FR"]) {
      const data = await call(`query @inContext(country: ${country}) { ${PRODUCT} }`);
      assert.equal(prices(data).Small.currencyCode, "CAD", country);
      assert.equal(prices(data).Small.amount, "20.0");
    }
  });

  test("localization lists the countries the shop sells to, each with its market's currency", async () => {
    const data = await call(`query @inContext(country: GB, language: EN) { localization {
      country { isoCode name currency { isoCode name symbol } market { handle } availableLanguages { isoCode } }
      language { isoCode } market { handle }
      availableCountries { isoCode currency { isoCode } market { handle } } } }`);
    const l = data.localization;
    assert.equal(l.country.isoCode, "GB");
    assert.deepEqual(l.country.currency, { isoCode: "GBP", name: "British Pound", symbol: "£" });
    assert.equal(l.market.handle, "united-kingdom");
    assert.equal(l.language.isoCode, "EN");
    const by = Object.fromEntries(l.availableCountries.map((c: any) => [c.isoCode, c.currency.isoCode]));
    assert.deepEqual(by, { CA: "CAD", DE: "CAD", GB: "GBP" }, "Germany's market has no rate yet, so it is sold in CAD");
  });

  test("paymentSettings names the shop currency and the presentment currencies that have a rate", async () => {
    const data = await call(`query { shop { paymentSettings { currencyCode countryCode enabledPresentmentCurrencies } } }`);
    assert.deepEqual(data.shop.paymentSettings, { currencyCode: "CAD", countryCode: "CA", enabledPresentmentCurrencies: ["CAD", "GBP"] });
  });

  test("a cart made for a UK shopper is in GBP, and moves to CAD when the buyer's country changes", async () => {
    const CART = `cart { id buyerIdentity { countryCode } cost { subtotalAmount { amount currencyCode } totalAmount { amount currencyCode } }
      lines(first: 5) { nodes { cost { amountPerQuantity { amount currencyCode } totalAmount { amount currencyCode } compareAtAmountPerQuantity { amount } } } } } userErrors { field message code }`;
    const made = (await call(`mutation($v: ID!) @inContext(country: GB) { cartCreate(input: { lines: [{ merchandiseId: $v, quantity: 2 }] }) { ${CART} } }`, { v: shop.A.gid })).cartCreate;
    assert.deepEqual(made.userErrors, []);
    assert.deepEqual(made.cart.cost.totalAmount, { amount: "23.98", currencyCode: "GBP" });
    assert.deepEqual(made.cart.lines.nodes[0].cost.amountPerQuantity, { amount: "11.99", currencyCode: "GBP" });
    assert.equal(made.cart.buyerIdentity.countryCode, "GB");
    const moved = (await call(`mutation($id: ID!) @inContext(country: CA) { cartBuyerIdentityUpdate(cartId: $id, buyerIdentity: { countryCode: CA }) { ${CART} } }`, { id: made.cart.id })).cartBuyerIdentityUpdate;
    assert.deepEqual(moved.userErrors, []);
    assert.deepEqual(moved.cart.cost.totalAmount, { amount: "40.0", currencyCode: "CAD" });
  });

  test("a HUF market cart displays money in the same units as the product catalogue", async () => {
    await market("Hungary", "hungary", 4n, "HU", "HUF");
    await rate("HUF", "250");
    const catalogue = await call(`query @inContext(country: HU) { ${PRODUCT} }`);
    assert.deepEqual(prices(catalogue).Small, { amount: "5000.0", currencyCode: "HUF" });

    const made = (await call(`mutation($v: ID!) @inContext(country: HU) {
      cartCreate(input: { lines: [{ merchandiseId: $v, quantity: 1 }] }) {
        cart { cost { totalAmount { amount currencyCode } } }
      }
    }`, { v: shop.A.gid })).cartCreate;
    assert.deepEqual(made.cart.cost.totalAmount, prices(catalogue).Small);
  });
});
