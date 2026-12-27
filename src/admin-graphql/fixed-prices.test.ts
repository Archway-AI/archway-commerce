import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { govRequests, products, variants } from "../db/schema.ts";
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
const byProduct = `mutation ($id:ID!, $prices:[PriceListProductPriceInput!], $ids:[ID!]) {
  result:priceListFixedPricesByProductUpdate(priceListId:$id, pricesToAdd:$prices, pricesToDeleteByProductIds:$ids) {
    priceList { id fixedPricesCount prices(first:2, originType:FIXED) { nodes { ${fields} } } }
    pricesToAddProducts { id title } pricesToDeleteProducts { id title } ${errors}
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

  const tokenWith = (scope: string) => withTx(w.db, async tx => {
    const app = await createApp(tx, w.shop.orgId, { title: `Prices ${scope}`, kind: "custom", scopes: [scope] }, "test");
    return (await installApp(tx, w.shop.orgId, app.id, [scope], { display: "test", keyId: null }, { merge: false })).token!.token;
  });

  test("product writers can request changes and replay after approval while readers are denied", async () => {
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

  test("a pending deletion cannot erase a merchant's later replacement price", async () => {
    const writer = await tokenWith("write_products");
    const id = list(w.ca);
    const variantId = w.shop.B.gid;
    assert.equal(await subtotal("CA", w.shop.B), 1500n);
    const pending = await call(remove, { id, ids: [variantId] }, undefined, writer);
    assert.equal(pending.data.result.userErrors[0].code, "PENDING_APPROVAL");
    await ok(add, { id, prices: [{ variantId, price: money("21") }] });
    const before = (await w.events("markets/update")).length;
    await w.ok("POST", `/approvals/${pending.request}/approve`, {});
    const [request] = await w.db.select().from(govRequests).where(eq(govRequests.id, pending.request));
    assert.equal(request.status, "failed");
    assert.equal(await subtotal("CA", w.shop.B), 2100n);
    assert.equal((await w.events("markets/update")).length, before);
  });

  async function teeId(orgId: string) {
    const [tee] = await w.db.select({ id: products.id }).from(products).where(and(eq(products.orgId, orgId), eq(products.legacyId, 100n)));
    return tee.id;
  }

  const productId = "gid://shopify/Product/100";
  const productPrice = { productId, price: money("7.25", "GBP"), compareAtPrice: money("9.5", "GBP") };

  test("product changes price every variant and can restore a mixed set of fixed and relative prices", async () => {
    const id = list(w.gb);
    const before = (await w.events("markets/update")).length;
    const args = { id, prices: [productPrice] };
    const key = crypto.randomUUID();
    const saved = await ok(byProduct, args, key);
    assert.deepEqual(saved.pricesToAddProducts, [{ id: productId, title: "Tee" }]);
    assert.deepEqual(saved.pricesToDeleteProducts, []);
    assert.equal(saved.priceList.fixedPricesCount, 2);
    assert.deepEqual(saved.priceList.prices.nodes.map((node: Json) => node.variant.id), [w.shop.A.gid, w.shop.B.gid]);
    assert.deepEqual(saved.priceList.prices.nodes[0].compareAtPrice, productPrice.compareAtPrice);
    assert.equal(await subtotal("GB", w.shop.A), 725n);
    assert.equal(await subtotal("GB", w.shop.B), 725n);
    assert.deepEqual(await ok(byProduct, args, key), saved);
    assert.equal((await w.events("markets/update")).length, before + 1);
    await ok(remove, { id, ids: [w.shop.A.gid] });
    const restored = await ok(byProduct, { id, ids: [`gid://archway/Product/${await teeId(w.shop.orgId)}`] });
    assert.deepEqual(restored.pricesToDeleteProducts, saved.pricesToAddProducts);
    assert.equal(restored.priceList.fixedPricesCount, 0);
    assert.equal(await subtotal("GB", w.shop.A), 1600n);
    assert.equal(await subtotal("GB", w.shop.B), 800n);
  });

  test("product errors never apply part of a batch, including aliases and foreign UUIDs", async () => {
    const id = list(w.gb);
    const other = await seedShop(w.db);
    const before = (await w.events("markets/update")).length;
    for (const [input, code] of [
      [{ id }, "NO_UPDATE_OPERATIONS_SPECIFIED"],
      [{ id: list(w.us), prices: [productPrice] }, "PRICE_LIST_DOES_NOT_EXIST"],
      [{ id, prices: [{ ...productPrice, price: money("12") }] }, "PRICES_TO_ADD_CURRENCY_MISMATCH"],
      [{ id, prices: [productPrice, productPrice] }, "DUPLICATE_ID_IN_INPUT"],
      [{ id, prices: [productPrice], ids: [`gid://archway/Product/${await teeId(w.shop.orgId)}`] }, "ID_MUST_BE_MUTUALLY_EXCLUSIVE"],
      [{ id, prices: [productPrice], ids: [`gid://shopify/Product/${await teeId(other.orgId)}`] }, "PRODUCT_DOES_NOT_EXIST"],
    ] as const) {
      const failure = await result(byProduct, input);
      assert.equal(failure.userErrors[0].code, code);
      assert.equal(failure.priceList, null);
    }
    assert.equal((await w.events("markets/update")).length, before);
    assert.equal(await subtotal("GB", w.shop.B), 800n);
  });

  test("approval refuses to apply product prices to a changed set of variants", async () => {
    const id = list(w.gb);
    const writer = await tokenWith("write_products");
    const target = crypto.randomUUID();
    await w.db.insert(products).values({ orgId: w.shop.orgId, id: target, legacyId: 400n, handle: "new-item", title: "New item" });
    const prices = [productPrice, { ...productPrice, productId: "gid://shopify/Product/400" }];
    const events = (await w.events("markets/update")).length;
    const empty = await result(byProduct, { id, prices });
    assert.deepEqual(empty.userErrors[0]?.field, ["pricesToAdd", "1", "productId"]);
    assert.equal(empty.priceList, null);
    assert.equal((await w.events("markets/update")).length, events);
    assert.equal(await subtotal("GB", w.shop.A), 1600n);

    await w.db.insert(variants).values({
      orgId: w.shop.orgId, id: crypto.randomUUID(), productId: target, title: "Small",
      legacyId: 14n, position: 1, currency: "USD", priceMinor: 1400n,
    });
    const pending = await call(byProduct, { id, prices }, undefined, writer);
    assert.equal(pending.data.result.userErrors[0].code, "PENDING_APPROVAL");
    const before = (await w.events("markets/update")).length;
    await w.db.insert(variants).values({
      orgId: w.shop.orgId, id: crypto.randomUUID(), productId: target, title: "Medium",
      legacyId: 13n, position: 13, currency: "USD", priceMinor: 1500n,
    });
    await w.ok("POST", `/approvals/${pending.request}/approve`, {});
    const [request] = await w.db.select().from(govRequests).where(eq(govRequests.id, pending.request));
    assert.equal(request.status, "failed");
    assert.equal((await w.events("markets/update")).length, before);
    assert.equal(await subtotal("GB", w.shop.A), 1600n);
  });

  test("the 10,000 price limit counts expanded variants and mixed changes commit together", async () => {
    const id = list(w.gb);
    const { orgId } = w.shop;
    const large = crypto.randomUUID();
    await w.db.insert(products).values({ orgId, id: large, legacyId: 500n, handle: "huge", title: "Huge" });
    await w.db.execute(sql`insert into ${variants} (org_id,id,product_id,legacy_id,title,position,currency,price_minor)
      select ${orgId}, gen_random_uuid(), ${large}, n, 'Item ' || n, n, 'USD', 1200
      from generate_series(1000,10999) n`);
    const largePrice = { ...productPrice, productId: "gid://shopify/Product/500" };
    const current = await ok(byProduct, { id, prices: [largePrice] });
    assert.equal(current.priceList.fixedPricesCount, 10000);
    const rejected = await result(byProduct, { id, prices: [largePrice, productPrice] });
    assert.equal(rejected.userErrors[0].code, "PRICE_LIMIT_EXCEEDED");
    assert.equal(await subtotal("GB", w.shop.A), 1600n);
    const mixed = await ok(byProduct, { id, prices: [productPrice], ids: [largePrice.productId] });
    assert.equal(mixed.pricesToDeleteProducts[0].id, largePrice.productId);
    assert.deepEqual(mixed.pricesToAddProducts, [{ id: productId, title: "Tee" }]);
    assert.equal(mixed.priceList.fixedPricesCount, 2);
  });
});
