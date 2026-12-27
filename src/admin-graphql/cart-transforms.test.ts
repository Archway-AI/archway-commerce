import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createApp, installApp, uninstallApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { staticOutputWasm } from "../functions/test-support.ts";
import type { Json } from "../orders/test-support.ts";

const create = `mutation($handle:String,$block:Boolean,$fields:[MetafieldInput!]) {
  result:cartTransformCreate(functionHandle:$handle,blockOnFailure:$block,metafields:$fields) {
    cartTransform { id createdAt blockOnFailure functionId
      config:metafield(key:"config") { id namespace key type value jsonValue compareDigest ownerType legacyResourceId
        owner { ... on CartTransform { id } } }
      metafields(first:1) { nodes { id key } pageInfo { endCursor hasNextPage } }
    }
    userErrors { code field message }
  }
}`;
const remove = `mutation($id:ID!) { result:cartTransformDelete(id:$id){deletedId userErrors{code field message}} }`;
const list = `query($after:String) {
  cartTransforms(first:1,after:$after) { edges { cursor node { id } } nodes { id } pageInfo { hasNextPage hasPreviousPage } }
}`;
const nodes = `query($ids:[ID!]!) { nodes(ids:$ids){ id ... on Metafield { value } } }`;
const fields = [
  { key: "config", type: "json", value: '{"label":"Box"}' },
  { namespace: "$app:labels", key: "title", type: "single_line_text_field", value: "Bundle" },
  { namespace: "custom", key: "enabled", type: "boolean", value: "true" },
];
const installer = { display: "tester", keyId: null };

