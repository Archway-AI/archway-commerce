import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { createApp, installApp, uninstallApp } from "../apps/store.ts";
import { ADMIN_TOKEN, mockShop, type MockShop } from "../content/test-support.ts";
import { withTx } from "../db/client.ts";
import { staticOutputWasm } from "../functions/test-support.ts";
import type { Json } from "../orders/test-support.ts";

const settings = `id description useCreationUi appBridge { createPath detailsPath }`;
const query = `query($id:String!, $after:String) {
  shopifyFunction(id:$id) {
    ${settings} title handle apiType apiVersion inputQuery appKey
    app { id title apiKey }
  }
  shopifyFunctions(first:1,after:$after) {
    edges { cursor node { id } } nodes { id } pageInfo { hasNextPage hasPreviousPage endCursor }
  }
  payment:shopifyFunctions(first:10,apiType:"payment_customization"){nodes{id}}
  reversed:shopifyFunctions(last:1,reverse:true){nodes{id}}
  withUI:shopifyFunctions(first:10,useCreationUi:true){nodes{${settings}}}
  withoutUI:shopifyFunctions(first:1,useCreationUi:false){nodes{${settings}}}
  paymentWithUI:shopifyFunctions(first:10,useCreationUi:true,apiType:"payment_customization"){nodes{id}}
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

  async function request(token: string, query: string, variables: Json) {
    const res = await shop.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, "idempotency-key": randomUUID() },
      body: JSON.stringify({ query, variables }),
    });
    return { status: res.status, body: await res.json() as Json };
  }
  const read = (token: string, id: string, after?: string) => request(token, query, { id, after });

  test("deployment settings survive filtered discovery and registration reads until scope loss", async () => {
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
      description: "Customize methods at checkout",
      ui: { enableCreate: false, paths: { create: "/rules/new", details: "/rules/:id" } },
    }, 201);
    const { status, body } = await read(token, payment.id);
    assert.equal(status, 200);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    const paymentSettings = {
      id: payment.id, description: "Customize methods at checkout", useCreationUi: false,
      appBridge: { createPath: "/rules/new", detailsPath: "/rules/:id" },
    };
    assert.deepEqual(body.data.shopifyFunction, {
      ...paymentSettings, title: "Test payment", handle: "test-payment", apiType: "payment_customization",
      apiVersion: "2026-10", inputQuery: common.inputQuery,
      appKey: app.clientId, app: { id: "gid://shopify/App/" + app.legacyId, title: app.title, apiKey: app.clientId },
    });
    const first = body.data.shopifyFunctions;
    assert.deepEqual(first.nodes, [{ id: cart.id }]);
    assert.deepEqual(first.edges, [{ node: first.nodes[0], cursor: first.pageInfo.endCursor }]);
    assert.equal(first.pageInfo.hasNextPage, true);
    assert.deepEqual(body.data.payment.nodes, [{ id: payment.id }]);
    assert.deepEqual(body.data.reversed.nodes, first.nodes);
    assert.deepEqual(body.data.withUI.nodes, [{
      id: cart.id, description: null, useCreationUi: true, appBridge: { createPath: "/", detailsPath: "/" },
    }]);
    assert.deepEqual(body.data.withoutUI.nodes, [paymentSettings]);
    assert.deepEqual(body.data.paymentWithUI.nodes, []);
    const next = await read(token, randomUUID(), first.pageInfo.endCursor);
    assert.equal(next.body.data.shopifyFunction, null);
    assert.deepEqual(next.body.data.shopifyFunctions.nodes, body.data.payment.nodes);
    assert.equal(next.body.data.shopifyFunctions.pageInfo.hasPreviousPage, true);
    const foreign = await read(other.token, payment.id);
    assert.equal(foreign.body.data.shopifyFunction, null);
    assert.deepEqual(foreign.body.data.shopifyFunctions.nodes, []);
    assert.deepEqual(foreign.body.data.withoutUI.nodes, []);
    assert.equal((await read(ADMIN_TOKEN, payment.id)).body.errors[0].extensions.code, "ACCESS_DENIED");

    // Disabling the merchant's create link still allows the app to register and manage a rule.
    const created = await request(token, `mutation($input:PaymentCustomizationInput!) {
      paymentCustomizationCreate(paymentCustomization:$input) {
        paymentCustomization { id shopifyFunction { ${settings} } }
        userErrors { field code message }
      }
    }`, { input: { functionHandle: payment.handle, title: "Checkout rule" } });
    assert.equal(created.body.errors, undefined, JSON.stringify(created.body.errors));
    const result = created.body.data.paymentCustomizationCreate;
    assert.deepEqual(result.userErrors, []);
    assert.deepEqual(result.paymentCustomization.shopifyFunction, paymentSettings);
    const saved = await request(token, `query($id:ID!) {
      paymentCustomization(id:$id) { shopifyFunction { ${settings} } }
    }`, { id: result.paymentCustomization.id });
    assert.equal(saved.body.errors, undefined, JSON.stringify(saved.body.errors));
    assert.deepEqual(saved.body.data.paymentCustomization.shopifyFunction, paymentSettings);

    const grant = (scope: string) => withTx(shop.db, tx =>
      installApp(tx, shop.orgId, app.id, [scope], { display: "tester", keyId: null }, { merge: false }));
    await grant("read_payment_customizations");
    const paymentOnly = await read(token, cart.id);
    assert.equal(paymentOnly.body.data.shopifyFunction, null);
    assert.deepEqual(paymentOnly.body.data.withUI.nodes, []);
    assert.deepEqual(paymentOnly.body.data.withoutUI.nodes, [paymentSettings]);
    await grant("read_cart_transforms");
    const narrowed = await read(token, payment.id);
    assert.equal(narrowed.body.data.shopifyFunction, null);
    assert.deepEqual(narrowed.body.data.withoutUI.nodes, []);
    assert.deepEqual(narrowed.body.data.withUI.nodes, body.data.withUI.nodes);
    await withTx(shop.db, tx => uninstallApp(tx, shop.orgId, app.id, async () => ({})));
    const revoked = await read(token, payment.id);
    assert.ok(revoked.status === 401 || revoked.status === 403);
  });
});
