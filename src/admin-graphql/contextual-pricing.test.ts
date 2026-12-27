import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { fakeDeps, FakeStripe } from "../checkout/test-support.ts";
import { markets, products, shops } from "../db/schema.ts";
import { marketWorld } from "../markets/test-support.ts";
import { ADMIN_TOKEN, type Json } from "../orders/test-support.ts";
import { createApp } from "../server.ts";

test("country pricing follows the shopper's active market for fixed prices, conversions, compare-at and rounding", async (t) => {
  const w = await marketWorld("admin_context_pricing");
  t.after(() => w.done());
  const { orgId, A, B } = w.shop;
  const token = "context-pricing-storefront";
  await w.db.update(shops).set({ storefrontTokenSha256: createHash("sha256").update(token).digest("hex") }).where(eq(shops.orgId, orgId));
  const store = await createApp(w.db, fakeDeps(new FakeStripe()));
  async function call(query: string, storefront = false) {
    const response = await (storefront ? store : w.app).request(storefront ? "/api/2026-10/graphql.json" : "/admin/api/2026-10/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", ...(storefront ? { "x-shopify-storefront-access-token": token } : { "x-shopify-access-token": ADMIN_TOKEN }) },
      body: JSON.stringify({ query }),
    });
    const result = await response.json() as Json;
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return result.data;
  }
  const amounts = "price { amount currencyCode } compareAtPrice { amount currencyCode }";
  const range = "priceRange { minVariantPrice { amount currencyCode } maxVariantPrice { amount currencyCode } }";
  const audit = "auditTrail { priceAdjustments { type value price { amount currencyCode } } }";
  const query = `{
    product(id:"gid://shopify/Product/100") {
      ca: contextualPricing(context:{country:CA}) {
        ${range} fixedQuantityRulesCount
        minVariantPricing { ${amounts} ${audit} quantityRule { minimum maximum increment isDefault originType productVariant { id } } }
        maxVariantPricing { ${amounts} ${audit} quantityRule { productVariant { id } } }
      }
      gb: contextualPricing(context:{country:GB}) { ${range} }
      home: contextualPricing(context:{}) { ${range} }
    }
    variant: productVariant(id:"${B.gid}") { contextualPricing(context:{country:CA}) {
      ${amounts} unitPrice { amount } quantityPriceBreaks(first:3) { nodes { minimumQuantity } pageInfo { hasNextPage } }
    } }
  }`;
  const storefrontQuery = `query @inContext(country:CA) { product(handle:"tee") { ${range} variants(first:5) { nodes { id ${amounts} } } } }`;
  const { product: { ca, gb, home }, variant } = await call(query);
  const shopper = (await call(storefrontQuery, true)).product;
  assert.deepEqual(ca.priceRange, shopper.priceRange);
  assert.deepEqual(ca.priceRange.minVariantPrice, { amount: "15.0", currencyCode: "CAD" });
  assert.deepEqual(ca.priceRange.maxVariantPrice, { amount: "26.99", currencyCode: "CAD" });
  assert.deepEqual(gb.priceRange.maxVariantPrice, { amount: "16.0", currencyCode: "GBP" });
  assert.deepEqual(home.priceRange.maxVariantPrice, { amount: "20.0", currencyCode: "USD" });
  assert.equal(ca.fixedQuantityRulesCount, 0);
  assert.deepEqual(ca.minVariantPricing.quantityRule, { minimum: 1, maximum: null, increment: 1, isDefault: true, originType: "RELATIVE", productVariant: { id: B.gid } });
  assert.equal(ca.maxVariantPricing.quantityRule.productVariant.id, A.gid);
  assert.equal(variant.contextualPricing.compareAtPrice.amount, "19.0");
  assert.deepEqual(variant.contextualPricing.quantityPriceBreaks, { nodes: [], pageInfo: { hasNextPage: false } });
  assert.equal(variant.contextualPricing.unitPrice, null);
  for (const node of [ca.minVariantPricing, ca.maxVariantPricing]) {
    const expected = shopper.variants.nodes.find((v: Json) => v.id === node.quantityRule.productVariant.id);
    assert.deepEqual(node.price, expected.price);
    assert.deepEqual(node.compareAtPrice, expected.compareAtPrice);
    assert.deepEqual(node.auditTrail.priceAdjustments.at(-1).price, node.price);
  }
  assert.equal(ca.minVariantPricing.auditTrail.priceAdjustments.at(-1).type, "REPLACEMENT");
  assert.equal(ca.maxVariantPricing.auditTrail.priceAdjustments.at(-1).value, "-0.21");

  // A combined listing can own no variants. Its extrema still belong to their actual products.
  const parentId = randomUUID();
  await w.db.insert(products).values({ orgId, id: parentId, legacyId: 101n, title: "Collection tee", handle: "all-tees" });
  await w.db.update(products).set({ combinedListingParentId: parentId }).where(and(eq(products.orgId, orgId), eq(products.legacyId, 100n)));
  const combined = (await call(`{ product(id:"gid://shopify/Product/101") {
    priceRangeV2 { minVariantPrice { amount currencyCode } }
    contextualPricing(context:{country:CA}) {
      ${range} minVariantPricing { quantityRule { productVariant { id product { id } } } }
    }
  } }`)).product;
  const listing = (await call(storefrontQuery.replace('"tee"', '"all-tees"'), true)).product;
  assert.deepEqual(combined.contextualPricing.priceRange, listing.priceRange);
  assert.deepEqual(combined.contextualPricing.minVariantPricing.quantityRule.productVariant, { id: B.gid, product: { id: "gid://shopify/Product/100" } });
  assert.deepEqual(combined.priceRangeV2.minVariantPrice, home.priceRange.minVariantPrice);

  const canada = and(eq(markets.orgId, orgId), eq(markets.id, w.ca.uuid));
  await w.db.update(markets).set({ priceAdjustmentBp: -6000 }).where(canada);
  const adjusted = (await call(query)).product.ca;
  assert.deepEqual(adjusted.priceRange, (await call(storefrontQuery, true)).product.priceRange);
  assert.equal(adjusted.minVariantPricing.quantityRule.productVariant.id, A.gid);
  assert.equal(adjusted.maxVariantPricing.quantityRule.productVariant.id, B.gid);
  assert.equal(adjusted.minVariantPricing.auditTrail.priceAdjustments[2].value, "0.4");

  await w.db.update(markets).set({ enabled: false }).where(canada);
  const fallback = (await call(query)).product.ca;
  assert.deepEqual(fallback.priceRange, home.priceRange);
  assert.deepEqual(fallback.priceRange, (await call(storefrontQuery, true)).product.priceRange);
  assert.equal(fallback.minVariantPricing.compareAtPrice, null);
});
