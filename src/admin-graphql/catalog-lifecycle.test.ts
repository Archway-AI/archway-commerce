import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { govPolicy, metafieldDefinitions, translations } from "../db/schema.ts";
import { seedKey, testKey } from "../governance/test-support.ts";
import type { Json } from "../orders/test-support.ts";
import { setLogSink } from "../ops/log.ts";
import { digestOf } from "../translations/store.ts";
import { adminGid } from "./gids.ts";

const duplicateProduct = `mutation($id:ID!, $title:String!, $images:Boolean, $translations:Boolean, $status:ProductStatus, $sync:Boolean) {
  result:productDuplicate(productId:$id,newTitle:$title,includeImages:$images,includeTranslations:$translations,newStatus:$status,synchronous:$sync) {
    newProduct { id handle title status variants(first:5){nodes{id sku}} }
    imageJob { id } productDuplicateOperation { id } shop { id } userErrors { field message }
  }
}`;
const deleteProduct = `mutation($id:ID!, $sync:Boolean) {
  result:productDelete(input:{id:$id},synchronous:$sync) {
    deletedProductId productDeleteOperation { id } shop { id } userErrors { field message }
  }
}`;
const copyCollection = `mutation($input:CollectionDuplicateInput!) {
  result:collectionDuplicate(input:$input) {
    collection { id handle title products(first:5){nodes{id}} }
    job { id } userErrors { code field message }
  }
}`;
const reorder = `mutation($id:ID!, $moves:[MoveInput!]!) {
  result:collectionReorderProducts(id:$id,moves:$moves){job{id done} userErrors{code field message}}
}`;
const job = "query($id:ID!){ job(id:$id){id done} }";

