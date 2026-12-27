import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import { cartIn, marketWorld, type MarketWorld } from "../markets/test-support.ts";
import { ADMIN_TOKEN, type Json } from "../orders/test-support.ts";

const fields = `variant { id title } originType price { amount currencyCode } compareAtPrice { amount currencyCode }
  quantityPriceBreaks(first: 1) { pageInfo { hasNextPage } }`;
const errors = "userErrors { code field message }";
const add = `mutation ($id:ID!, $prices:[PriceListPriceInput!]!) {
  result:priceListFixedPricesAdd(priceListId:$id, prices:$prices) { prices { ${fields} } ${errors} }
}`;
const remove = `mutation ($id:ID!, $ids:[ID!]!) {
  result:priceListFixedPricesDelete(priceListId:$id, variantIds:$ids) { deletedFixedPriceVariantIds ${errors} }
}`;
const update = `mutation ($id:ID!, $prices:[PriceListPriceInput!]!, $ids:[ID!]!) {
  result:priceListFixedPricesUpdate(priceListId:$id, pricesToAdd:$prices, variantIdsToDelete:$ids) {
    priceList { id fixedPricesCount prices(first:10, originType:FIXED) { nodes { ${fields} } } }
    pricesAdded { ${fields} } deletedFixedPriceVariantIds ${errors}
  }
}`;
const money = (amount: string, currencyCode = "CAD") => ({ amount, currencyCode });
const list = (market: Json) => market.id.replace("/Market/", "/PriceList/");

