import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createApp, installApp, uninstallApp } from "../apps/store.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { staticOutputWasm } from "../functions/test-support.ts";
import type { Json } from "../orders/test-support.ts";

const query = `query($id:String!, $after:String) {
  shopifyFunction(id:$id) {
    id title handle description apiType apiVersion inputQuery useCreationUi appKey
    app { id title apiKey }
  }
  shopifyFunctions(first:1,after:$after,useCreationUi:false) {
    edges { cursor node { id } } nodes { id } pageInfo { hasNextPage hasPreviousPage endCursor }
  }
  payment:shopifyFunctions(first:10,apiType:"payment_customization"){nodes{id}}
  reversed:shopifyFunctions(last:1,reverse:true){nodes{id}}
  withUI:shopifyFunctions(first:10,useCreationUi:true){nodes{id}}
}`;

describe("Installed app function discovery", () => {
  let shop: MockShop;
  before(async () => { shop = await mockShop("shopify_functions"); });
  after(async () => { await shop.dropAll(); });

  const install = (title: string) => withTx(shop.db, async tx => {
    const scopes = ["write_cart_transforms", "write_payment_customizations"];
    const app = await createApp(tx, shop.orgId, { title, kind: "custom", scopes }, "tester");
    const grant = await installApp(tx, shop.orgId, app.id, scopes, { display: "tester", keyId: null }, { merge: false });
    return { app, token: grant.token!.token };
  });

  async function read(token: string, id: string, after?: string) {
    const res = await shop.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token },
      body: JSON.stringify({ query, variables: { id, after } }),
    });
    return { status: res.status, body: await res.json() as Json };
  }

  test("deployment, filtered discovery before activation, cursor traversal and isolation", async () => {
    const { app, token } = await install("Checkout options");
    const other = await install("Sibling app");
    const common = {
      appId: app.id, apiVersion: "2026-10",
      inputQuery: "query { cart { lines { id } } }",
      wasmBase64: Buffer.from(staticOutputWasm('{"operations":[]}')).toString("base64"),
    };
    const cart = await shop.ok("POST", "/functions", {
      ...common, target: "cart.transform.run", apiType: "cart_transform", handle: "test-cart", title: "Test cart",
    }, 201);
    const payment = await shop.ok("POST", "/functions", {
      ...common, target: "cart.payment-methods.transform.run", apiType: "payment_customization", handle: "test-payment", title: "Test payment",
    }, 201);
    const { status, body } = await read(token, payment.id);
    assert.equal(status, 200);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    const fn = body.data.shopifyFunction;
    assert.deepEqual(fn, {
      id: payment.id, title: "Test payment", handle: "test-payment", apiType: "payment_customization",
      apiVersion: "2026-10", inputQuery: common.inputQuery, description: null, useCreationUi: false,
      appKey: app.clientId, app: { id: "gid://shopify/App/" + app.legacyId, title: app.title, apiKey: app.clientId },
    });
    const first = body.data.shopifyFunctions;
    assert.deepEqual(first.nodes, [{ id: cart.id }]);
    assert.deepEqual(first.edges, [{ node: first.nodes[0], cursor: first.pageInfo.endCursor }]);
    assert.equal(first.pageInfo.hasNextPage, true);
    assert.deepEqual(body.data.payment.nodes, [{ id: payment.id }]);
    assert.deepEqual(body.data.reversed.nodes, first.nodes);
    assert.deepEqual(body.data.withUI.nodes, []);
    const next = await read(token, randomUUID(), first.pageInfo.endCursor);
    assert.equal(next.body.data.shopifyFunction, null);
    assert.deepEqual(next.body.data.shopifyFunctions.nodes, body.data.payment.nodes);
    assert.equal(next.body.data.shopifyFunctions.pageInfo.hasPreviousPage, true);
    const foreign = await read(other.token, payment.id);
    assert.equal(foreign.body.data.shopifyFunction, null);
    assert.deepEqual(foreign.body.data.shopifyFunctions.nodes, []);
    assert.equal((await read(ADMIN_TOKEN, payment.id)).body.errors[0].extensions.code, "ACCESS_DENIED");
    await withTx(shop.db, tx => uninstallApp(tx, shop.orgId, app.id, async () => ({})));
    const revoked = await read(token, payment.id);
    assert.ok(revoked.status === 401 || revoked.status === 403);
  });
});
