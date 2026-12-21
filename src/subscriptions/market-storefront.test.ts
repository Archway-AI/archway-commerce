import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { setTestOnHand } from "../checkout/test-support.ts";
import { marketCountries, markets, products, sellingPlans, shops } from "../db/schema.ts";
import { API_VERSION } from "../http/api-version.ts";
import { CatalogCache } from "../http/catalog-cache.ts";
import { marketWorld, type MarketWorld } from "../markets/test-support.ts";
import { createShopApp } from "../server.ts";
import { GROUP_BODY, type Json, STOREFRONT_TOKEN } from "./test-support.ts";

async function fixture(t: TestContext, tag: string) {
  const w = await marketWorld(tag);
  t.after(w.done);
  const { orgId } = w.shop;
  await w.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(STOREFRONT_TOKEN).digest("hex") }).where(eq(shops.orgId, orgId));
  const [product] = await w.db.select({ id: products.id }).from(products).where(eq(products.orgId, orgId));
  const group = GROUP_BODY(product.id);
  await w.ok("POST", "/selling-plan-groups", {
    ...group, plans: [
      ...group.plans,
      { name: "Quarterly trial", options: ["3 months"], billing: { interval: "MONTH", intervalCount: 3 }, adjustment: { type: "price", value: 700 }, trialDays: 7 },
      { name: "Yearly", options: ["1 year"], billing: { interval: "YEAR" } },
    ],
  }, 201);
  return w;
}

async function storefront(w: MarketWorld, cache: "0" | "1") {
  const server = await createShopApp(w.db, { env: { ARCHWAY_STOREFRONT_CACHE: cache } });
  return async (query: string, variables: Json) => {
    const response = await server.request("/api/" + API_VERSION + "/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "X-Shopify-Storefront-Access-Token": STOREFRONT_TOKEN },
      body: JSON.stringify({ query, variables }),
    });
    const result = await response.json() as { data: Json; errors?: unknown[] };
    assert.equal(response.status, 200, JSON.stringify(result.errors));
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return result.data;
  };
}

const plan = `id priceAdjustments { adjustmentValue {
  ... on SellingPlanPercentagePriceAdjustment { adjustmentPercentage }
  ... on SellingPlanFixedAmountPriceAdjustment { adjustmentAmount { amount currencyCode } }
  ... on SellingPlanFixedPriceAdjustment { price { amount currencyCode } }
} }`;
const allocation = `sellingPlan { ${plan} }
  priceAdjustments { compareAtPrice { amount currencyCode } price { amount currencyCode } perDeliveryPrice { amount currencyCode } }
  checkoutChargeAmount { amount currencyCode } remainingBalanceChargeAmount { amount currencyCode }`;
const catalog = `query($country: CountryCode!) @inContext(country: $country) {
  product(handle: "tee") {
    sellingPlanGroups(first: 1) { nodes { sellingPlans(first: 4) { nodes { ${plan} } } } }
    variants(first: 2) { nodes { id price { amount currencyCode } sellingPlanAllocations(first: 4) { nodes { ${allocation} } } } }
  }
}`;
const cart = `mutation($country: CountryCode!, $lines: [CartLineInput!]!) @inContext(country: $country) {
  cartCreate(input: { lines: $lines }) {
    userErrors { message }
    cart { lines(first: 4) { nodes { cost { amountPerQuantity { amount currencyCode } } sellingPlanAllocation { ${allocation} } } } }
  }
}`;