describe("Admin GraphQL catalog lifecycle", () => {
  let s: MockShop;
  const restoreLog = setLogSink(() => {});
  let writer: string;
  let foreign: string;
  let source: Json;
  let group: Json;
  let sourceGid: string;
  let groupGid: string;
  let members: string[];

  async function call(query: string, variables: Json, token = ADMIN_TOKEN, key: string = randomUUID()) {
    const res = await s.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as Json;
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return { ...body.data, request: res.headers.get("x-governance-request") };
  }

  async function ok(query: string, args: Json, key?: string) {
    const { result } = await call(query, args, ADMIN_TOKEN, key);
    assert.deepEqual(result.userErrors, []);
    return result;
  }

  const appToken = (scopes: string[]) => withTx(s.db, async tx => {
    const app = await createApp(tx, s.orgId, { title: `Editor ${scopes.length}`, kind: "custom", scopes }, "test");
    return (await installApp(tx, s.orgId, app.id, scopes, { display: "test", keyId: null }, { merge: false })).token!.token;
  });

  before(async () => {
    s = await mockShop("agql_catalog_lifecycle");
    const other = await seedShop(s.db);
    foreign = testKey("other-catalog");
    await seedKey(s.db, other.orgId, foreign);
    writer = await appToken(["write_products"]);
    source = await s.ok("POST", "/products", { title: "Rug", handle: "rug", status: "active" }, 201);
    sourceGid = adminGid("Product", source.legacyId);
    const variant = await s.ok("POST", `/products/${source.id}/variants`, { priceMinor: 1500, sku: "STRIPED" }, 201);
    await s.ok("PUT", `/products/${source.id}/media`, { media: [{ originalSource: "https://cdn.test/rug.jpg", alt: "Rug" }] });
    await s.db.insert(translations).values([
      { orgId: s.orgId, id: randomUUID(), resourceType: "product", resourceId: source.id, key: "title", value: "Tapis", locale: "fr", sourceDigest: digestOf("Rug") },
      { orgId: s.orgId, id: randomUUID(), resourceType: "product_variant", resourceId: variant.id, key: "title", value: "Rayé", locale: "fr", sourceDigest: digestOf("Striped") },
    ]);
    group = await s.ok("POST", "/collections", { title: "Decor", handle: "decor", sortOrder: "manual" }, 201);
    groupGid = adminGid("Collection", group.legacyId);
    members = [];
    for (const handle of ["rug", "cushion", "lamp"]) {
      const item = handle === "rug" ? source : await s.ok("POST", "/products", { title: handle, handle, status: "active" }, 201);
      members.push(adminGid("Product", item.legacyId));
      const saved = await s.ok("PUT", `/collections/${group.id}/products/${item.id}`, { expectedVersion: group.version });
      group.version = saved.version;
    }
    for (const [ownerType, row] of [["PRODUCT", source], ["COLLECTION", group]] as const) {
      await s.db.insert(metafieldDefinitions).values({
        orgId: s.orgId, id: randomUUID(), legacyId: ownerType === "PRODUCT" ? 451n : 452n, ownerType,
        namespace: "custom", key: "serial", name: "Serial", type: "single_line_text_field", uniqueValues: true,
      });
      await s.ok("PUT", "/metafields", { metafields: ["serial", "fabric"].map(key => ({
        ownerType, ownerId: row.id, namespace: "custom", key, type: "single_line_text_field", value: "wool",
      })) });
    }
  });
  after(async () => { restoreLog(); if (s) await s.dropAll(); });

  test("duplicates a product, skips unique values, maps media and translations, and replays the original receipt", async () => {
    const args = { id: sourceGid, title: "Rug", images: true, translations: true };
    const key = randomUUID();
    const web = (await call("{publications(first:1){nodes{id}}}", {})).publications.nodes[0].id;
    await ok(`mutation($id:ID!, $pub:ID!) {
      result:publishableUnpublish(id:$id,input:[{publicationId:$pub}]) { userErrors {message} }
    }`, { id: sourceGid, pub: web });
    const receipt = await ok(duplicateProduct, args, key);
    const copy = receipt.newProduct;
    assert.equal(copy.handle, "rug-1");
    assert.equal(copy.status, "ACTIVE");
    const read = "query($id:ID!,$web:ID!){product(id:$id){publishedOnPublication(publicationId:$web)}}";
    assert.equal((await call(read, { id: copy.id, web })).product.publishedOnPublication, false);
    assert.equal(copy.variants.nodes[0].sku, "STRIPED");
    assert.equal(receipt.imageJob, null);
    assert.equal(receipt.productDuplicateOperation, null);
    assert.deepEqual(await ok(duplicateProduct, args, key), receipt);
    const check = await s.one(`select
      (select array_agg(key) from base.cm__metafields where org_id=p.org_id and owner_id=p.id) as keys,
      (select count(*)::int from base.cm__media where org_id=p.org_id and product_id=p.id) as photos,
      (select array_agg(value order by value) from base.cm__translations where org_id=p.org_id and resource_id in (p.id,v.id)) as words
      from base.cm__products p join base.cm__variants v on v.org_id=p.org_id and v.product_id=p.id
      where p.org_id=$1 and p.handle=$2`, [s.orgId, copy.handle]);
    assert.deepEqual(check, { keys: ["fabric"], photos: 1, words: ["Rayé", "Tapis"] });
    assert.equal((await ok(duplicateProduct, { id: sourceGid, title: "Catalog", status: "UNLISTED" })).newProduct.status, "UNLISTED");
    assert.match((await call(duplicateProduct, { ...args, title: "Changed" }, ADMIN_TOKEN, key)).result.userErrors[0].message, /idempotency/i);
    assert.match((await call(duplicateProduct, args, writer)).result.userErrors[0].message, /write_translations/);
  });

  test("copies a manual collection, its ordered products, non-unique fields and channel visibility once", async () => {
    const web = (await call("{publications(first:1){nodes{id}}}", {})).publications.nodes[0].id;
    await ok(`mutation($id:ID!, $pub:ID!) {
      result:publishableUnpublish(id:$id,input:[{publicationId:$pub}]) { userErrors {message} }
    }`, { id: groupGid, pub: web });
    const args = { input: { collectionId: groupGid, newTitle: "Decor" } };
    const key = randomUUID();
    const receipt = await ok(copyCollection, args, key);
    assert.deepEqual(await ok(copyCollection, args, key), receipt);
    assert.equal(receipt.collection.handle, "decor-1");
    assert.deepEqual(receipt.collection.products.nodes, members.map(id => ({ id })));
    assert.equal(receipt.job, null);
    const read = `query($id:ID!,$web:ID!){collection(id:$id){publishedOnPublication(publicationId:$web) resourcePublicationsCount{count}}}`;
    const inherited = (await call(read, { id: receipt.collection.id, web })).collection;
    assert.equal(inherited.publishedOnPublication, false);
    assert.ok(inherited.resourcePublicationsCount.count > 0);
    const fields = await s.one(`select array_agg(m.key) as keys from base.cm__collections c join base.cm__metafields m
      on c.org_id=m.org_id and c.id=m.owner_id where c.org_id=$1 and c.handle='decor-1'`, [s.orgId]);
    assert.deepEqual(fields.keys, ["fabric"]);
    const unpublished = await ok(copyCollection, { input: { ...args.input, newTitle: "Hidden", copyPublications: false } });
    assert.equal((await call(read, { id: unpublished.collection.id, web })).collection.resourcePublicationsCount.count, 0);
    assert.match((await call(copyCollection, args, writer)).result.userErrors[0].message, /write_publications/);
    assert.equal((await call(copyCollection, { input: { ...args.input, newTitle: "" } })).result.userErrors[0].code, "BLANK");
  });

  test("sequential moves persist once and only the requester can poll the completed job", async () => {
    const args = { id: groupGid, moves: [{ id: members[2], newPosition: "0" }, { id: members[0], newPosition: "18446744073709551615" }] };
    const key = randomUUID();
    const receipt = await ok(reorder, args, key);
    assert.equal(receipt.job.done, true);
    assert.deepEqual(await ok(reorder, args, key), receipt);
    assert.deepEqual((await call(job, { id: receipt.job.id })).job, receipt.job);
    assert.equal((await call(job, { id: receipt.job.id }, writer)).job, null);
    assert.equal((await call(job, { id: receipt.job.id }, foreign)).job, null);
    const read = "query($id:ID!){collection(id:$id){products(first:10){nodes{id}}}}";
    const items = async () => (await call(read, { id: groupGid })).collection.products.nodes;
    const expected = [members[2], members[1], members[0]].map(id => ({ id }));
    assert.deepEqual(await items(), expected);
    for (const move of [{ id: members[1], newPosition: -1 }, { id: groupGid, newPosition: 0 }, { id: members[0], newPosition: "18446744073709551616" }]) {
      const bad = await call(reorder, { id: groupGid, moves: [args.moves[1], move] });
      assert.equal(bad.result.job, null);
      assert.equal(bad.result.userErrors[0].code, "INVALID_MOVE");
    }
    assert.deepEqual(await items(), expected);
  });

  test("a pending collection copy cannot publish after its source visibility changes", async () => {
    const editor = await appToken(["write_products", "write_publications"]);
    const target = await s.ok("POST", "/collections", { title: "Review", handle: "review" }, 201);
    const collectionId = adminGid("Collection", target.legacyId);
    const input = { collectionId, newTitle: "Review copy" };
    const pending = await call(copyCollection, { input }, editor);
    assert.equal(pending.result.userErrors[0].code, "PENDING_APPROVAL");
    const pub = (await call("{publications(first:1){nodes{id}}}", {})).publications.nodes[0].id;
    await ok(`mutation($id:ID!, $pub:ID!) {
      result:publishableUnpublish(id:$id,input:[{publicationId:$pub}]) { userErrors {message} }
    }`, { id: collectionId, pub });
    await s.ok("POST", `/approvals/${pending.request}/approve`, {});
    assert.equal((await s.one("select status from base.cm__gov_requests where org_id=$1 and id=$2", [s.orgId, pending.request])).status, "failed");
    assert.equal((await s.one("select count(*)::int n from base.cm__collections where org_id=$1 and title=$2", [s.orgId, input.newTitle])).n, 0);
  });

  test("a changed variant invalidates pending approval even though the parent version stayed the same", async () => {
    await s.db.insert(govPolicy).values({ orgId: s.orgId, rules: { "cm.product.duplicate": { level: 1 } } });
    const args = { id: sourceGid, title: "Changed while pending" };
    const key = randomUUID();
    const pending = await call(duplicateProduct, args, writer, key);
    assert.match(pending.result.userErrors[0].message, /PENDING_APPROVAL/);
    const variant = await s.one("select id, version from base.cm__variants where org_id=$1 and product_id=$2", [s.orgId, source.id]);
    await s.ok("PATCH", `/variants/${variant.id}`, { expectedVersion: variant.version, sku: "WAVES" });
    const approval = await s.admin("POST", `/approvals/${pending.request}/approve`, {});
    assert.equal(approval.status, 200);
    const request = await s.one("select status, outcome, params from base.cm__gov_requests where org_id=$1 and id=$2", [s.orgId, pending.request]);
    assert.equal(request.status, "failed");
    assert.match(request.outcome.error, /conflicts/i);
    const current = await s.one("select p.version, v.version as child from base.cm__products p join base.cm__variants v on v.org_id=p.org_id and v.product_id=p.id where p.org_id=$1 and p.id=$2", [s.orgId, source.id]);
    assert.equal(current.version, request.params.body.expectedVersion);
    assert.notEqual(current.child, request.params.body.variantVersions[0].version);
    const count = await s.one("select count(*)::int n from base.cm__products where org_id=$1 and title=$2", [s.orgId, args.title]);
    assert.equal(count.n, 0);
  });

  test("delete replays after removal, rejects references, cross-shop ids and unsupported asynchronous requests", async () => {
    const item = await s.ok("POST", "/products", { title: "Temporary", handle: "temporary" }, 201);
    await s.ok("POST", `/products/${item.id}/variants`, { priceMinor: 500 }, 201);
    const id = adminGid("Product", item.legacyId);
    for (const [query, vars] of [[duplicateProduct, { id, title: "Temporary copy" }], [deleteProduct, { id }]] as const) {
      assert.equal((await call(query, { ...vars, sync: false })).result.userErrors[0].field[0], "synchronous");
      assert.match((await call(query, { ...vars, id: adminGid("Product", item.id) }, foreign)).result.userErrors[0].message, /not found/i);
    }
    const key = randomUUID();
    const deleted = await ok(deleteProduct, { id }, key);
    assert.equal(deleted.deletedProductId, id);
    assert.equal(deleted.productDeleteOperation, null);
    assert.deepEqual(await ok(deleteProduct, { id }, key), deleted);
    const read = "query($id:ID!){product(id:$id){id}}";
    assert.equal((await call(read, { id })).product, null);
    assert.match((await call(deleteProduct, { id: sourceGid })).result.userErrors[0].message, /references/i);
    assert.equal((await call(read, { id: sourceGid })).product.id, sourceGid);
  });
});
