import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { marketWorld, type MarketWorld } from "../markets/test-support.ts";
import { ADMIN_TOKEN, type Json } from "../orders/test-support.ts";

const edge = "id parentMarket { id } childMarket { id }";
const snapshot = `{
  marketRelationshipsStatus { version }
  marketRelationships(first:10) { nodes { ${edge} } }
}`;
const byId = `query($id:ID!) { node(id:$id) { ... on MarketRelationship { ${edge} } } }`;

describe("Regional market relationships", () => {
  let w: MarketWorld;
  before(async () => { w = await marketWorld("graphql_market_links"); });
  after(async () => { await w.done(); });

  async function call(query: string, variables: Json = {}, token = ADMIN_TOKEN) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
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

  test("relationship pages agree with parent, child and direct node lookups", async () => {
    const all = await read(snapshot);
    const links = all.marketRelationships.nodes;
    assert.equal(links.length, 3);
    assert.equal(new Set(links.map((row: Json) => row.id)).size, 3);
    assert.deepEqual(links.map(({ parentMarket, childMarket }: Json) => [parentMarket?.id ?? null, childMarket.id]),
      [[null, w.us.id], [w.us.id, w.ca.id], [w.us.id, w.gb.id]]);
    for (const link of links) assert.deepEqual((await read(byId, { id: link.id })).node, link);
    const { first, reverse, market } = await read(`query($id:ID!) {
      first:marketRelationships(first:1) { edges { cursor node { ${edge} } } pageInfo { hasNextPage } }
      reverse:marketRelationships(first:1,reverse:true) { nodes { id } }
      market(id:$id) {
        parentMarketsCount { count }
        childMarketsCount { count precision }
        childMarkets(last:1) {
          nodes { id parentMarketsCount { count } parentMarkets(first:1) { nodes { id } } childMarketsCount { count } }
          pageInfo { hasPreviousPage }
        }
      }
    }`, { id: w.us.id });
    assert.deepEqual(first.edges[0].node, links[0]);
    assert.equal(first.pageInfo.hasNextPage, true);
    assert.deepEqual(reverse.nodes, [{ id: links[2].id }]);
    const { marketRelationships: page } = await read(`query($after:String!) {
      marketRelationships(first:2,after:$after) { nodes { ${edge} } pageInfo { hasNextPage } }
    }`, { after: first.edges[0].cursor });
    assert.deepEqual(page.nodes, links.slice(1));
    assert.equal(page.pageInfo.hasNextPage, false);
    assert.deepEqual(market, {
      parentMarketsCount: { count: 0 }, childMarketsCount: { count: 2, precision: "EXACT" },
      childMarkets: {
        nodes: [{ id: w.gb.id, parentMarketsCount: { count: 1 }, parentMarkets: { nodes: [{ id: w.us.id }] }, childMarketsCount: { count: 0 } }],
        pageInfo: { hasPreviousPage: true },
      },
    });
  });

  test("a draft gets a parent when conditions are added and its edge disappears on deletion", async () => {
    const before = await read(snapshot);
    const version = (data: Json) => data.marketRelationshipsStatus.version;
    assert.match(version(before), /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
    assert.equal(version(await read(snapshot)), version(before));
    const { marketCreate } = await read(`mutation { marketCreate(input:{name:"Nordics"}) {
      market { id parentMarketsCount { count } } userErrors { code }
    } }`);
    assert.deepEqual(marketCreate.userErrors, []);
    const { id, parentMarketsCount } = marketCreate.market;
    assert.equal(parentMarketsCount.count, 0);
    const find = (data: Json) => data.marketRelationships.nodes.find((row: Json) => row.childMarket.id === id);
    const draft = await read(snapshot);
    assert.notEqual(version(draft), version(before));
    assert.equal(find(draft).parentMarket, null);
    const { marketUpdate } = await read(`mutation($id:ID!) { marketUpdate(id:$id,input:{
      conditions:{conditionsToAdd:{regionsCondition:{regions:[{countryCode:SE},{countryCode:NO}]}}}
    }) { market { parentMarkets(first:1) { nodes { id } } } userErrors { code } } }`, { id });
    assert.deepEqual(marketUpdate.userErrors, []);
    assert.deepEqual(marketUpdate.market.parentMarkets.nodes, [{ id: w.us.id }]);
    const regional = await read(snapshot);
    assert.notEqual(version(regional), version(draft));
    assert.deepEqual(find(regional), { ...find(draft), parentMarket: { id: w.us.id } });
    const { marketDelete } = await read("mutation($id:ID!) { marketDelete(id:$id) { deletedId userErrors { code } } }", { id });
    assert.deepEqual(marketDelete, { deletedId: id, userErrors: [] });
    const removed = await read(snapshot);
    assert.notEqual(version(removed), version(regional));
    assert.deepEqual(removed.marketRelationships, before.marketRelationships);
    assert.equal((await read(byId, { id: find(draft).id })).node, null);
  });

  test("market access covers the graph, its version and its nodes only in this shop", async () => {
    const token = (scope: string) => withTx(w.db, async tx => {
      const app = await createApp(tx, w.shop.orgId, { title: scope, kind: "custom", scopes: [scope] }, "test");
      return (await installApp(tx, w.shop.orgId, app.id, [scope], { display: "test", keyId: null }, { merge: false })).token!.token;
    });
    const reader = await token("read_markets");
    const productOnly = await token("read_products");
    const here = await read(snapshot, {}, reader);
    const { id } = here.marketRelationships.nodes[1];
    for (const query of ["{ marketRelationships(first:1) { pageInfo { hasNextPage } } }", "{ marketRelationshipsStatus { version } }", byId]) {
      assert.equal((await call(query, { id }, productOnly)).errors[0].extensions.code, "ACCESS_DENIED");
    }
    const other = await seedShop(w.db);
    const key = testKey("relationships-elsewhere");
    await seedKey(w.db, other.orgId, key);
    const elsewhere = await read(snapshot, {}, key);
    assert.deepEqual(elsewhere.marketRelationships.nodes, []);
    assert.notEqual(elsewhere.marketRelationshipsStatus.version, here.marketRelationshipsStatus.version);
    assert.equal((await read(byId, { id }, key)).node, null);
  });
});
