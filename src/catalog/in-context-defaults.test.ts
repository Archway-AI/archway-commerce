// Storefront @inContext directive variable default values: when a directive argument is a GraphQL variable
// with a default value and the request omits that variable, execution must use the default value (while
// explicit overrides and explicit null follow GraphQL coercion rules).
import assert from "node:assert/strict";
import { createHash, randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { parse } from "graphql";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { exchangeRates, marketCountries, markets, shops, variants } from "../db/schema.ts";
import { createApp, inContext } from "../server.ts";

const TOKEN = "storefront-token-in-context-defaults";

describe("Storefront @inContext variable defaults", () => {
  test("inContext resolves variable defaults when omitted or undefined, respects explicit overrides and explicit null", () => {
    const doc = parse(`
      query Defaulted($country: CountryCode = CA, $language: LanguageCode = FR) @inContext(country: $country, language: $language) {
        shop { name }
      }
      query Other($country: CountryCode = DE) @inContext(country: $country) {
        shop { name }
      }
      query NoDefault($country: CountryCode) @inContext(country: $country) {
        shop { name }
      }
    `);

    assert.deepEqual(inContext(doc, "Defaulted", {}), { country: "CA", language: "FR" });
    assert.deepEqual(inContext(doc, null, {}), { country: "CA", language: "FR" });
    assert.deepEqual(inContext(doc, "Defaulted", { country: undefined, language: undefined }), { country: "CA", language: "FR" });
    assert.deepEqual(inContext(doc, "Defaulted", { country: "US" }), { country: "US", language: "FR" });
    assert.deepEqual(inContext(doc, "Defaulted", { country: null }), { country: null, language: "FR" });
    assert.deepEqual(inContext(doc, "Other", {}), { country: "DE", language: null });
    assert.deepEqual(inContext(doc, "NoDefault", {}), { country: null, language: null });
  });

  describe("end-to-end Storefront GraphQL HTTP execution", () => {
    let t: Awaited<ReturnType<typeof testDatabase>>;
    let shop: Shop;
    let app: Awaited<ReturnType<typeof createApp>>;

    const call = async <T>(query: string, variables: Record<string, unknown> = {}): Promise<T> => {
      const res = await app.request("/api/2026-10/graphql.json", {
        method: "POST",
        headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN },
        body: JSON.stringify({ query, variables }),
      });
      assert.equal(res.status, 200);
      const json = (await res.json()) as { data?: T; errors?: unknown };
      assert.equal(json.errors, undefined, JSON.stringify(json.errors));
      return json.data as T;
    };

    before(async () => {
      t = await testDatabase("in_ctx_def");
      shop = await seedShop(t.db);
      await t.db.update(shops)
        .set({ currency: "USD", country: "US", storefrontTokenSha256: createHash("sha256").update(TOKEN).digest("hex") })
        .where(eq(shops.orgId, shop.orgId));
      await t.db.update(variants).set({ currency: "USD" }).where(eq(variants.orgId, shop.orgId));

      const addMarket = async (legacyId: bigint, handle: string, name: string, country: string, currency: string, isPrimary = false) => {
        const id = randomUUIDv7();
        await t.db.insert(markets).values({ orgId: shop.orgId, id, legacyId, handle, name, currency, isPrimary });
        await t.db.insert(marketCountries).values({ orgId: shop.orgId, country, marketId: id });
      };
      await addMarket(1n, "us", "United States", "US", "USD", true);
      await addMarket(2n, "ca", "Canada", "CA", "CAD");
      await addMarket(3n, "de", "Germany", "DE", "EUR");
      await t.db.insert(exchangeRates).values([
        { orgId: shop.orgId, id: randomUUIDv7(), baseCurrency: "USD", quoteCurrency: "CAD", rate: "1.40", source: "test", fetchedAt: new Date() },
        { orgId: shop.orgId, id: randomUUIDv7(), baseCurrency: "USD", quoteCurrency: "EUR", rate: "0.90", source: "test", fetchedAt: new Date() },
      ]);
      app = await createApp(t.db, fakeDeps(new FakeStripe()));
    });

    after(async () => { await t.drop(); });

    test("executes query ($country: CountryCode = CA) @inContext(country: $country) in CA when variables is empty", async () => {
      type Result = {
        localization: { country: { isoCode: string; currency: { isoCode: string } } };
        products: { nodes: { priceRange: { minVariantPrice: { currencyCode: string } } }[] };
      };
      const QUERY = `query ($country: CountryCode = CA) @inContext(country: $country) {
        localization { country { isoCode currency { isoCode } } }
        products(first: 1) { nodes { priceRange { minVariantPrice { currencyCode } } } }
      }`;

      const defaulted = await call<Result>(QUERY, {});
      assert.equal(defaulted.localization.country.isoCode, "CA");
      assert.equal(defaulted.localization.country.currency.isoCode, "CAD");
      assert.equal(defaulted.products.nodes[0].priceRange.minVariantPrice.currencyCode, "CAD");

      const overridden = await call<Result>(QUERY, { country: "DE" });
      assert.equal(overridden.localization.country.isoCode, "DE");
      assert.equal(overridden.localization.country.currency.isoCode, "EUR");
      assert.equal(overridden.products.nodes[0].priceRange.minVariantPrice.currencyCode, "EUR");

      const explicitNull = await call<Result>(QUERY, { country: null });
      assert.equal(explicitNull.localization.country.isoCode, "US");
      assert.equal(explicitNull.localization.country.currency.isoCode, "USD");
    });
  });
});
