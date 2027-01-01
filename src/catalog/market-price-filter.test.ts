// Storefront market-currency price filtering: collection.products(filters: [{ price }]) and search(productFilters: [{ price }])
// under @inContext(country: ...) must filter by each variant's effective market price (fixed cm__market_prices override when present,
// otherwise FX-converted, basis-point-adjusted, and rounded base price matching rendered Variant.price), leaving primary/no-market
// base-currency queries untouched.
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import {
  collectionProducts,
  collections,
  exchangeRates,
  filterSettings,
  marketCountries,
  marketPrices,
  markets,
  products,
  shops,
  variants,
} from "../db/schema.ts";
import { createApp } from "../server.ts";
import { fakeDeps, FakeStripe, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";

const TOKEN = "storefront-token-market-price-filter";

describe("Storefront market-currency price filter", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let app: Awaited<ReturnType<typeof createApp>>;
  const collectionId = randomUUIDv7();
  const variantIds: Record<string, string> = {};

  const call = async <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => {
    const res = await app.request("/api/2026-10/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN },
      body: JSON.stringify({ query, variables }),
    });
    const json = (await res.json()) as { data?: T; errors?: unknown };
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data as T;
  };

  const addProduct = async (
    legacyBase: bigint,
    handle: string,
    title: string,
    priceMinor: bigint,
    opts: { parentId?: string; inCollection?: boolean; vendor?: string } = {},
  ) => {
    const productId = randomUUIDv7();
    const variantId = randomUUIDv7();
    await t.db.insert(products).values({
      orgId: shop.orgId,
      id: productId,
      legacyId: legacyBase,
      handle,
      title,
      vendor: opts.vendor ?? "",
      status: "active",
      publishedAt: new Date("2025-01-01T00:00:00Z"),
      combinedListingParentId: opts.parentId ?? null,
    });
    if (priceMinor >= 0n) {
      await t.db.insert(variants).values({
        orgId: shop.orgId,
        id: variantId,
        legacyId: legacyBase + 1000n,
        productId,
        title: "Default",
        position: 1,
        priceMinor,
        currency: "USD",
        inventoryTracked: false,
      });
      variantIds[handle] = variantId;
    }
    if (opts.inCollection !== false) {
      await t.db.insert(collectionProducts).values({
        orgId: shop.orgId,
        collectionId,
        productId,
        position: Number(legacyBase),
      });
    }
    return { productId, variantId };
  };

  const addMarket = async (
    name: string,
    handle: string,
    legacyId: bigint,
    country: string,
    currency: string,
    extra: Partial<typeof markets.$inferInsert> = {},
  ) => {
    const id = randomUUIDv7();
    await t.db.insert(markets).values({ orgId: shop.orgId, id, legacyId, handle, name, currency, ...extra });
    await t.db.insert(marketCountries).values({ orgId: shop.orgId, country, marketId: id });
    return id;
  };

  const addRate = (quote: string, value: string) =>
    t.db.insert(exchangeRates).values({
      orgId: shop.orgId,
      id: randomUUIDv7(),
      baseCurrency: "USD",
      quoteCurrency: quote,
      rate: value,
      source: "test",
      fetchedAt: new Date(),
    });

  type PricedProductNode = { handle: string; variants: { nodes: { price: { amount: string; currencyCode: string } }[] } };

  const filterCollection = async (country: string | null, price: { min?: number; max?: number }) => {
    const ctx = country ? `@inContext(country: ${country})` : "";
    const data = await call<{ collection: { products: { nodes: PricedProductNode[] } } }>(
      `query($filters: [ProductFilter!]) ${ctx} {
        collection(handle: "all") {
          products(first: 20, sortKey: TITLE, filters: $filters) {
            nodes { handle variants(first: 5) { nodes { price { amount currencyCode } } } }
          }
        }
      }`,
      { filters: [{ price }] },
    );
    return data.collection.products.nodes;
  };

  const filterSearch = async (country: string | null, price: { min?: number; max?: number }) => {
    const ctx = country ? `@inContext(country: ${country})` : "";
    const data = await call<{ search: { nodes: PricedProductNode[] } }>(
      `query($filters: [ProductFilter!]) ${ctx} {
        search(query: "item", first: 20, types: [PRODUCT], productFilters: $filters) {
          nodes { ... on Product { handle variants(first: 5) { nodes { price { amount currencyCode } } } } }
        }
      }`,
      { filters: [{ price }] },
    );
    return data.search.nodes;
  };

  before(async () => {
    t = await testDatabase("mktpf");
    shop = await seedShop(t.db, { stockA: 5 });
    await t.db
      .update(shops)
      .set({ currency: "USD", country: "US", storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") })
      .where(eq(shops.orgId, shop.orgId));
    app = await createApp(t.db, fakeDeps(new FakeStripe()));

    await t.db.insert(collections).values({
      orgId: shop.orgId,
      id: collectionId,
      legacyId: 500n,
      handle: "all",
      title: "All",
      publishedAt: new Date("2025-01-01T00:00:00Z"),
    });

    // Base USD catalog:
    // fx-mid: $20.00 -> EUR 18.00 (rate 0.90), CAD 27.99 (rate 1.35, +5% = 28.35 -> .99 = 27.99), JPY 3000 (rate 150)
    // fixed-low: $50.00 -> EUR fixed 12.00 (FX would be 45.00), CAD fixed 28.50 (inside .99 rounding gap!)
    // fixed-high: $15.00 -> EUR fixed 30.00 (FX would be 13.50), CAD FX 20.99 (15 * 1.35 * 1.05 = 21.26 -> .99 = 20.99)
    // fx-expensive: $100.00 -> EUR 90.00, CAD 141.99
    // combined-parent: owns no variant of its own; combined-child has $60.00 USD, EUR fixed 14.00
    await addProduct(101n, "fx-mid", "Alpha item", 2000n, { vendor: "North" });
    await addProduct(102n, "fixed-low", "Beta item", 5000n, { vendor: "North" });
    await addProduct(103n, "fixed-high", "Gamma item", 1500n, { vendor: "South" });
    await addProduct(104n, "fx-expensive", "Delta item", 10000n, { vendor: "South" });
    const parent = await addProduct(105n, "combined-parent", "Epsilon item", -1n, { vendor: "East" });
    await addProduct(106n, "combined-child", "Zeta child", 6000n, { parentId: parent.productId, inCollection: false });

    await t.db.insert(filterSettings).values([
      { orgId: shop.orgId, key: "availability", position: 0, enabled: true },
      { orgId: shop.orgId, key: "price", position: 1, enabled: true },
      { orgId: shop.orgId, key: "vendor", position: 2, enabled: true },
    ]);

    await addMarket("United States", "united-states", 1n, "US", "USD", { isPrimary: true });
    const eu = await addMarket("Germany", "germany", 2n, "DE", "EUR", { rounding: "none" });
    const ca = await addMarket("Canada", "canada", 3n, "CA", "CAD", { rounding: "ends_99", priceAdjustmentBp: 500 });
    await addMarket("Japan", "japan", 4n, "JP", "JPY", { rounding: "none" });
    await addMarket("Switzerland", "switzerland", 5n, "CH", "CHF", { rounding: "none" }); // intentionally unrated

    await addRate("EUR", "0.9000000000");
    await addRate("CAD", "1.3500000000");
    await addRate("JPY", "150.0000000000");

    await t.db.insert(marketPrices).values([
      { orgId: shop.orgId, marketId: eu, variantId: variantIds["fixed-low"], priceMinor: 1200n, compareAtMinor: null },
      { orgId: shop.orgId, marketId: eu, variantId: variantIds["fixed-high"], priceMinor: 3000n, compareAtMinor: null },
      { orgId: shop.orgId, marketId: eu, variantId: variantIds["combined-child"], priceMinor: 1400n, compareAtMinor: null },
      { orgId: shop.orgId, marketId: ca, variantId: variantIds["fixed-low"], priceMinor: 2850n, compareAtMinor: null },
    ]);
  });

  after(async () => {
    await t.drop();
  });

  test("EUR @inContext filters accurately on both fixed market prices and FX-converted prices, including combined listings", async () => {
    // EUR effective prices:
    // fixed-low = 12.00 (fixed; USD base is 50.00)
    // combined-parent = 14.00 (child fixed; USD base is 60.00)
    // fx-mid = 18.00 (FX 20 * 0.90)
    // fixed-high = 30.00 (fixed; USD base is 15.00)
    // fx-expensive = 90.00 (FX 100 * 0.90)

    // Band EUR 10..20 must include fixed-low (12), combined-parent (14), fx-mid (18), and exclude fixed-high (30) despite its $15 USD base.
    const band = await filterCollection("DE", { min: 10, max: 20 });
    assert.deepEqual(band.map((n) => n.handle), ["fx-mid", "fixed-low", "combined-parent"]);
    for (const node of band) {
      for (const v of node.variants.nodes) {
        assert.equal(v.price.currencyCode, "EUR");
        const amt = Number(v.price.amount);
        assert.ok(amt >= 10 && amt <= 20, `${node.handle} rendered ${amt} EUR outside [10, 20]`);
      }
    }

    // Same filter via QueryRoot.search(productFilters: ...).
    const searched = await filterSearch("DE", { min: 10, max: 20 });
    assert.deepEqual(searched.map((n) => n.handle).sort(), ["combined-parent", "fixed-low", "fx-mid"]);

    // Band EUR 40..55 must NOT falsely match fixed-low (whose USD base $50 -> FX 45 EUR was overridden to fixed 12 EUR).
    const ghostFx = await filterCollection("DE", { min: 40, max: 55 });
    assert.deepEqual(ghostFx.map((n) => n.handle), []);

    // Band EUR 25..35 must include fixed-high (fixed 30 EUR; USD base was only $15).
    const fixedHigh = await filterCollection("DE", { min: 25, max: 35 });
    assert.deepEqual(fixedHigh.map((n) => n.handle), ["fixed-high"]);
    assert.equal(fixedHigh[0].variants.nodes[0].price.amount, "30.0");

    // Open-ended bounds: min only and max only.
    const highOnly = await filterCollection("DE", { min: 85 });
    assert.deepEqual(highOnly.map((n) => n.handle), ["fx-expensive"]);
    const lowOnly = await filterCollection("DE", { max: 15 });
    assert.deepEqual(lowOnly.map((n) => n.handle), ["fixed-low", "combined-parent"]);

    // Contradictory range returns empty.
    const empty = await filterCollection("DE", { min: 50, max: 10 });
    assert.deepEqual(empty, []);
  });

  test("CAD @inContext accounts for FX rate, basis-point adjustment, .99 rounding, and fixed overrides in the rounding gap", async () => {
    // CAD effective prices:
    // fx-mid: $20 * 1.35 * 1.05 = 28.35 -> ends_99 => 27.99 CAD
    // fixed-low: fixed => 28.50 CAD (sits strictly inside the .99 rounding gap between 27.99 and 28.99!)
    // fixed-high: $15 * 1.35 * 1.05 = 21.2625 -> ends_99 => 20.99 CAD

    // Exact match on the rounded .99 boundary [27.99, 27.99] selects fx-mid only.
    const exactRounded = await filterCollection("CA", { min: 27.99, max: 27.99 });
    assert.deepEqual(exactRounded.map((n) => n.handle), ["fx-mid"]);
    assert.deepEqual(exactRounded[0].variants.nodes[0].price, { amount: "27.99", currencyCode: "CAD" });

    // Inside the .99 rounding gap [28.10, 28.90]: no FX-rounded variant can land here, only the fixed-price override at 28.50 CAD.
    const inGap = await filterCollection("CA", { min: 28.1, max: 28.9 });
    assert.deepEqual(inGap.map((n) => n.handle), ["fixed-low"]);
    assert.deepEqual(inGap[0].variants.nodes[0].price, { amount: "28.5", currencyCode: "CAD" });

    // Combined band [20.5, 28.9] selects fx-mid (27.99), fixed-low (28.50), fixed-high (20.99).
    const wider = await filterCollection("CA", { min: 20.5, max: 28.9 });
    assert.deepEqual(wider.map((n) => n.handle), ["fx-mid", "fixed-low", "fixed-high"]);
  });

  test("zero-decimal currency (JPY) converts filter bounds using JPY exponent 0", async () => {
    // fx-mid: $20.00 * 150 = 3000 JPY; fixed-high: $15.00 * 150 = 2250 JPY; fixed-low: $50.00 * 150 = 7500 JPY.
    const jpy = await filterCollection("JP", { min: 2500, max: 4000 });
    assert.deepEqual(jpy.map((n) => n.handle), ["fx-mid"]);
    assert.deepEqual(jpy[0].variants.nodes[0].price, { amount: "3000.0", currencyCode: "JPY" });
  });

  test("primary market, no @inContext, and unrated market fall back to shop USD base prices", async () => {
    // USD base prices in [14, 25]: fx-mid ($20) and fixed-high ($15).
    for (const country of [null, "US", "CH"]) {
      const nodes = await filterCollection(country, { min: 14, max: 25 });
      assert.deepEqual(nodes.map((n) => n.handle), ["fx-mid", "fixed-high"], `country=${country}`);
      for (const n of nodes) assert.equal(n.variants.nodes[0].price.currencyCode, "USD");
    }
  });

  test("collection and search facets return market-currency PRICE_RANGE ceilings and cross-facet counts under @inContext", async () => {
    type Facet = { id: string; type: string; values: { label: string; count: number; input: string }[] };
    const collectionFacets = async (country: string | null, filters: unknown[] = []) => {
      const ctx = country ? `@inContext(country: ${country})` : "";
      const data = await call<{ collection: { products: { nodes: { handle: string }[]; filters: Facet[] } } }>(
        `query($filters: [ProductFilter!]) ${ctx} {
          collection(handle: "all") {
            products(first: 20, filters: $filters) {
              nodes { handle }
              filters { id type values { label count input } }
            }
          }
        }`,
        { filters },
      );
      return data.collection.products;
    };
    const searchFacets = async (country: string | null, filters: unknown[] = []) => {
      const ctx = country ? `@inContext(country: ${country})` : "";
      const data = await call<{ search: { productFilters: Facet[] } }>(
        `query($filters: [ProductFilter!]) ${ctx} {
          search(query: "item", first: 20, types: [PRODUCT], productFilters: $filters) {
            productFilters { id type values { label count input } }
          }
        }`,
        { filters },
      );
      return data.search.productFilters;
    };
    const priceMax = (fs: Facet[]) => Number(JSON.parse(fs.find((f) => f.type === "PRICE_RANGE")!.values[0].input).price.max);
    const vendorCounts = (fs: Facet[]) => Object.fromEntries(fs.find((f) => f.id === "filter.p.vendor")!.values.map((v) => [v.label, v.count]));
    const inStockCount = (fs: Facet[]) => fs.find((f) => f.id === "filter.v.availability")!.values.find((v) => v.label === "In stock")!.count;

    assert.equal(priceMax((await collectionFacets("US")).filters), 100);
    assert.equal(priceMax((await collectionFacets("DE")).filters), 90);
    assert.equal(priceMax((await collectionFacets("CA")).filters), 141.99);
    assert.equal(priceMax((await collectionFacets("JP")).filters), 15000);

    assert.equal(priceMax((await collectionFacets("CA", [{ productVendor: "North" }])).filters), 28.5);
    assert.equal(priceMax((await collectionFacets("DE", [{ productVendor: "North" }])).filters), 18);
    assert.equal(priceMax((await collectionFacets("DE", [{ productVendor: "East" }])).filters), 14);

    const eurBand = await collectionFacets("DE", [{ price: { min: 10, max: 20 } }]);
    assert.equal(eurBand.nodes.length, 3);
    assert.deepEqual(vendorCounts(eurBand.filters), { East: 1, North: 2 });
    assert.equal(inStockCount(eurBand.filters), 3);

    const eurSearchFs = await searchFacets("DE", [{ price: { min: 10, max: 20 } }]);
    assert.deepEqual(vendorCounts(eurSearchFs), { East: 1, North: 2 });
    assert.equal(inStockCount(eurSearchFs), 3);
    const caGapFs = await searchFacets("CA", [{ price: { min: 28.1, max: 28.9 } }]);
    assert.deepEqual(vendorCounts(caGapFs), { North: 1 });
    assert.equal(inStockCount(caGapFs), 1);

    await t.db.update(filterSettings).set({ enabled: false }).where(eq(filterSettings.key, "availability"));
    try {
      assert.equal(priceMax((await collectionFacets("DE")).filters), 90);
      assert.equal(priceMax((await collectionFacets("DE", [{ productVendor: "North" }])).filters), 18);
      assert.equal(priceMax((await collectionFacets("CA", [{ productVendor: "North" }])).filters), 28.5);
      assert.equal(priceMax((await collectionFacets("JP")).filters), 15000);
    } finally {
      await t.db.update(filterSettings).set({ enabled: true }).where(eq(filterSettings.key, "availability"));
    }
  });

  test("sortKey: PRICE orders products by effective market price (ascending, descending, and paginated)", async () => {
    const sortCollection = async (country: string | null, reverse: boolean, extra = "") => {
      const ctx = country ? `@inContext(country: ${country})` : "";
      const data = await call<{
        collection: {
          products: {
            edges: { cursor: string; node: PricedProductNode }[];
            pageInfo: { hasNextPage: boolean; endCursor: string | null };
          };
        };
      }>(
        `query ${ctx} {
          collection(handle: "all") {
            products(first: 20, sortKey: PRICE, reverse: ${reverse}${extra}) {
              edges { cursor node { handle variants(first: 5) { nodes { price { amount currencyCode } } } } }
              pageInfo { hasNextPage endCursor }
            }
          }
        }`,
      );
      return data.collection.products;
    };

    assert.deepEqual(
      (await sortCollection("US", false)).edges.map((e) => e.node.handle),
      ["fixed-high", "fx-mid", "fixed-low", "combined-parent", "fx-expensive"],
    );

    const eurAsc = await sortCollection("DE", false);
    assert.deepEqual(
      eurAsc.edges.map((e) => e.node.handle),
      ["fixed-low", "combined-parent", "fx-mid", "fixed-high", "fx-expensive"],
    );
    const eurDesc = await sortCollection("DE", true);
    assert.deepEqual(
      eurDesc.edges.map((e) => e.node.handle),
      ["fx-expensive", "fixed-high", "fx-mid", "combined-parent", "fixed-low"],
    );

    const page1 = await call<{
      collection: { products: { nodes: { handle: string }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } };
    }>(
      `query @inContext(country: DE) {
        collection(handle: "all") {
          products(first: 2, sortKey: PRICE) { nodes { handle } pageInfo { hasNextPage endCursor } }
        }
      }`,
    );
    assert.deepEqual(page1.collection.products.nodes.map((n) => n.handle), ["fixed-low", "combined-parent"]);
    assert.equal(page1.collection.products.pageInfo.hasNextPage, true);
    const page2 = await call<{
      collection: { products: { nodes: { handle: string }[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } } };
    }>(
      `query($after: String) @inContext(country: DE) {
        collection(handle: "all") {
          products(first: 2, after: $after, sortKey: PRICE) { nodes { handle } pageInfo { hasNextPage endCursor } }
        }
      }`,
      { after: page1.collection.products.pageInfo.endCursor },
    );
    assert.deepEqual(page2.collection.products.nodes.map((n) => n.handle), ["fx-mid", "fixed-high"]);

    assert.deepEqual(
      (await sortCollection("CA", false)).edges.map((e) => e.node.handle),
      ["fixed-high", "fx-mid", "fixed-low", "combined-parent", "fx-expensive"],
    );
    assert.deepEqual(
      (await sortCollection("CA", true)).edges.map((e) => e.node.handle),
      ["fx-expensive", "combined-parent", "fixed-low", "fx-mid", "fixed-high"],
    );

    const eurSearchAsc = await call<{ search: { nodes: { handle: string }[] } }>(
      `query @inContext(country: DE) {
        search(query: "item", first: 20, types: [PRODUCT], sortKey: PRICE) {
          nodes { ... on Product { handle } }
        }
      }`,
    );
    assert.deepEqual(
      eurSearchAsc.search.nodes.map((n) => n.handle),
      ["fixed-low", "combined-parent", "fx-mid", "fixed-high", "fx-expensive"],
    );
  });
});