describe("Admin fixed prices", () => {
  let w: MarketWorld;
  before(async () => { w = await marketWorld("graphql_fixed_prices"); });
  after(async () => { await w.done(); });

  async function call(query: string, variables: Json, key: string = crypto.randomUUID(), token = ADMIN_TOKEN) {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    return { ...await res.json() as Json, request: res.headers.get("x-governance-request") } as Json;
  }

  async function result(query: string, variables: Json, key?: string, token?: string) {
    const body = await call(query, variables, key, token);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data.result;
  }

  async function ok(query: string, variables: Json, key?: string, token?: string) {
    const answer = await result(query, variables, key, token);
    assert.deepEqual(answer.userErrors, []);
    return answer;
  }

  async function subtotal(country: string, variant: { gid: string }) {
    return (await cartIn(w, country, [{ variant, quantity: 1 }])).pricing.subtotalMinor;
  }

  test("add replaces a fixed price, deletion restores market rounding, retries never repeat a change", async () => {
    const { A } = w.shop;
    const id = list(w.ca);
    const input = { id, prices: [{ variantId: A.gid, price: money("22.42"), compareAtPrice: money("27.50") }] };
    const addKey = crypto.randomUUID();
    const before = (await w.events("markets/update")).length;
    const saved = await ok(add, input, addKey);
    assert.deepEqual(saved.prices, [{
      variant: { id: A.gid, title: A.title }, originType: "FIXED", price: money("22.42"), compareAtPrice: money("27.5"),
      quantityPriceBreaks: { pageInfo: { hasNextPage: false } },
    }]);
    assert.equal(await subtotal("CA", A), 2242n);
    assert.equal(await subtotal("US", A), 2000n);
    const revision = { id, prices: [{ variantId: A.gid, price: money("18.75") }] };
    assert.ok((await result(add, revision, addKey)).userErrors.length);
    assert.equal((await ok(add, revision)).prices[0].compareAtPrice, null);
    assert.deepEqual(await ok(add, input, addKey), saved);
    assert.equal(await subtotal("CA", A), 1875n);

    const deleteKey = crypto.randomUUID();
    const deleted = await ok(remove, { id, ids: [A.gid] }, deleteKey);
    assert.deepEqual(deleted.deletedFixedPriceVariantIds, [A.gid]);
    assert.deepEqual(await ok(remove, { id, ids: [A.gid] }, deleteKey), deleted);
    assert.equal(await subtotal("CA", A), 2699n);
    assert.equal((await w.events("markets/update")).length, before + 3);
  });

  test("combined changes have one receipt, one market event and a fresh nested price list", async () => {
    const { A, B } = w.shop;
    const id = list(w.gb);
    const initial = { id, prices: [{ variantId: B.gid, price: money("7.5", "GBP") }], ids: [] };
    const first = await ok(update, initial);
    assert.deepEqual(first.deletedFixedPriceVariantIds, []);
    const before = (await w.events("markets/update")).length;
    const args = { id, prices: [{ variantId: `gid://archway/ProductVariant/${A.id}`, price: money("12.5", "GBP") }], ids: [B.gid] };
    const key = crypto.randomUUID();
    const changed = await ok(update, args, key);
    assert.deepEqual(changed.deletedFixedPriceVariantIds, [B.gid]);
    assert.equal(changed.pricesAdded[0].variant.id, A.gid);
    assert.deepEqual(changed.priceList, { id, fixedPricesCount: 1, prices: { nodes: changed.pricesAdded } });
    assert.deepEqual(await ok(update, args, key), changed);
    assert.equal((await w.events("markets/update")).length, before + 1);
    assert.equal(await subtotal("GB", A), 1250n);
    assert.equal(await subtotal("GB", B), 800n);
    const end = await ok(update, { id, prices: [], ids: [A.gid] });
    assert.deepEqual(end.pricesAdded, []);
    assert.equal(end.priceList.fixedPricesCount, 0);
  });

  test("bad batches leave prices and events untouched, including partial deletion and mixed updates", async () => {
    const { A, B } = w.shop;
    const id = list(w.ca);
    const price = { variantId: A.gid, price: money("20") };
    const before = (await w.events("markets/update")).length;
    const missing = "gid://shopify/ProductVariant/333";
    for (const [op, input, code, path] of [
      [add, { prices: [] }, "BLANK", ["prices"]],
      [add, { prices: [price, { variantId: B.gid, price: money("7", "USD") }] }, "PRICE_LIST_CURRENCY_MISMATCH", ["prices", "1", "price", "currencyCode"]],
      [add, { prices: [price, { ...price, variantId: missing }] }, "VARIANT_NOT_FOUND", ["prices", "1", "variantId"]],
      [remove, { ids: [B.gid, A.gid] }, "PRICE_NOT_FIXED", ["variantIds", "1"]],
      [update, { prices: [price], ids: [B.gid, missing] }, "VARIANT_NOT_FOUND", ["variantIdsToDelete", "1"]],
      [update, { prices: [{ ...price, compareAtPrice: money("8", "USD") }], ids: [B.gid] }, "PRICE_LIST_CURRENCY_MISMATCH", ["pricesToAdd", "0", "compareAtPrice", "currencyCode"]],
    ] as const) {
      const response = await result(op, { ...input, id });
      assert.equal(response.userErrors[0].code, code);
      assert.deepEqual(response.userErrors[0].field, path);
    }
    assert.ok((await result(update, { id, prices: [price], ids: [A.gid] })).userErrors.length);
    assert.equal(await subtotal("CA", A), 2699n);
    assert.equal(await subtotal("CA", B), 1500n);
    assert.equal((await w.events("markets/update")).length, before);
  });

  test("price lists and UUID variants cannot cross shops or target the primary market", async () => {
    const other = await seedShop(w.db);
    const otherKey = testKey("fixed-elsewhere");
    await seedKey(w.db, other.orgId, otherKey);
    const prices = [{ variantId: w.shop.A.gid, price: money("12") }];
    for (const id of [list(w.us), w.ca.id]) {
      assert.equal((await result(add, { id, prices })).userErrors[0].code, "PRICE_LIST_NOT_FOUND");
    }
    const id = list(w.ca);
    assert.equal((await result(add, { id, prices }, undefined, otherKey)).userErrors[0].code, "PRICE_LIST_NOT_FOUND");
    const ids = [`gid://shopify/ProductVariant/${other.A.id}`];
    assert.equal((await result(remove, { id, ids })).userErrors[0].code, "VARIANT_NOT_FOUND");
  });

  test("product writers can request changes and replay after approval while readers are denied", async () => {
    const tokenWith = (scope: string) => withTx(w.db, async tx => {
      const app = await createApp(tx, w.shop.orgId, { title: `Prices ${scope}`, kind: "custom", scopes: [scope] }, "test");
      return (await installApp(tx, w.shop.orgId, app.id, [scope], { display: "test", keyId: null }, { merge: false })).token!.token;
    });
    const id = list(w.gb);
    const variantId = w.shop.B.gid;
    const input = { id, prices: [{ variantId, price: money("7.75", "GBP") }] };
    const reader = await tokenWith("read_products");
    assert.equal((await call(add, input, undefined, reader)).errors?.[0].extensions.code, "ACCESS_DENIED");
    const writer = await tokenWith("write_products");
    for (const [op, args, before, after] of [
      [add, input, 800n, 775n],
      [remove, { id, ids: [variantId] }, 775n, 800n],
    ] as const) {
      const key = crypto.randomUUID();
      const pending = await call(op, args, key, writer);
      assert.equal(pending.data.result.userErrors[0].code, "PENDING_APPROVAL");
      assert.ok(pending.request);
      assert.equal(await subtotal("GB", w.shop.B), before);
      await w.ok("POST", `/approvals/${pending.request}/approve`, {});
      await ok(op, args, key, writer);
      assert.equal(await subtotal("GB", w.shop.B), after);
    }
  });
});
