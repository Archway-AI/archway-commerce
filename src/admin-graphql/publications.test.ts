import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import type { Json } from "../orders/test-support.ts";
import { adminGid } from "./gids.ts";

const list = `query($after:String, $catalogType:CatalogType) {
  publications(first:1, after:$after, catalogType:$catalogType) {
    nodes { id autoPublish supportsFuturePublishing channels(first:1) { nodes { id handle } } }
    pageInfo { hasNextPage endCursor }
  }
  publicationsCount(catalogType:$catalogType,limit:2) { count precision }
}`;
const publish = `mutation($id:ID!, $input:[PublicationInput!]!) {
  result:publishablePublish(id:$id,input:$input) {
    publishable { ... on Product { id } ... on Collection { id } availablePublicationsCount { count } }
    shop { id } userErrors { field message }
  }
}`;
const unpublish = publish.replace("publishablePublish", "publishableUnpublish");

describe("channel publication through Admin GraphQL", () => {
  let s: MockShop;
  let product: string;
  let web: string;

  async function call(query: string, variables: Json = {}, token = ADMIN_TOKEN, key: string = randomUUID()) {
    const res = await s.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const receipt = await res.json() as Json;
    return { data: receipt.data, errors: receipt.errors, request: res.headers.get("x-governance-request") };
  }

  async function ok(query: string, vars: Json = {}, token?: string, key?: string) {
    const body = await call(query, vars, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    assert.deepEqual(body.data.result?.userErrors ?? [], []);
    return body.data;
  }

  const appToken = (scope: string) => withTx(s.db, async tx => {
    const app = await createApp(tx, s.orgId, { title: `Shop ${scope}`, kind: "custom", scopes: [scope] }, "test");
    return (await installApp(tx, s.orgId, app.id, [scope], { display: "test", keyId: null }, { merge: false })).token!.token;
  });

  before(async () => {
    s = await mockShop("agql_publications");
    const item = await s.ok("POST", "/products", { title: "Canvas Bag", handle: "canvas-bag", status: "active" }, 201);
    await s.ok("POST", `/products/${item.id}/variants`, { priceMinor: 1234, sku: "BAG" }, 201);
    product = adminGid("Product", item.legacyId);
    web = (await ok(list)).publications.nodes[0].id;
  });
  after(async () => { await s.dropAll(); });

  test("paginates implicit publications without creating channels and scopes IDs to their shop", async () => {
    const first = await ok(list);
    assert.deepEqual(first.publicationsCount, { count: 2, precision: "AT_LEAST" });
    const online = first.publications.nodes[0];
    assert.equal(online.channels.nodes[0].handle, "online_store");
    assert.equal(online.supportsFuturePublishing, false);
    const next = await ok(list, { after: first.publications.pageInfo.endCursor, catalogType: "NONE" });
    assert.equal(next.publications.nodes[0].channels.nodes[0].handle, "google");
    assert.equal((await ok(list, { catalogType: "MARKET" })).publicationsCount.count, 0);
    const ids = [web, online.channels.nodes[0].id];
    const query = `query($ids:[ID!]!, $channel:ID!) {
      nodes(ids:$ids) { id } channel(id:$channel) { handle } channels(first:1,reverse:true) {nodes {handle}}
      channelByHandle(handle:"online_store") { id }
    }`;
    const vars = { ids, channel: ids[1] };
    const current = await ok(query, vars);
    assert.equal(current.channelByHandle.id, ids[1]);
    assert.equal(current.channel.handle, "online_store");
    assert.deepEqual(current.nodes, ids.map(id => ({ id })));
    assert.equal(current.channels.nodes[0].handle, "acp");
    assert.equal((await s.one("select count(*)::int n from base.cm__channels")).n, 0);
    const other = await seedShop(s.db);
    const token = testKey("other-publication");
    await seedKey(s.db, other.orgId, token);
    assert.deepEqual((await ok(query, vars, token)).nodes, [null, null]);
  });

  test("unpublishing and republishing changes real storefront visibility once per key", async () => {
    const storefront = async () => {
      const result = await s.gql('{products(first:100){nodes{handle}}}');
      assert.equal(result.errors, undefined);
      return result.data.products.nodes.some((node: Json) => node.handle === "canvas-bag");
    };
    const read = `query($id:ID!, $web:ID!) {
      product(id:$id){ publishedOnPublication(publicationId:$web) resourcePublicationsCount { count } unpublishedPublications(first:10){nodes{id}} }
      publishedProductsCount(publicationId:$web){count}
      publication(id:$web) { id products(first:3,query:"sku:BAG"){nodes{id}} includedProductsCount(query:"sku:BAG"){count} }
      channelByHandle(handle:"online_store") { productsCount(query:"sku:BAG"){count} }
    }`;
    const vars = { id: product, web };
    const args = { id: product, input: [{ publicationId: web, publishDate: null }] };
    const initial = await ok(read, vars);
    assert.deepEqual(initial.publication.products.nodes, [{ id: product }]);
    assert.equal(await storefront(), true);
    const key = randomUUID();
    const result = (await ok(unpublish, args, ADMIN_TOKEN, key)).result;
    assert.equal(result.publishable.id, product);
    assert.equal(result.publishable.availablePublicationsCount.count, 5);
    assert.ok(result.shop.id);
    const off = await ok(read, vars);
    assert.equal(off.product.publishedOnPublication, false);
    assert.deepEqual(off.product.unpublishedPublications.nodes, [{ id: web }]);
    assert.equal(off.publishedProductsCount.count, initial.publishedProductsCount.count - 1);
    assert.equal(off.channelByHandle.productsCount.count, 0);
    assert.equal(off.publication.includedProductsCount.count, 0);
    assert.equal(off.publication.id, web);
    assert.equal(await storefront(), false);
    await ok(publish, args);
    await ok(unpublish, args, ADMIN_TOKEN, key);
    assert.equal(await storefront(), true);
    assert.equal((await s.topics()).filter(t => t === "product_publications/update").length, 2);
    assert.ok((await call(publish, args, ADMIN_TOKEN, key)).data.result.userErrors.length);
  });

  test("applies a collection to two destinations and rejects invalid batches in full", async () => {
    const item = await s.ok("POST", "/collections", { title: "Clothing", handle: "clothes" }, 201);
    const id = adminGid("Collection", item.legacyId);
    await s.ok("POST", "/channels", { name: "Private", handle: "private", autoPublish: false }, 201);
    const data = await ok("{publications(last:1){nodes{id autoPublish}}}");
    const custom = data.publications.nodes[0];
    assert.equal(custom.autoPublish, false);
    const input = [{ publicationId: custom.id }, { publicationId: web }];
    const query = `query($id:ID!,$pub:ID!){
      publication(id:$pub){ hasCollection(id:$id) collections(first:10) { nodes { id } } }
      collection(id:$id){ publishedOnPublication(publicationId:$pub) }
    }`;
    const vars = { id, pub: custom.id };
    const storefront = async (visible: boolean) => {
      const result = await s.gql('{collection(handle:"clothes"){id} collections(first:100){nodes{id}}}');
      assert.equal(result.errors, undefined);
      assert.equal(result.data.collection?.id ?? null, visible ? id : null);
      assert.equal(result.data.collections.nodes.some((row: Json) => row.id === id), visible);
    };
    await storefront(true);
    assert.equal((await ok(query, vars)).publication.hasCollection, false);
    for (const invalid of [{ publicationId: product }, { publicationId: custom.id }, { publicationId: web, publishDate: "2027-03-01T00:00:00Z" }]) {
      const rejected = await call(publish, { id, input: [input[0], invalid] });
      assert.ok(rejected.data.result.userErrors.length);
      assert.equal((await ok(query, vars)).collection.publishedOnPublication, false);
    }
    assert.equal((await ok(publish, { id, input })).result.publishable.id, id);
    const after = await ok(query, vars);
    assert.equal(after.publication.hasCollection, true);
    assert.deepEqual(after.publication.collections.nodes, [{ id }]);
    await ok(unpublish, { id, input });
    assert.equal((await ok(query, vars)).publication.hasCollection, false);
    await storefront(false);
    await ok(publish, { id, input: [{ publicationId: web }] });
    await storefront(true);
  });

  test("publication reads use one batch for products with different assignments", async () => {
    const item = await s.ok("POST", "/products", { title: "Canvas Coat", handle: "canvas-coat", status: "active" }, 201);
    const args = { id: adminGid("Product", item.legacyId), input: [{ publicationId: web }] };
    await ok(unpublish, args);
    const count = async (first: number) => {
      const query = pg.Client.prototype.query;
      let calls = 0;
      pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
        calls++;
        return (query as (...a: unknown[]) => unknown).apply(this, args);
      } as typeof query;
      try {
        const result = await ok(`query($web:ID!, $first:Int!){
          products(first:$first,query:"handle:canvas-bag OR handle:canvas-coat") { nodes { handle publishedOnPublication(publicationId:$web) resourcePublicationsCount {count} } }
        }`, { web, first });
        const rows = result.products.nodes as Json[];
        return { calls, visibility: rows.map(r => [r.handle, r.publishedOnPublication]) };
      } finally { pg.Client.prototype.query = query; }
    };
    const one = await count(1);
    const two = await count(2);
    assert.deepEqual(two.visibility, [["canvas-bag", true], ["canvas-coat", false]]);
    assert.equal(two.calls, one.calls);
  });

  test("paused channels keep their assignments while listings and published counts are empty", async () => {
    await s.ok("POST", "/channels", { name: "Pause", handle: "paused", enabled: false }, 201);
    const paused = await ok(`{
      publications(last:1) { nodes { id includedProducts(first:2,query:"sku:BAG"){nodes{id}}
        products(first:2,query:"sku:BAG"){nodes{id}} } }
      channelByHandle(handle:"paused") { productsCount { count } collections(first:10) { nodes {id} } }
    }`);
    const row = paused.publications.nodes[0];
    assert.deepEqual(row.includedProducts.nodes, [{ id: product }]);
    assert.deepEqual(row.products.nodes, []);
    assert.equal(paused.channelByHandle.productsCount.count, 0);
    assert.deepEqual(paused.channelByHandle.collections.nodes, []);
    const query = "query($id:ID!){publishedProductsCount(publicationId:$id){count}}";
    assert.equal((await ok(query, { id: row.id })).publishedProductsCount.count, 0);
    await s.ok("PATCH", "/channels/paused", { enabled: true });
    assert.ok((await ok(query, { id: row.id })).publishedProductsCount.count > 0);
  });

  test("an app with write_channels proposes publication changes for approval, without writing on retries", async () => {
    const writer = await appToken("write_channels");
    const query = `mutation($id:ID!, $input:[PublicationInput!]!) {
      result:publishableUnpublish(id:$id,input:$input){userErrors{field message}}
    }`;
    const args = { id: product, input: [{ publicationId: web }] };
    const key = randomUUID();
    const countEvents = async () => (await s.topics()).filter(t => t === "product_publications/update").length;
    const before = await countEvents();
    const pending = await call(query, args, writer, key);
    assert.equal(pending.errors, undefined);
    assert.ok(pending.request);
    assert.equal(pending.data.result.userErrors.length, 1);
    assert.equal(await countEvents(), before);
    await s.ok("POST", `/approvals/${pending.request}/approve`, {});
    const result = await call(query, args, writer, key);
    assert.deepEqual(result.data.result.userErrors, []);
    assert.equal(result.request, pending.request);
    assert.equal(await countEvents(), before + 1);
    await ok(publish, args);
  });

  test("channel account changes require approval, keep the channel identity, and survive native edits", async () => {
    const query = `mutation($id:ID!, $input:ChannelUpdateInput!) {
      result:channelUpdate(id:$id,input:$input) { channel { id handle name accountId accountName } userErrors { code message } }
    }`;
    const read = '{ channelByHandle(handle:"google") { id handle name accountId accountName } }';
    const old = (await ok(read)).channelByHandle;
    const args = { id: old.id, input: { accountId: "shop-23", accountName: "Canvas Outlet" } };
    const reader = await appToken("read_channels");
    assert.equal((await call(query, args, reader)).errors[0].extensions.code, "ACCESS_DENIED");
    const writer = await appToken("write_channels");
    const key = randomUUID();
    const pending = await call(query, args, writer, key);
    assert.equal(pending.data.result.userErrors[0].code, "PENDING_APPROVAL");
    assert.deepEqual((await ok(read)).channelByHandle, old);
    await s.ok("POST", `/approvals/${pending.request}/approve`, {});
    const changed = await ok(query, args, writer, key);
    assert.deepEqual(changed.result.channel, { ...old, ...args.input });
    await s.ok("PATCH", "/channels/google", { name: "Google sales" });
    await ok(query, { id: old.id, input: { accountName: "North" } });
    assert.deepEqual((await ok(read)).channelByHandle, { ...old, ...args.input, accountName: "North", name: "Google sales" });
    assert.equal((await call(query, { ...args, id: web })).data.result.userErrors[0].code, "NOT_FOUND");
    assert.equal((await call(query, { ...args, input: { accountName: "  " } })).data.result.userErrors[0].code, "INVALID");
  });

  test("publication updates resolve a product batch in this shop, reject partial changes, and replay once", async () => {
    const query = `mutation($id:ID!, $input:PublicationUpdateInput!) {
      result:publicationUpdate(id:$id,input:$input) { publication { id includedProducts(first:10) { nodes { id } } } userErrors { code message } }
    }`;
    const second = await s.ok("POST", "/products", { title: "Canvas Cap", handle: "canvas-cap", status: "active" }, 201);
    const cap = adminGid("Product", second.legacyId);
    const read = 'query($id:ID!){publication(id:$id) { includedProducts(first:10,query:"handle:canvas-bag OR handle:canvas-cap") { nodes { id } } }}';
    const ids = async () => (await ok(read, { id: web })).publication.includedProducts.nodes.map((row: Json) => row.id);
    const changes = { id: web, input: { publishablesToAdd: [cap], publishablesToRemove: [product] } };
    const reader = await appToken("read_publications");
    assert.equal((await call(query, changes, reader)).errors[0].extensions.code, "ACCESS_DENIED");
    await ok(query, { id: web, input: { publishablesToRemove: [cap] } });
    const initial = await ids();
    assert.deepEqual(initial, [product]);
    for (const publishablesToAdd of [[product], [adminGid("Channel", 42)], [adminGid("Product", 99999999)], Array(50).fill(cap)]) {
      const result = (await call(query, { id: web, input: { ...changes.input, publishablesToAdd } })).data.result;
      assert.ok(result.userErrors.length);
      assert.deepEqual(await ids(), initial);
    }
    const countEvents = async () => (await s.topics()).filter(t => t === "product_publications/update").length;
    const before = await countEvents();
    const key = randomUUID();
    const applied = (await ok(query, changes, ADMIN_TOKEN, key)).result;
    assert.equal(applied.publication.id, web);
    const next = await ids();
    assert.deepEqual(next, [cap]);
    assert.deepEqual((await ok(query, changes, ADMIN_TOKEN, key)).result, applied);
    assert.equal(await countEvents(), before + 2);
    await ok(query, { id: web, input: { publishablesToAdd: [product] } });
  });

  test("channel aliases grant publication access without leaking product details or permitting writes", async () => {
    const token = await appToken("read_channels");
    await ok(list, {}, token);
    const args = { id: product, input: [{ publicationId: web }] };
    assert.equal((await call(unpublish, args, token)).errors[0].extensions.code, "ACCESS_DENIED");
    const products = await appToken("read_products");
    const denied = await call("query($id:ID!){publicationsCount{ count } product(id:$id){ availablePublicationsCount{ count } }}", { id: product }, products);
    assert.equal(denied.errors.length, 2);
    assert.ok(denied.errors.every((error: Json) => error.extensions.code === "ACCESS_DENIED"));
    const details = await call("query($web:ID!){publication(id:$web){products(first:1){nodes{id}}}}", { web }, token);
    assert.equal(details.errors[0].extensions.code, "ACCESS_DENIED");
  });
});
