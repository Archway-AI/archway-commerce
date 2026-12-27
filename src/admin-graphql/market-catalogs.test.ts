import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { marketPrices, markets } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { cartIn, marketWorld, type MarketWorld } from "../markets/test-support.ts";
import { readFixedPrices } from "../markets/store.ts";
import { ADMIN_TOKEN, type Json } from "../orders/test-support.ts";

describe("Admin market catalogs and price lists", () => {
  let w: MarketWorld;
  before(async () => { w = await marketWorld("graphql_market_catalogs"); });
  after(async () => { await w.done(); });

  async function call(query: string, variables: Json = {}, token = ADMIN_TOKEN) {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    return await res.json() as Json;
  }

  async function read(query: string, variables: Json = {}, token = ADMIN_TOKEN) {
    const { data, errors } = await call(query, variables, token);
    assert.equal(errors, undefined, JSON.stringify(errors));
    return data;
  }

  test("round trips a market through its catalog, list and node lookups without assigning the primary market a list", async () => {
    const { ca, us, lists, total, none } = await read(`query($ca: ID!, $us: ID!) {
      ca: market(id:$ca) {
        catalogsCount { count precision }
        catalogs(first:1) { nodes { id status createdAt
          markets(type:REGION,status:ACTIVE,first:1) { nodes { id name } }
          marketsCount(query:"name:Can*") { count }
          draft: marketsCount(status:DRAFT) { count }
          other: marketsCount(query:"name:United") { count }
          priceList { id currency name catalog { __typename id } }
        } }
      }
      us: market(id:$us) { catalogs(first:1) { nodes { priceList { id } } } }
      lists: priceLists(first:10,sortKey:NAME) { nodes { name fixedPricesCount } }
      total: catalogsCount(type:MARKET, limit:2) { count precision }
      none: catalogsCount(type:COMPANY_LOCATION) { count }
    }`, { ca: w.ca.id, us: w.us.id });
    assert.deepEqual(ca.catalogsCount, { count: 1, precision: "EXACT" });
    const catalog = ca.catalogs.nodes[0];
    assert.ok(catalog.createdAt);
    assert.equal(catalog.status, "ACTIVE");
    assert.deepEqual(catalog.markets.nodes, [{ id: w.ca.id, name: "Canada" }]);
    assert.equal(catalog.marketsCount.count, 1);
    assert.equal(catalog.draft.count, 0);
    assert.equal(catalog.other.count, 0);
    assert.deepEqual(catalog.priceList.catalog, { __typename: "MarketCatalog", id: catalog.id });
    assert.equal(catalog.priceList.currency, "CAD");
    assert.deepEqual(us.catalogs.nodes, [{ priceList: null }]);
    assert.deepEqual(lists.nodes, [{ name: "Canada", fixedPricesCount: 1 }, { name: "United Kingdom", fixedPricesCount: 0 }]);
    assert.deepEqual(total, { count: 2, precision: "AT_LEAST" });
    assert.equal(none.count, 0);
    const ids = [catalog.id, catalog.priceList.id];
    const query = `query($ids:[ID!]!,$catalog:ID!,$list:ID!) {
      nodes(ids:$ids) { id }
      catalog(id:$catalog) { priceList { id } }
      priceList(id:$list) { catalog { id } }
      wrong: priceList(id:$catalog) { id }
    }`;
    const args = { ids, catalog: ids[0], list: ids[1] };
    assert.deepEqual(await read(query, args), {
      nodes: ids.map(id => ({ id })), catalog: { priceList: { id: ids[1] } }, priceList: { catalog: { id: ids[0] } }, wrong: null,
    });
    const other = await seedShop(w.db);
    const key = testKey("catalog-elsewhere");
    await seedKey(w.db, other.orgId, key);
    assert.deepEqual(await read(query, args, key), { nodes: [null, null], catalog: null, priceList: null, wrong: null });
  });

  test("a price lookup spanning more than 65,535 IDs uses one bounded parameter list", async () => {
    const ids = Array.from({ length: 66_000 }, (_, n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0"));
    ids.push(w.shop.B.id);
    const fixed = await readFixedPrices(w.db, w.shop.orgId, w.ca.uuid, ids);
    assert.equal(fixed.size, 1);
    assert.equal(fixed.get(w.shop.B.id)?.priceMinor, 1500n);
  });

  test("uses filtered forward and backward cursors and the same predicate for counts", async () => {
    const doc = `query($query:String!,$after:String,$before:String,$first:Int,$last:Int) {
      catalogs(query:$query, sortKey:TITLE, first:$first, after:$after, last:$last, before:$before) {
        nodes { ... on MarketCatalog { markets(first:1) { nodes { name } } } }
        pageInfo { hasNextPage hasPreviousPage endCursor }
      }
      catalogsCount(query:$query) { count precision }
    }`;
    for (const query of ["status:>ACTIVE", "title:<Canada"]) {
      const invalid = await call(doc, { query, first: 1 });
      assert.equal(invalid.errors?.[0]?.extensions.code, "BAD_USER_INPUT");
    }
    const query = "status:active United";
    const first = await read(doc, { query, first: 1 });
    assert.deepEqual(first.catalogsCount, { count: 2, precision: "EXACT" });
    assert.equal(first.catalogs.nodes[0].markets.nodes[0].name, "United Kingdom");
    assert.equal(first.catalogs.pageInfo.hasNextPage, true);
    const second = await read(doc, { query, first: 1, after: first.catalogs.pageInfo.endCursor });
    assert.equal(second.catalogs.nodes[0].markets.nodes[0].name, "United States");
    assert.equal(second.catalogs.pageInfo.hasNextPage, false);
    const previous = await read(doc, { query, last: 1, before: second.catalogs.pageInfo.endCursor });
    assert.deepEqual(previous.catalogs.nodes, first.catalogs.nodes);
    const { catalogs } = await read(doc, { query: `market_id:${w.ca.id}`, first: 1 });
    assert.equal(catalogs.nodes[0].markets.nodes[0].name, "Canada");
  });

  test("prices use the same fixed override, conversion and rounding as a Canadian shopper's cart", async () => {
    const { catalogs } = await read(`{
      catalogs(first:1, query:"Canada") { nodes { priceList {
        id parent { adjustment { type value } settings { compareAtMode } }
        prices(first:1, query:"product_id:100") { edges { cursor node { originType variant { id } price { amount currencyCode } } } pageInfo { hasNextPage } }
        fixed: prices(first:2,originType:FIXED) { nodes { variant { id } originType price { amount currencyCode } compareAtPrice { amount } quantityPriceBreaks(first:1) { nodes { minimumQuantity } } } }
        relative: prices(first:2,originType:RELATIVE) { nodes { variant { id } } }
        rules: quantityRules(first:1,originType:RELATIVE) { nodes { minimum maximum increment isDefault productVariant { id } } }
        overrides: quantityRules(first:1,originType:FIXED) { nodes { minimum } }
      } } }
    }`);
    const list = catalogs.nodes[0].priceList;
    assert.deepEqual(list.parent, { adjustment: { type: "PERCENTAGE_INCREASE", value: 0 }, settings: { compareAtMode: "ADJUSTED" } });
    assert.equal(list.prices.pageInfo.hasNextPage, true);
    assert.deepEqual(list.prices.edges[0].node, {
      variant: { id: w.shop.A.gid }, originType: "RELATIVE", price: { amount: "26.99", currencyCode: "CAD" },
    });
    assert.deepEqual(list.fixed.nodes, [{
      variant: { id: w.shop.B.gid }, originType: "FIXED", price: { amount: "15.0", currencyCode: "CAD" },
      compareAtPrice: { amount: "19.0" }, quantityPriceBreaks: { nodes: [] },
    }]);
    assert.deepEqual(list.relative.nodes, [{ variant: { id: w.shop.A.gid } }]);
    assert.deepEqual(list.rules.nodes, [{ minimum: 1, maximum: null, increment: 1, isDefault: true, productVariant: { id: w.shop.A.gid } }]);
    assert.deepEqual(list.overrides.nodes, []);
    const after = list.prices.edges[0].cursor;
    const next = await read(`query($id:ID!,$after:String!) {
      priceList(id:$id) {
        prices(first:1,after:$after,query:"variant_id:12") { nodes { variant { id } } pageInfo { hasNextPage } }
      }
    }`, { id: list.id, after });
    assert.deepEqual(next.priceList.prices, { nodes: [{ variant: { id: w.shop.B.gid } }], pageInfo: { hasNextPage: false } });
    const cart = await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }]);
    assert.equal(cart.cart.currency, "CAD");
    assert.equal(cart.pricing.subtotalMinor, 4199n);
  });

  test("product and market grants remain separate for direct and nested counts", async () => {
    const token = (scope: string) => withTx(w.db, async tx => {
      const app = await createApp(tx, w.shop.orgId, { title: `Catalog ${scope}`, kind: "custom", scopes: [scope] }, "test");
      return (await installApp(tx, w.shop.orgId, app.id, [scope], { display: "test", keyId: null }, { merge: false })).token!.token;
    });
    const products = await token("read_products");
    const markets = await token("read_markets");
    const doc = `{ catalogsCount { count } catalogs(first:1) { nodes { ... on MarketCatalog { marketsCount { count } } } } }`;
    const partial = await call(doc, {}, products);
    assert.equal(partial.data.catalogsCount.count, 3);
    assert.equal(partial.data.catalogs.nodes[0].marketsCount, null);
    assert.equal(partial.errors[0].extensions.code, "ACCESS_DENIED");
    const denied = await call(`query($id:ID!){ catalogsCount { count } market(id:$id) { id catalogsCount { count } } }`, { id: w.ca.id }, markets);
    assert.deepEqual(denied.data, { catalogsCount: null, market: { id: w.ca.id, catalogsCount: null } });
    assert.deepEqual(denied.errors.map((e: Json) => e.extensions.code), ["ACCESS_DENIED", "ACCESS_DENIED"]);
  });

  test("an imported list without an exchange rate shows fixed prices and never relabels shop amounts", async () => {
    const marketId = crypto.randomUUID();
    const orgId = w.shop.orgId;
    await w.db.insert(markets).values({
      id: marketId, orgId, legacyId: 870321n, handle: "switzerland", name: "Switzerland", currency: "CHF", enabled: false,
    });
    await w.db.insert(marketPrices).values({ marketId, orgId, variantId: w.shop.B.id, priceMinor: 1440n });
    const query = `query($id:ID!) {
      priceList(id:$id) {
        prices(first:2) { nodes { originType price { amount currencyCode } } }
        relative: prices(first:2, originType:RELATIVE) { nodes { price { amount } } }
      }
    }`;
    const args = { id: `gid://archway/PriceList/${marketId}` };
    const { priceList } = await read(query, args);
    assert.deepEqual(priceList.prices.nodes, [{ originType: "FIXED", price: { amount: "14.4", currencyCode: "CHF" } }]);
    assert.deepEqual(priceList.relative.nodes, []);
    await w.ok("PUT", "/exchange-rates", { quoteCurrency: "CHF", rate: "0.89", source: "manual" });
    assert.deepEqual((await read(query, args)).priceList.relative.nodes, [{ price: { amount: "17.8" } }]);
  });
});
