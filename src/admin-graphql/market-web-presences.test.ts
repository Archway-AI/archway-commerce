import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { marketWorld, type MarketWorld } from "../markets/test-support.ts";
import { ADMIN_TOKEN, type Json } from "../orders/test-support.ts";

describe("Market web presences and country settings", () => {
  let w: MarketWorld;
  before(async () => { w = await marketWorld("graphql_market_web"); });
  after(async () => { await w.done(); });

  async function call(query: string, variables: Json = {}, token = ADMIN_TOKEN) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Json;
  }

  async function read(query: string, variables: Json = {}, token = ADMIN_TOKEN) {
    const { data, errors } = await call(query, variables, token);
    assert.equal(errors, undefined, JSON.stringify(errors));
    return data;
  }

  test("each configured presence links its market, primary and alternate languages, and only its shop", async () => {
    const { market, shopLocales } = await read(`query($id:ID!) {
      market(id:$id) {
        createdAt
        webPresences(first:1) { nodes {
          id createdAt
          defaultLocale { locale primary published }
          alternateLocales { locale primary published }
          markets(first:1) { nodes { id } }
        } }
      }
      shopLocales { locale marketWebPresences { id } }
    }`, { id: w.ca.id });
    const [ca] = market.webPresences.nodes;
    assert.equal(ca.createdAt, market.createdAt);
    assert.deepEqual(ca.defaultLocale, { locale: "en", primary: true, published: true });
    assert.deepEqual(ca.alternateLocales, [{ locale: "fr", primary: false, published: true }]);
    assert.deepEqual(ca.markets.nodes, [{ id: w.ca.id }]);
    const ids = shopLocales[0].marketWebPresences.map((item: Json) => item.id);
    assert.equal(new Set(ids).size, 3);
    assert.deepEqual(shopLocales[1], { locale: "fr", marketWebPresences: [{ id: ca.id }] });
    const page = `query($after:String) { webPresences(first:2,after:$after) { nodes { id } pageInfo { endCursor hasNextPage } } }`;
    const { webPresences: first } = await read(page);
    const { webPresences: second } = await read(page, { after: first.pageInfo.endCursor });
    assert.equal(first.pageInfo.hasNextPage, true);
    assert.equal(second.pageInfo.hasNextPage, false);
    assert.deepEqual([...first.nodes, ...second.nodes], shopLocales[0].marketWebPresences);
    const query = `query($ids:[ID!]!) { nodes(ids:$ids) { id ... on MarketWebPresence { defaultLocale { locale } } } }`;
    assert.deepEqual((await read(query, { ids })).nodes, ids.map((id: string) => ({ id, defaultLocale: { locale: "en" } })));
    const other = await seedShop(w.db);
    const key = testKey("web-presence-elsewhere");
    await seedKey(w.db, other.orgId, key);
    assert.deepEqual((await read(query, { ids }, key)).nodes, [null, null, null]);
    assert.deepEqual((await read(page, {}, key)).webPresences.nodes, []);
  });

  test("country currency follows the assigned market even if the merchant chooses another country's currency", async () => {
    const doc = `query($id:ID!) {
      market(id:$id) {
        conditions { regionsCondition { regions(first:1) { nodes { id ... on MarketRegionCountry {
          code currency { currencyCode enabled rateUpdatedAt }
        } } } } }
        currencySettings { baseCurrency { currencyCode enabled rateUpdatedAt } }
      }
    }`;
    const readRegion = async () => {
      const { market } = await read(doc, { id: w.gb.id });
      const [country] = market.conditions.regionsCondition.regions.nodes;
      assert.deepEqual(country.currency, market.currencySettings.baseCurrency);
      return country;
    };
    const before = await readRegion();
    assert.equal(before.code, "GB");
    assert.equal(before.currency.currencyCode, "GBP");
    assert.ok(before.currency.rateUpdatedAt);
    await w.ok("PATCH", `/markets/${w.gb.uuid}`, { expectedVersion: w.gb.version, currencySettings: { baseCurrency: "USD" } });
    const after = await readRegion();
    assert.equal(after.id, before.id);
    assert.deepEqual(after.currency, { currencyCode: "USD", enabled: true, rateUpdatedAt: null });
    const { node } = await read(`query($id:ID!){ node(id:$id){ ... on MarketRegionCountry { currency { currencyCode } } } }`, { id: after.id });
    assert.equal(node.currency.currencyCode, "USD");
  });

  test("editing a draft preserves the presence ID and updates both sides of its locale assignments", async () => {
    const { market } = await w.ok("POST", "/markets", {
      name: "Mexico", status: "DRAFT", regions: [{ countryCode: "MX" }], currencySettings: { baseCurrency: "USD" },
      webPresence: { defaultLocale: "es", alternateLocales: ["fr"] },
    }, 201);
    const doc = `query($id:ID!) {
      market(id:$id) { webPresences(first:1) { nodes { id defaultLocale { locale primary published } alternateLocales { locale } } } }
      shopLocales(published:true) { locale marketWebPresences { id } }
    }`;
    const before = await read(doc, { id: market.id });
    const draft = before.market.webPresences.nodes[0];
    assert.deepEqual(draft.defaultLocale, { locale: "es", published: false, primary: false });
    assert.equal(before.shopLocales.some((l: Json) => l.locale === "es"), false);
    await w.ok("PATCH", `/markets/${market.uuid}`, {
      expectedVersion: market.version, status: "ACTIVE", webPresence: { defaultLocale: "es", alternateLocales: ["en", "es"] },
    });
    const after = await read(doc, { id: market.id });
    const live = after.market.webPresences.nodes[0];
    assert.equal(live.id, draft.id);
    assert.equal(live.defaultLocale.published, true);
    assert.deepEqual(live.alternateLocales, [{ locale: "en" }]);
    const assigned = after.shopLocales.filter((l: Json) => l.marketWebPresences.some((p: Json) => p.id === draft.id));
    assert.deepEqual(assigned.map((l: Json) => l.locale), ["en", "es"]);
  });

  test("locale access and market access are checked independently in either direction", async () => {
    const token = (scopes: string[]) => withTx(w.db, async tx => {
      const app = await createApp(tx, w.shop.orgId, { title: scopes.join(" "), kind: "custom", scopes }, "test");
      return (await installApp(tx, w.shop.orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false })).token!.token;
    });
    const local = await token(["read_locales"]);
    const regional = await token(["read_markets"]);
    const both = await token(["read_markets", "read_locales"]);
    const byLocale = "{ shopLocales { marketWebPresences { id } } }";
    const byMarket = "{ webPresences(first:1) { nodes { defaultLocale { locale } } } }";
    assert.equal((await call(byLocale, {}, local)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await call(byMarket, {}, regional)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.ok((await read(byLocale, {}, both)).shopLocales.length);
    assert.ok((await read(byMarket, {}, both)).webPresences.nodes.length);
  });
});