describe("Cart transform registration through the Admin API", () => {
  let s: MockShop;
  before(async () => { s = await mockShop("agql_cart_transform"); });
  after(async () => { await s.dropAll(); });

  async function call(token: string, query: string, variables: Json = {}, key: string = randomUUID(), hold = false) {
    const res = await s.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: {
        "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": key,
        ...(hold ? { "x-archway-approval": "required" } : {}),
      },
      body: JSON.stringify({ query, variables }),
    });
    const body = await res.json() as Json;
    return { status: res.status, data: body.data, errors: body.errors, request: res.headers.get("x-governance-request") };
  }
  async function ok(token: string, query: string, variables: Json = {}, key?: string) {
    const reply = await call(token, query, variables, key);
    assert.equal(reply.status, 200);
    assert.equal(reply.errors, undefined, JSON.stringify(reply.errors));
    assert.deepEqual(reply.data.result?.userErrors ?? [], []);
    return reply.data;
  }
  const installed = (title: string, scope = "write_cart_transforms", org = s.orgId) => withTx(s.db, async tx => {
    const app = await createApp(tx, org, { title, kind: "custom", scopes: [scope] }, "tester");
    const grant = await installApp(tx, org, app.id, [scope], installer, { merge: false });
    return { id: app.id, root: "app--" + app.legacyId, token: grant.token!.token };
  });
  const deploy = (appId: string, handle: string) => s.ok("POST", "/functions", {
    appId, target: "cart.transform.run", apiType: "cart_transform", handle, title: "Test transform",
    inputQuery: "query { cart { lines { id } } }",
    wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}')).toString("base64"),
  }, 201);

  test("the app activates by handle, reads nested configuration and can replay both operations after deletion", async () => {
    const app = await installed("Bundle maker");
    const handle = "bundle-maker";
    const fn = await deploy(app.id, handle);
    const args = { handle, block: true, fields };
    const key = randomUUID();
    const first = await ok(app.token, create, args, key);
    const transform = first.result.cartTransform;
    const { id, config } = transform;
    assert.match(id, /\/CartTransform\//);
    assert.equal(transform.blockOnFailure, true);
    assert.equal(transform.functionId, fn.id);
    assert.ok(Number.isFinite(Date.parse(transform.createdAt)));
    assert.equal(config.namespace, app.root);
    assert.equal(config.ownerType, "CARTTRANSFORM");
    assert.deepEqual(config.owner, { id });
    assert.deepEqual(config.jsonValue, { label: "Box" });
    assert.ok(config.compareDigest);
    assert.equal(config.id.split("/").at(-1), config.legacyResourceId);
    assert.equal((await s.ok("GET", "/functions/" + fn.id)).enabled, true);
    assert.deepEqual(await ok(app.token, create, args, key), first);
    const changed = await call(app.token, create, { ...args, block: false }, key);
    assert.equal(changed.data.result.userErrors[0].code, "GOVERNANCE_DENIED");
    const again = await call(app.token, create, args);
    assert.equal(again.data.result.userErrors[0].code, "FUNCTION_ALREADY_REGISTERED");
    const page = (await ok(app.token, list)).cartTransforms;
    assert.deepEqual(page.nodes, [{ id }]);
    assert.equal(page.pageInfo.hasNextPage, false);
    const last = (await ok(app.token, list, { after: page.edges[0].cursor })).cartTransforms;
    assert.deepEqual(last.nodes, []);
    assert.equal(last.pageInfo.hasPreviousPage, true);
    const more = await ok(app.token, `query($id:ID!,$after:String!) { node(id:$id) { ... on CartTransform {
      next:metafields(first:1,after:$after){nodes{namespace key value} pageInfo{hasNextPage hasPreviousPage}}
      filtered:metafields(keys:["$app:labels.title","custom.enabled"],reverse:true,last:1){nodes{key}}
      titled:metafield(namespace:"$app:labels",key:"title"){value}
      grouped:metafields(namespace:"custom",first:3){nodes{key jsonValue}}
    } } }`, { id, after: transform.metafields.pageInfo.endCursor });
    assert.deepEqual(more.node.next, {
      nodes: [{ namespace: app.root + "--labels", key: "title", value: "Bundle" }],
      pageInfo: { hasNextPage: true, hasPreviousPage: true },
    });
    assert.deepEqual(more.node.filtered.nodes, [{ key: "title" }]);
    assert.equal(more.node.titled.value, "Bundle");
    assert.deepEqual(more.node.grouped.nodes, [{ key: "enabled", jsonValue: true }]);
    const ids = [id, config.id];
    assert.deepEqual((await ok(app.token, nodes, { ids })).nodes, [{ id }, { id: config.id, value: fields[0].value }]);
    const deletion = randomUUID();
    const deleted = await ok(app.token, remove, { id }, deletion);
    assert.equal(deleted.result.deletedId, id);
    assert.deepEqual(await ok(app.token, remove, { id }, deletion), deleted);
    assert.deepEqual(await ok(app.token, create, args, key), first);
    assert.deepEqual((await ok(app.token, nodes, { ids })).nodes, [null, null]);
    assert.equal((await s.ok("GET", "/functions/" + fn.id)).enabled, false);
    const fresh = (await ok(app.token, create, { handle })).result.cartTransform;
    assert.notEqual(fresh.id, id);
    assert.equal(fresh.blockOnFailure, false);
    assert.deepEqual(await ok(app.token, remove, { id }, deletion), deleted);
    assert.deepEqual((await ok(app.token, list)).cartTransforms.nodes, [{ id: fresh.id }]);
  });

  test("apps cannot manage or read another installation's registration or metafields, even with the same grants", async () => {
    const app = await installed("Private box");
    const handle = "private-box";
    await deploy(app.id, handle);
    const key = randomUUID();
    const { id, config } = (await ok(app.token, create, { handle, fields }, key)).result.cartTransform;
    const other = await installed("Other app");
    const shop = await seedShop(s.db);
    const elsewhere = await installed("Private box", "write_cart_transforms", shop.orgId);
    for (const { token } of [other, elsewhere]) {
      assert.deepEqual((await ok(token, list)).cartTransforms.nodes, []);
      assert.deepEqual((await ok(token, nodes, { ids: [id, config.id] })).nodes, [null, null]);
      const bad = await call(token, remove, { id });
      assert.equal(bad.data.result.userErrors[0].code, "NOT_FOUND");
      assert.equal(bad.request, null);
      const wrong = await call(token, create, { handle, fields }, key);
      assert.equal(wrong.data.result.userErrors[0].code, "FUNCTION_NOT_FOUND");
      assert.equal(wrong.request, null);
    }
    const basic = await installed("Products only", "read_products");
    const read = await installed("Reader", "read_cart_transforms");
    assert.deepEqual((await ok(read.token, list)).cartTransforms.nodes, []);
    assert.deepEqual((await ok(basic.token, nodes, { ids: [config.id] })).nodes, [null]);
    for (const result of [
      await call(basic.token, list), await call(basic.token, nodes, { ids: [id] }), await call(read.token, remove, { id }),
      await call(read.token, create, { handle }), await call(ADMIN_TOKEN, create, { handle }),
    ]) {
      assert.equal(result.errors?.[0].extensions.code, "ACCESS_DENIED");
      assert.equal(result.request, null);
    }
    assert.deepEqual((await ok(app.token, list)).cartTransforms.nodes, [{ id }]);
  });

  test("invalid or ambiguous metafields and retired identifiers cannot activate the function", async () => {
    const app = await installed("Input validation");
    const handle = "validate-box";
    const fn = await deploy(app.id, handle);
    const legacy = await call(app.token, 'mutation { cartTransformCreate(functionId:"old"){userErrors{code}} }');
    assert.match(legacy.errors[0].message, /functionId/);
    assert.equal(legacy.request, null);
    assert.equal((await call(app.token, create)).data.result.userErrors[0].code, "MISSING_FUNCTION_IDENTIFIER");
    for (const values of [
      [fields[0], { ...fields[0], namespace: "$app" }], [{ ...fields[0], namespace: "app--99999" }],
      [{ ...fields[0], value: "{" }], [{ ...fields[0], id: fn.id }], [{ key: "config" }],
    ]) {
      const bad = await call(app.token, create, { handle, fields: values });
      assert.equal(bad.data.result.userErrors[0].code, "INVALID_METAFIELDS");
      assert.equal(bad.request, null);
    }
    assert.deepEqual((await ok(app.token, list)).cartTransforms.nodes, []);
    assert.equal((await s.ok("GET", "/functions/" + fn.id)).enabled, false);
  });

  test("racing registrations have one winner and an old approval cannot restore a removed version", async () => {
    const app = await installed("Racing handles");
    const handle = "first-box";
    const fn = await deploy(app.id, handle);
    const held = await call(app.token, create, { handle }, randomUUID(), true);
    assert.equal(held.data.result.userErrors[0].code, "PENDING_APPROVAL");
    const calls = await Promise.all([call(app.token, create, { handle }), call(app.token, create, { handle })]);
    const results = calls.map(reply => reply.data.result);
    const active = results.filter(result => result.cartTransform);
    assert.equal(active.length, 1);
    assert.deepEqual(results.flatMap(result => result.userErrors.map((error: Json) => error.code)), ["FUNCTION_ALREADY_REGISTERED"]);
    await deploy(app.id, "other-box");
    const other = await call(app.token, create, { handle: "other-box" });
    assert.equal(other.data.result.userErrors[0].code, "MAXIMUM_CART_TRANSFORMS");
    await ok(app.token, remove, { id: active[0].cartTransform.id });
    const approval = await s.ok("POST", "/approvals/" + held.request + "/approve", {});
    assert.equal(approval.approval.status, "failed");
    assert.equal(approval.approval.outcome.code, "INPUT_INVALID");
    assert.deepEqual((await ok(app.token, list)).cartTransforms.nodes, []);
    assert.equal((await s.ok("GET", "/functions/" + fn.id)).enabled, false);
  });

  test("scope changes disable the registration, pending writes recheck the grant and a new installation inherits nothing", async () => {
    const app = await installed("Reauthorizing");
    const handle = "reauthorizing";
    const fn = await deploy(app.id, handle);
    const key = randomUUID();
    await ok(app.token, create, { handle }, key);
    const grant = (scope: string) => withTx(s.db, tx => installApp(tx, s.orgId, app.id, [scope], installer, { merge: false }));
    await grant("read_cart_transforms");
    assert.deepEqual((await ok(app.token, list)).cartTransforms.nodes, []);
    assert.equal((await call(app.token, create, { handle }, key)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await s.ok("GET", "/functions/" + fn.id)).enabled, false);
    await grant("write_cart_transforms");
    assert.deepEqual((await ok(app.token, list)).cartTransforms.nodes, []);
    const held = await call(app.token, create, { handle }, randomUUID(), true);
    assert.equal(held.data.result.userErrors[0].code, "PENDING_APPROVAL");
    assert.ok(held.request);
    await grant("read_cart_transforms");
    const approved = await s.admin("POST", "/approvals/" + held.request + "/approve", {});
    assert.equal(approved.status, 200);
    assert.equal(approved.json.approval.status, "failed");
    assert.equal(approved.json.approval.outcome.code, "INPUT_INVALID");
    assert.equal((await s.ok("GET", "/functions/" + fn.id)).enabled, false);
    await withTx(s.db, tx => uninstallApp(tx, s.orgId, app.id, async () => ({})));
    assert.equal((await call(app.token, list)).status, 401);
    const installedAgain = await grant("write_cart_transforms");
    assert.deepEqual((await ok(installedAgain.token!.token, list)).cartTransforms.nodes, []);
  });
});
