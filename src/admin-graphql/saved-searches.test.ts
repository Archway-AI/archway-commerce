import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { bulkDeleteRedirects } from "../content/redirects.ts";
import { manageSavedSearch } from "../content/saved-searches.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { savedSearches, urlRedirects } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";

const fields = "id legacyResourceId name query resourceType searchTerms filters { key value } createdAt";
const create = `mutation($input:SavedSearchCreateInput!) { result:savedSearchCreate(input:$input) {
  savedSearch { ${fields} } userErrors { field message }
} }`;
const update = `mutation($input:SavedSearchUpdateInput!) { result:savedSearchUpdate(input:$input) {
  savedSearch { ${fields} } userErrors { field message }
} }`;
const remove = `mutation($id:ID!) { result:savedSearchDelete(input:{id:$id}) {
  deletedSavedSearchId shop { id } userErrors { field message }
} }`;

describe("Shop-scoped Admin saved searches", () => {
  let shop: MockShop;
  before(async () => { shop = await mockShop("savedq"); });
  after(async () => { await shop.dropAll(); });

  async function request(query: string, variables: Record<string, unknown>, token = ADMIN_TOKEN, key: string = randomUUID()) {
    const res = await shop.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    return await res.json() as { data: Record<string, any>; errors?: { extensions: { code: string } }[] };
  }

  async function gql(...args: Parameters<typeof request>) {
    const result = await request(...args);
    assert.equal(result.errors, undefined, JSON.stringify(result));
    return result.data;
  }

  async function save(resourceType: string, query: string, name: string) {
    const data = await gql(create, { input: { resourceType, query, name } });
    assert.deepEqual(data.result.userErrors, []);
    return data.result.savedSearch;
  }

  test("selector and count use the same predicate, with nested fields, stable pages, replay and deletion", async () => {
    for (const [title, handle] of [["Fir Canoe", "fir-canoe"], ["Maple Canoe", "maple-canoe"]]) {
      const item = await shop.ok("POST", "/products", { title, handle, status: "active" }, 201);
      await shop.ok("POST", `/products/${item.id}/variants`, { priceMinor: 1300, sku: handle }, 201);
    }
    const input = { resourceType: "PRODUCT", name: "Fir", query: 'Canoe title:"Fir Canoe" -tag:retired' };
    const key = randomUUID();
    const data = await gql(create, { input }, ADMIN_TOKEN, key);
    assert.deepEqual(data.result.userErrors, []);
    assert.deepEqual(await gql(create, { input }, ADMIN_TOKEN, key), data);
    const saved = data.result.savedSearch;
    const id = saved.id;
    assert.equal(id, "gid://shopify/SavedSearch/" + saved.legacyResourceId);
    assert.equal(saved.searchTerms, "Canoe");
    assert.deepEqual(saved.filters, [{ key: "title", value: "Fir Canoe" }, { key: "-tag", value: "retired" }]);
    const other = await save("PRODUCT", "title:Maple", "Maple");
    const read = `query($id:ID!, $after:String) {
      products(first:5,savedSearchId:$id) { nodes { title } }
      productsCount(savedSearchId:$id) { count }
      productVariants(first:5,savedSearchId:$id) { nodes { sku } }
      node(id:$id) { ... on SavedSearch { ${fields} } }
      productSavedSearches(first:1,after:$after) { nodes { id } pageInfo { hasNextPage endCursor } }
      collectionSavedSearches(first:5) { nodes { id } }
    }`;
    const first = await gql(read, { id });
    assert.deepEqual(first.node, saved);
    assert.deepEqual(first.products.nodes, [{ title: "Fir Canoe" }]);
    assert.equal(first.productsCount.count, 1);
    assert.deepEqual(first.productVariants.nodes, [{ sku: "fir-canoe" }]);
    assert.deepEqual(first.collectionSavedSearches.nodes, []);
    assert.equal(first.productSavedSearches.pageInfo.hasNextPage, true);
    assert.deepEqual(first.productSavedSearches.nodes, [{ id }]);
    const [target] = await shop.db.select().from(savedSearches).where(eq(savedSearches.legacyId, BigInt(saved.legacyResourceId)));
    const updated = await gql(update, { input: { id, query: "handle:maple-canoe" } });
    assert.equal(updated.result.savedSearch.name, "Fir");
    const next = await gql(read, { id, after: first.productSavedSearches.pageInfo.endCursor });
    assert.deepEqual(next.products.nodes, [{ title: "Maple Canoe" }]);
    assert.deepEqual(next.productVariants.nodes, [{ sku: "maple-canoe" }]);
    assert.deepEqual(next.productSavedSearches.nodes, [{ id: other.id }]);
    const stale = { operation: "delete", id: target!.id, resourceType: "PRODUCT", expectedVersion: target!.version };
    await assert.rejects(withTx(shop.db, tx => manageSavedSearch(tx, shop.orgId, stale)), /changed/);
    await assert.rejects(withTx(shop.db, tx => manageSavedSearch(tx, shop.orgId, { ...stale, expectedVersion: 2, resourceType: "ORDER" })), /changed/);
    const token = randomUUID();
    const deleted = await gql(remove, { id }, ADMIN_TOKEN, token);
    assert.equal(deleted.result.deletedSavedSearchId, id);
    assert.ok(deleted.result.shop.id);
    assert.deepEqual(await gql(remove, { id }, ADMIN_TOKEN, token), deleted);
    assert.equal((await gql("query($id:ID!){node(id:$id){id}}", { id })).node, null);
    assert.equal((await request(read, { id })).errors?.[0]?.extensions.code, "BAD_USER_INPUT");
  });

  test("validated bulk selectors capture immutable targets and refuse incomplete expressions", async () => {
    const make = async (tag: string) => {
      const input = { tags: [tag], lineItems: [{ title: "Stitch", quantity: 1, requiresShipping: false,
        originalUnitPriceWithCurrency: { amount: "2.50", currencyCode: "CAD" } }] };
      const data = await gql("mutation($input:DraftOrderInput!){draftOrderCreate(input:$input){draftOrder{id} userErrors{message}}}", { input });
      assert.deepEqual(data.draftOrderCreate.userErrors, []);
      return data.draftOrderCreate.draftOrder.id;
    };
    const a = await make("Alpha");
    const b = await make("Beta");
    const { id } = await save("DRAFT_ORDER", "tag:Alpha", "Select Alpha");
    const add = 'mutation($id:ID!){result:draftOrderBulkAddTags(savedSearchId:$id,tags:["Packed"]){job{id done} userErrors{field message}}}';
    const key = randomUUID();
    const applied = await gql(add, { id }, ADMIN_TOKEN, key);
    assert.deepEqual(applied.result.userErrors, []);
    assert.equal(applied.result.job.done, true);
    assert.deepEqual((await gql(update, { input: { id, query: "tag:Beta" } })).result.userErrors, []);
    assert.deepEqual(await gql(add, { id }, ADMIN_TOKEN, key), applied);
    const invalid = await save("DRAFT_ORDER", "tag:Beta OR tag:Alpha", "No implicit widening");
    const failed = await gql(add, { id: invalid.id });
    assert.equal(failed.result.job, null);
    assert.deepEqual(failed.result.userErrors[0].field, ["savedSearchId"]);
    const result = await gql(`query($id:ID!,$ids:[ID!]!){
      draftOrders(first:3,savedSearchId:$id) { nodes { id } }
      draftOrdersCount(savedSearchId:$id) { count }
      nodes(ids:$ids) { ...on DraftOrder { tags } }
    }`, { id, ids: [a, b] });
    assert.deepEqual(result.draftOrders.nodes, [{ id: b }]);
    assert.equal(result.draftOrdersCount.count, 1);
    assert.deepEqual(result.nodes, [{ tags: ["Alpha", "Packed"] }, { tags: ["Beta"] }]);
  });

  test("discount lists distinguish explicit method filters and share general searches", async () => {
    const code = await save("PRICE_RULE", "method:code", "Codes");
    const auto = await save("PRICE_RULE", 'method:"automatic"', "Automatic");
    const shared = await save("PRICE_RULE", "tag:clearance", "Clearance");
    const data = await gql(`{
      codeDiscountSavedSearches(first: 5) { nodes { id } }
      automaticDiscountSavedSearches(first: 5) { nodes { id } }
    }`, {});
    assert.deepEqual(data.codeDiscountSavedSearches.nodes, [{ id: code.id }, { id: shared.id }]);
    assert.deepEqual(data.automaticDiscountSavedSearches.nodes, [{ id: auto.id }, { id: shared.id }]);
  });

  test("redirect removal snapshots exact targets, rejects stale mixed batches and replays completed jobs", async () => {
    const add = async (path: string, target: string) => {
      const data = await gql("mutation($input:UrlRedirectInput!){urlRedirectCreate(urlRedirect:$input){urlRedirect{id} userErrors{message}}}", {
        input: { path, target },
      });
      assert.deepEqual(data.urlRedirectCreate.userErrors, []);
      return data.urlRedirectCreate.urlRedirect.id;
    };
    const first = await add("/one", "/catalog");
    await add("/two", "/catalog");
    const third = await add("/three", "/collections");
    const { id } = await save("URL_REDIRECT", "target:/catalog", "Retired links");
    const read = `query($id:ID!){
      urlRedirectsCount(savedSearchId:$id){count}
      urlRedirects(first:10,savedSearchId:$id){nodes{path}}
    }`;
    assert.equal((await gql(read, { id })).urlRedirectsCount.count, 2);
    const owner = await createKey(shop.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Operator" });
    const actor = { kind: "person" as const, id: owner.id, display: "Operator", role: "owner" as const, orgId: shop.orgId };
    const rows = await shop.db.select().from(urlRedirects).where(eq(urlRedirects.orgId, shop.orgId));
    const targets = rows.map(({ id, version }, index) => ({ id, expectedVersion: version + (index === 1 ? 1 : 0) }));
    await assert.rejects(withTx(shop.db, tx => bulkDeleteRedirects(tx, shop.orgId, targets, actor)), /Version conflict/);
    const ids = "mutation($ids:[ID!]!){result:urlRedirectBulkDeleteByIds(ids:$ids){job{id} userErrors{code field}}}";
    assert.equal((await gql(ids, { ids: [] })).result.userErrors[0].code, "IDS_EMPTY");
    assert.equal((await gql(ids, { ids: [first, "gid://shopify/UrlRedirect/999999"] })).result.job, null);
    const search = "mutation($search:String!){result:urlRedirectBulkDeleteBySearch(search:$search){job{id} userErrors{code}}}";
    const bad = await gql(search, { search: "target:/catalog OR x" });
    assert.equal(bad.result.userErrors[0].code, "INVALID_SEARCH_ARGUMENT");
    const del = "mutation($id:ID!){result:urlRedirectBulkDeleteBySavedSearch(savedSearchId:$id){job{id done} userErrors{message code}}}";
    const wrong = await save("PAGE", "title:One", "Pages");
    assert.equal((await gql(del, { id: wrong.id })).result.userErrors[0].code, "SAVED_SEARCH_NOT_FOUND");
    assert.equal((await gql(read, { id })).urlRedirectsCount.count, 2);
    const key = randomUUID();
    const deleted = await gql(del, { id }, ADMIN_TOKEN, key);
    assert.deepEqual(deleted.result.userErrors, []);
    assert.equal(deleted.result.job.done, true);
    assert.deepEqual((await gql(read, { id })).urlRedirects.nodes, []);
    await add("/four", "/catalog");
    assert.deepEqual(await gql(del, { id }, ADMIN_TOKEN, key), deleted);
    assert.deepEqual((await gql(read, { id })).urlRedirects.nodes, [{ path: "/four" }]);
    assert.equal((await gql("query($id:ID!){job(id:$id){done}}", { id: deleted.result.job.id })).job.done, true);
    assert.deepEqual((await gql(ids, { ids: [third] })).result.userErrors, []);
    assert.deepEqual((await gql(search, { search: 'path:"/four"' })).result.userErrors, []);
    assert.equal((await gql("{urlRedirectsCount{count}}", {})).urlRedirectsCount.count, 0);
    await add("/last", "/end");
    const all = await gql("mutation {urlRedirectBulkDeleteAll{job{done} userErrors{message}}}", {});
    assert.deepEqual(all.urlRedirectBulkDeleteAll, { job: { done: true }, userErrors: [] });
    assert.equal((await gql("{urlRedirectsCount{count}}", {})).urlRedirectsCount.count, 0);
  });

  test("typed lookups, app reads and governed writes stay within the current shop and resource", async () => {
    const { db, orgId } = shop;
    const { id } = await save("PRODUCT", "tag:Canvas", "Accessories");
    const read = "query($id:ID!) { node(id:$id) { ...on SavedSearch { query } } }";
    const other = await seedShop(db);
    const outsider = await createKey(db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" });
    assert.equal((await gql(read, { id }, outsider.key)).node, null);
    assert.ok((await gql(remove, { id }, outsider.key)).result.userErrors.length);
    for (const field of ['collections(first:1,savedSearchId:$id)', 'products(first:1,query:"x",savedSearchId:$id)']) {
      assert.equal((await request(`query($id:ID!) { ${field} { nodes { id } } }`, { id })).errors?.[0]?.extensions.code, "BAD_USER_INPUT");
    }
    const owner = await createKey(db, { orgId, kind: "person", role: "owner", display: "Install" });
    const install = (title: string, scopes: string[]) => withTx(db, async tx => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      const result = await installApp(tx, orgId, app.id, scopes, { display: "Install", keyId: owner.id }, { merge: false });
      return result.token!.token;
    });
    const reader = await install("Catalog search", ["read_products"]);
    const order = await save("ORDER", "email:buyer@example.test", "Private");
    const agent = await createKey(db, { orgId, kind: "agent", display: "Assistant", onBehalfOf: owner.id });
    assert.equal((await request(read, { id: order.id }, agent.key)).errors?.[0]?.extensions.code, "ACCESS_DENIED");
    const offline = await install("Offline navigation", ["write_online_store_navigation"]);
    const all = await request("mutation { urlRedirectBulkDeleteAll { job { done } } }", {}, offline);
    assert.equal(all.errors?.[0]?.extensions.code, "ACCESS_DENIED");
    const unrelated = await install("Discounts", ["write_discounts"]);
    assert.deepEqual((await gql(read, { id }, reader)).node, { query: "tag:Canvas" });
    for (const call of [request(read, { id }, unrelated), request(remove, { id }, reader),
      request("{ productSavedSearches(first:1) { nodes { id } } }", {}, unrelated)]) {
      assert.equal((await call).errors?.[0]?.extensions.code, "ACCESS_DENIED");
    }
    assert.ok((await gql(update, { input: { id, name: "  " } })).result.userErrors.length);
    assert.ok((await gql(create, { input: { name: "Blank", query: "", resourceType: "PRODUCT" } })).result.userErrors.length);
    assert.equal((await gql(read, { id })).node.query, "tag:Canvas");
  });
});
