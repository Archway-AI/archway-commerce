// The country modes of the Storefront conformance run (CONFORMANCE_COUNTRY=CA|GB): what a recorded answer must become in a market, and that a
// wrong answer cannot pass for it. The comparator itself is conformance/lib/country.ts.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { firstDiff } from "../../conformance/lib/diff.ts";
import { CONFORMANCE_MARKETS, expectedInMarket } from "../../conformance/lib/country.ts";

// A recorded answer: a product with a price, a price range and a list of variants.
const recorded = {
  data: { products: { nodes: [{
    title: "Hat", price: { amount: "10.0", currencyCode: "CAD" }, compareAtPrice: null,
    priceRange: { minVariantPrice: { amount: "5.0", currencyCode: "CAD" }, maxVariantPrice: { amount: "29.0", currencyCode: "CAD" } },
    variants: { nodes: [{ price: { amount: "29.0", currencyCode: "CAD" } }] },
  }] } },
};
const GB = CONFORMANCE_MARKETS.GB;
const CA = CONFORMANCE_MARKETS.CA;

describe("what a recorded answer becomes in a market", () => {
  test("Canada, the shop's own market, keeps every amount; the UK converts each at 0.58 onto .99 prices", () => {
    assert.deepEqual(expectedInMarket(recorded, CA), recorded);
    const gb = expectedInMarket(recorded, GB) as typeof recorded;
    const [p] = gb.data.products.nodes;
    assert.deepEqual(p.price, { amount: "5.99", currencyCode: "GBP" }, "10.00 x 0.58 = 5.80, the nearest .99 is 5.99");
    assert.deepEqual(p.priceRange.minVariantPrice, { amount: "2.99", currencyCode: "GBP" }, "5.00 x 0.58 = 2.90, the nearest .99 is 2.99");
    assert.deepEqual(p.variants.nodes[0].price, { amount: "16.99", currencyCode: "GBP" }, "29.00 x 0.58 = 16.82, the nearest .99 is 16.99");
    assert.equal(p.compareAtPrice, null);
  });
});

describe("a wrong answer does not pass for the right one", () => {
  const want = expectedInMarket(recorded, GB);
  const answer = () => structuredClone(want) as typeof recorded;

  test("the right answer passes", () => assert.equal(firstDiff(want, answer()), null));

  test("a null price object where a price is expected fails", () => {
    const got = answer();
    (got.data.products.nodes[0] as { price: unknown }).price = null;
    assert.ok(firstDiff(want, got));
  });

  test("a price in another currency or amount fails", () => {
    const wrongCurrency = answer();
    wrongCurrency.data.products.nodes[0].price.currencyCode = "CAD";
    assert.ok(firstDiff(want, wrongCurrency));
    const wrongAmount = answer();
    wrongAmount.data.products.nodes[0].price.amount = "10.0";
    assert.ok(firstDiff(want, wrongAmount));
  });

  test("an empty list where a populated one is expected fails", () => {
    const got = answer();
    got.data.products.nodes = [];
    assert.ok(firstDiff(want, got));
  });
});