test("plan groups, allocations and cart lines quote the same market prices, including trials and fixed overrides", async t => {
  const w = await fixture(t, "market_plans");
  await setTestOnHand(w.db, w.shop.orgId, w.shop.A.id, w.shop.locationId, 20);
  // A market with no exchange rate falls back to shop currency everywhere.
  const marketId = randomUUIDv7();
  await w.db.insert(markets).values({ orgId: w.shop.orgId, id: marketId, legacyId: 101n, handle: "de", name: "Germany", currency: "EUR" });
  await w.db.insert(marketCountries).values({ orgId: w.shop.orgId, marketId, country: "DE" });
  const request = await storefront(w, "0");
  for (const [country, currencyCode, id, unit, percentage, discounted, discount, fixed] of [
    ["US", "USD", w.shop.A.gid, "20.0", "18.0", "15.0", "5.0", "7.0"],
    ["DE", "USD", w.shop.A.gid, "20.0", "18.0", "15.0", "5.0", "7.0"],
    ["CA", "CAD", w.shop.A.gid, "26.99", "24.29", "20.19", "6.8", "9.52"],
    ["CA", "CAD", w.shop.B.gid, "15.0", "13.5", "8.2", "6.8", "9.52"],
    ["GB", "GBP", w.shop.A.gid, "16.0", "14.4", "12.05", "3.95", "5.53"],
  ]) {
    const money = (amount: string) => ({ amount, currencyCode });
    const { product } = await request(catalog, { country });
    const plans: Json[] = product.sellingPlanGroups.nodes[0].sellingPlans.nodes;
    const variant = product.variants.nodes.find((v: Json) => v.id === id);
    assert.deepEqual(variant.price, money(unit), country);
    const lines = plans.map(p => ({ merchandiseId: id, sellingPlanId: p.id, quantity: 1 }));
    const { cartCreate } = await request(cart, { country, lines });
    assert.deepEqual(cartCreate.userErrors, []);
    const items: Json[] = cartCreate.cart.lines.nodes;
    assert.equal(items.length, 4);
    assert.deepEqual(plans.map(p => p.priceAdjustments), [
      [{ adjustmentValue: { adjustmentPercentage: 10 } }],
      [{ adjustmentValue: { adjustmentAmount: money(discount) } }],
      [{ adjustmentValue: { price: money(fixed) } }],
      [],
    ], country);
    const allocations: Json[] = variant.sellingPlanAllocations.nodes;
    assert.equal(allocations.length, 4);
    for (const [i, amount] of [percentage, discounted, fixed, unit].entries()) {
      const item = items.find(l => l.sellingPlanAllocation.sellingPlan.id === plans[i].id);
      assert.ok(item);
      const price = money(amount);
      assert.deepEqual(item.cost.amountPerQuantity, price);
      assert.deepEqual(allocations[i], {
        sellingPlan: plans[i],
        priceAdjustments: [{ compareAtPrice: money(unit), price, perDeliveryPrice: price }],
        checkoutChargeAmount: i === 2 ? money("0.0") : price,
        remainingBalanceChargeAmount: i === 2 ? price : money("0.0"),
      }, country);
      assert.deepEqual(item.sellingPlanAllocation, allocations[i], country);
    }
  }
});

// Only request fields on the public catalog cache allowlist.
const cacheable = `query($country: CountryCode!) @inContext(country: $country) {
  product(handle: "tee") { variants(first: 2) { nodes {
    price { amount currencyCode }
    sellingPlanAllocations(first: 4) { nodes {
      sellingPlan { id } priceAdjustments { compareAtPrice { amount currencyCode } price { amount currencyCode } }
    } }
  } } }
}`;

test("cached plan allocations isolate countries and reprice on market, rate and plan edits", async t => {
  const w = await fixture(t, "cached_plans");
  const cached = await storefront(w, "1");
  const direct = await storefront(w, "0");
  const get = t.mock.method(CatalogCache.prototype, "get");
  const check = async (country: string, currencyCode: string, unit: string, monthly: string, hit: boolean) => {
    const before = get.mock.callCount();
    const data = await cached(cacheable, { country });
    assert.deepEqual(data, await direct(cacheable, { country }));
    assert.equal(get.mock.callCount(), before + 1);
    assert.equal(get.mock.calls.at(-1)?.result !== undefined, hit);
    const variant = data.product.variants.nodes[1];
    assert.deepEqual(variant.price, { amount: unit, currencyCode });
    assert.deepEqual(variant.sellingPlanAllocations.nodes[1].priceAdjustments, [
      { compareAtPrice: variant.price, price: { amount: monthly, currencyCode } },
    ]);
  };
  for (const hit of [false, true]) {
    await check("US", "USD", "10.0", "5.0", hit);
    await check("CA", "CAD", "15.0", "8.2", hit);
  }
  await w.ok("PUT", `/markets/${w.ca.uuid}/prices`, {
    prices: [{ variantId: w.shop.B.gid, price: { amount: "16.25", currencyCode: "CAD" } }],
  });
  for (const hit of [false, true]) await check("CA", "CAD", "16.25", "9.45", hit);
  await w.ok("PUT", "/exchange-rates", { quoteCurrency: "CAD", rate: "1.50", source: "test-later" });
  for (const hit of [false, true]) await check("CA", "CAD", "16.25", "8.75", hit);
  await w.db.update(sellingPlans).set({ adjustmentValue: 400n }).where(and(eq(sellingPlans.orgId, w.shop.orgId), eq(sellingPlans.adjustmentType, "fixed_amount")));
  for (const hit of [false, true]) {
    await check("US", "USD", "10.0", "6.0", hit);
    await check("CA", "CAD", "16.25", "10.25", hit);
  }
});
