// Fulfilment services (Shopify 2026-10 FulfillmentService) and the fulfilment request a merchant sends one: the REST routes and Admin GraphQL
// mutations, the service's own location, the request_status lifecycle and its webhooks, the callback URL rule, tenant isolation and db/0830.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { sql } from "drizzle-orm";
import { API_VERSION } from "../http/api-version.ts";
import { withTx } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { seedShop } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, orderWorld } from "../orders/test-support.ts";
import type { Json, OrderWorld } from "../orders/test-support.ts";
import { createApp as createShopApp, installApp } from "../apps/store.ts";
import { createKey } from "../governance/keys.ts";
import { acceptFulfillmentRequest, acceptInput, createFulfillmentService, deleteFulfillmentService, handleOf, readServices, rejectFulfillmentRequest, rejectInput, serviceInput, submitInput, updateFulfillmentService } from "./services.ts";

describe("input", () => {
  test("a handle is made from the name, as Shopify makes one", () => {
    assert.equal(handleOf("Acme 3PL — Toronto"), "acme-3pl-toronto");
    assert.equal(handleOf("  Ünïcode Fulfilment!  "), "unicode-fulfilment");
    assert.equal(handleOf("!!!"), "");
  });

  test("the callback URL is held to the webhook subscription rule", () => {
    const strict = { allowInsecure: false };
    for (const callbackUrl of [
      "http://3pl.example.com/hook", "https://user:pass@3pl.example.com/hook", "https://localhost/hook", "https://127.0.0.1/hook", "https://10.0.0.8/hook",
      "https://192.168.1.4/hook", "https://169.254.169.254/latest/meta-data", "https://[::1]/hook", "ftp://3pl.example.com", "not a url",
    ]) {
      assert.throws(() => serviceInput({ name: "Acme", callbackUrl }, true, strict), (e: any) => e.status === 400 && e.field?.join(".") === "callbackUrl", callbackUrl);
    }
    assert.equal(serviceInput({ name: "Acme", callbackUrl: "https://3pl.example.com/hook" }, true, strict).callbackUrl, "https://3pl.example.com/hook");
    assert.equal(serviceInput({ callbackUrl: null }, false, strict).callbackUrl, null);
    assert.throws(() => serviceInput({ name: "  " }, true, strict), /name must be text/);
    assert.throws(() => serviceInput({ name: "!!!" }, true, strict), /letter or digit/);
    assert.throws(() => serviceInput({ name: "Acme", requiresShippingMethod: false }, true, strict), /requiresShippingMethod/);
    assert.throws(() => serviceInput({}, false, strict), /give name/);
    assert.throws(() => submitInput({ fulfillmentOrderLineItems: [] }), (e: any) => e.code === "FULFILLMENT_ORDER_NOT_SPLITTABLE");
  });
});

describe("fulfilment services and their requests, through the admin API and Admin GraphQL", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("ful_services"); });
  after(async () => { await w.done(); });

  const gql = async (query: string, variables: Json = {}) => {
    const res = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query, variables }),
    });
    const json = await res.json() as Json;
    assert.equal(res.status, 200, JSON.stringify(json));
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data as Json;
  };
  /** Puts stock of B at a location (level and ledger together), so a fulfilment order can be moved there. */
  const stock = async (locationId: string) => {
    await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50)", [w.shop.orgId, w.shop.B.id, locationId]);
    await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 50, 'seed')", [w.shop.orgId, w.shop.B.id, locationId]);
  };
  /** A new order whose one fulfilment order is moved to `locationId`. */
  const foAt = async (locationId: string) => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    let [fo] = (await w.ok("GET", `/orders/${order.number}/fulfillment-orders`, undefined)).fulfillmentOrders;
    // A move closes the original and opens the moved fulfilment order at the new location.
    if (fo.locationId !== locationId) fo = (await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: locationId })).movedFulfillmentOrder;
    assert.equal(fo.locationId, locationId);
    return { order, fo: (await w.ok("GET", `/fulfillment-orders/${fo.id}`, undefined)).fulfillmentOrder as Json };
  };

  let service: Json;
  test("create makes the service and its own location; a taken handle is a 409; read, update and the callback rule", async () => {
    const created = await w.ok("POST", "/fulfillment-services", { name: "Acme 3PL", callbackUrl: "https://3pl.example.com/fulfillment", inventoryManagement: true }, 201);
    service = created.fulfillmentService;
    assert.deepEqual([service.name, service.handle, service.callbackUrl, service.trackingSupport, service.inventoryManagement, service.fulfillmentOrdersOptIn, service.type, service.version],
      ["Acme 3PL", "acme-3pl", "https://3pl.example.com/fulfillment", true, true, true, "THIRD_PARTY", 1]);
    assert.match(service.admin_graphql_api_id, /^gid:\/\/shopify\/FulfillmentService\/\d+$/);
    // One service, one location: named as the service, taking online orders, and announced.
    const [location] = (await w.t.pool.query("select name, fulfills_online_orders, active from base.cm__locations where org_id = $1 and id = $2", [w.shop.orgId, service.locationId])).rows;
    assert.deepEqual(location, { name: "Acme 3PL", fulfills_online_orders: true, active: true });
    assert.ok((await w.events("locations/create")).some((p) => p.id === service.locationId));
    assert.equal(created.location.id, service.locationId);

    // The same handle again, even from a differently written name, is taken.
    const dup = await w.admin("POST", "/fulfillment-services", { name: "acme   3pl" });
    assert.equal(dup.status, 409, JSON.stringify(dup.json));
    // An unsafe callback URL is refused before anything is written.
    const before = (await w.t.pool.query("select count(*)::int n from base.cm__fulfillment_services where org_id = $1", [w.shop.orgId])).rows[0].n;
    for (const callbackUrl of ["http://3pl.example.com/x", "https://169.254.169.254/latest", "https://admin:pw@3pl.example.com/x", "https://localhost:8443/x"]) {
      assert.equal((await w.admin("POST", "/fulfillment-services", { name: `Bad ${callbackUrl}`, callbackUrl })).status, 400, callbackUrl);
      assert.equal((await w.admin("PATCH", `/fulfillment-services/${service.id}`, { callbackUrl })).status, 400, callbackUrl);
    }
    assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__fulfillment_services where org_id = $1", [w.shop.orgId])).rows[0].n, before);

    assert.deepEqual((await w.ok("GET", "/fulfillment-services", undefined)).fulfillmentServices.map((s: Json) => s.id), [service.id]);
    assert.equal((await w.ok("GET", `/fulfillment-services/${service.id}`, undefined)).fulfillmentService.handle, "acme-3pl");
    assert.equal((await w.admin("GET", `/fulfillment-services/${randomUUID()}`)).status, 404);

    // A rename renames the location (locations/update); the handle stays. A stale version is a 409.
    const renamed = (await w.ok("PATCH", `/fulfillment-services/${service.id}`, { name: "Acme Fulfilment", expectedVersion: 1 })).fulfillmentService;
    assert.deepEqual([renamed.name, renamed.handle, renamed.version], ["Acme Fulfilment", "acme-3pl", 2]);
    assert.equal((await w.t.pool.query("select name from base.cm__locations where id = $1", [service.locationId])).rows[0].name, "Acme Fulfilment");
    assert.ok((await w.events("locations/update")).some((p) => p.id === service.locationId && p.name === "Acme Fulfilment"));
    assert.equal((await w.admin("PATCH", `/fulfillment-services/${service.id}`, { trackingSupport: false, expectedVersion: 1 })).status, 409);
    service = renamed;
  });

  test("submit, accept; submit, reject, submit again: each step queues its webhook; a wrong step is a 409", async () => {
    await stock(service.locationId);
    const { order, fo } = await foAt(service.locationId);
    assert.equal(fo.requestStatus, "unsubmitted");
    const base = `/fulfillment-orders/${fo.id}/fulfillment-request`;

    // Nothing to accept or reject yet.
    assert.equal((await w.admin("POST", `${base}/accept`, {})).status, 409);
    assert.equal((await w.admin("POST", `${base}/reject`, {})).status, 409);

    const submitted = await w.ok("POST", base, { message: "Gift wrap please", notifyCustomer: true });
    assert.equal(submitted.submittedFulfillmentOrder.requestStatus, "submitted");
    assert.equal(submitted.submittedFulfillmentOrder.requestMessage, "Gift wrap please");
    assert.equal(submitted.originalFulfillmentOrder.requestStatus, "unsubmitted");
    const [hook] = (await w.events("fulfillment_orders/fulfillment_request_submitted")).filter((p) => p.submitted_fulfillment_order.order_id === Number(order.legacyId));
    assert.equal(hook.original_fulfillment_order.request_status, "unsubmitted");
    assert.equal(hook.submitted_fulfillment_order.request_status, "submitted");
    assert.deepEqual([hook.fulfillment_order_merchant_request.kind, hook.fulfillment_order_merchant_request.message, hook.fulfillment_order_merchant_request.request_options],
      ["FULFILLMENT_REQUEST", "Gift wrap please", { notify_customer: true }]);
    // Submitting twice is refused, and queues nothing more.
    assert.equal((await w.admin("POST", base, {})).status, 409);
    assert.equal((await w.events("fulfillment_orders/fulfillment_request_submitted")).filter((p) => p.submitted_fulfillment_order.order_id === Number(order.legacyId)).length, 1);

    const accepted = await w.ok("POST", `${base}/accept`, { message: "On it", estimatedShippedAt: "2026-12-08T17:00:00Z" });
    assert.equal(accepted.fulfillmentOrder.requestStatus, "accepted");
    const [acceptHook] = (await w.events("fulfillment_orders/fulfillment_request_accepted")).filter((p) => p.fulfillment_order.order_id === Number(order.legacyId));
    assert.deepEqual([acceptHook.fulfillment_order.request_status, acceptHook.message, acceptHook.estimated_shipped_at], ["accepted", "On it", "2026-12-08T17:00:00.000Z"]);
    for (const step of ["", "/accept", "/reject"]) assert.equal((await w.admin("POST", `${base}${step}`, {})).status, 409, step || "submit");

    // A second order: rejected, then submitted again.
    const second = await foAt(service.locationId);
    const again = `/fulfillment-orders/${second.fo.id}/fulfillment-request`;
    await w.ok("POST", again, {});
    assert.equal((await w.admin("POST", `${again}/reject`, { reason: "not a reason" })).status, 400);
    const rejected = await w.ok("POST", `${again}/reject`, { reason: "inventory_out_of_stock", message: "Out until Friday" });
    assert.equal(rejected.fulfillmentOrder.requestStatus, "rejected");
    const [rejectHook] = (await w.events("fulfillment_orders/fulfillment_request_rejected")).filter((p) => p.fulfillment_order.order_id === Number(second.order.legacyId));
    assert.deepEqual([rejectHook.fulfillment_order.request_status, rejectHook.reason, rejectHook.message], ["rejected", "INVENTORY_OUT_OF_STOCK", "Out until Friday"]);
    assert.equal((await w.ok("POST", again, { message: "Restocked" })).submittedFulfillmentOrder.requestStatus, "submitted");
    assert.equal((await w.ok("GET", `/fulfillment-orders/${second.fo.id}`, undefined)).fulfillmentOrder.requestMessage, "Restocked");
    assert.deepEqual(await w.violations(), []);
  });

  test("a fulfilment order at an ordinary location, or at a service that opted out, takes no request (422)", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const [fo] = (await w.ok("GET", `/orders/${order.number}/fulfillment-orders`, undefined)).fulfillmentOrders;
    const res = await w.admin("POST", `/fulfillment-orders/${fo.id}/fulfillment-request`, {});
    assert.equal(res.status, 422, JSON.stringify(res.json));
    assert.equal((await w.admin("POST", `/fulfillment-orders/${randomUUID()}/fulfillment-request`, {})).status, 404);

    const optedOut = (await w.ok("POST", "/fulfillment-services", { name: "Opted Out 3PL", fulfillmentOrdersOptIn: false }, 201)).fulfillmentService;
    await stock(optedOut.locationId);
    const there = await foAt(optedOut.locationId);
    assert.equal((await w.admin("POST", `/fulfillment-orders/${there.fo.id}/fulfillment-request`, {})).status, 422);
  });

  test("Admin GraphQL: fulfillmentServiceCreate, the three request mutations and FulfillmentOrder.requestStatus", async () => {
    const made = await gql(`mutation($name: String!, $url: URL) { fulfillmentServiceCreate(name: $name, callbackUrl: $url, trackingSupport: true) {
      fulfillmentService { id serviceName handle callbackUrl trackingSupport fulfillmentOrdersOptIn type location { id name } } userErrors { field message code } } }`,
      { name: "Graph Logistics", url: "https://graph.example.com/callback" });
    const svc = made.fulfillmentServiceCreate.fulfillmentService;
    assert.deepEqual(made.fulfillmentServiceCreate.userErrors, []);
    assert.deepEqual([svc.serviceName, svc.handle, svc.callbackUrl, svc.trackingSupport, svc.fulfillmentOrdersOptIn, svc.type, svc.location.name],
      ["Graph Logistics", "graph-logistics", "https://graph.example.com/callback", true, true, "THIRD_PARTY", "Graph Logistics"]);
    assert.match(svc.id, /^gid:\/\/shopify\/FulfillmentService\/\d+$/);

    const bad = await gql(`mutation { fulfillmentServiceCreate(name: "Unsafe", callbackUrl: "https://10.1.2.3/x") { fulfillmentService { id } userErrors { field message } } }`);
    assert.equal(bad.fulfillmentServiceCreate.fulfillmentService, null);
    assert.equal(bad.fulfillmentServiceCreate.userErrors.length, 1);
    const taken = await gql(`mutation { fulfillmentServiceCreate(name: "graph logistics") { fulfillmentService { id } userErrors { field message } } }`);
    assert.equal(taken.fulfillmentServiceCreate.userErrors.length, 1);

    const [row] = (await withOrg(w.shop.orgId, () => readServices(w.db, w.shop.orgId))).filter((r) => r.handle === "graph-logistics");
    await stock(row.locationId);
    const { order, fo } = await foAt(row.locationId);
    const foGid = fo.admin_graphql_api_id as string;
    const orderGid = `gid://shopify/Order/${(await w.t.pool.query("select legacy_id::text id from base.cm__orders where id = $1", [order.id])).rows[0].id}`;
    const status = async () => (await gql(`query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 10) { nodes { id requestStatus } } } }`, { id: orderGid }))
      .order.fulfillmentOrders.nodes.find((n: Json) => n.id === foGid)?.requestStatus;
    assert.equal(await status(), "UNSUBMITTED");

    const sub = await gql(`mutation($id: ID!) { fulfillmentOrderSubmitFulfillmentRequest(id: $id, message: "Fragile", notifyCustomer: false) {
      originalFulfillmentOrder { id } submittedFulfillmentOrder { id requestStatus } unsubmittedFulfillmentOrder { id } userErrors { field message code } } }`, { id: foGid });
    assert.deepEqual(sub.fulfillmentOrderSubmitFulfillmentRequest.userErrors, []);
    assert.equal(sub.fulfillmentOrderSubmitFulfillmentRequest.submittedFulfillmentOrder.requestStatus, "SUBMITTED");
    assert.equal(sub.fulfillmentOrderSubmitFulfillmentRequest.unsubmittedFulfillmentOrder, null);

    const rej = await gql(`mutation($id: ID!) { fulfillmentOrderRejectFulfillmentRequest(id: $id, reason: INCORRECT_ADDRESS, message: "No such street") {
      fulfillmentOrder { requestStatus } userErrors { field message } } }`, { id: foGid });
    assert.equal(rej.fulfillmentOrderRejectFulfillmentRequest.fulfillmentOrder.requestStatus, "REJECTED");
    // Accepting a rejected request is a user error, not a crash.
    const wrong = await gql(`mutation($id: ID!) { fulfillmentOrderAcceptFulfillmentRequest(id: $id) { fulfillmentOrder { id } userErrors { field message } } }`, { id: foGid });
    assert.equal(wrong.fulfillmentOrderAcceptFulfillmentRequest.fulfillmentOrder, null);
    assert.equal(wrong.fulfillmentOrderAcceptFulfillmentRequest.userErrors.length, 1);
    // A partial rejection is not supported here.
    const partial = await gql(`mutation($id: ID!) { fulfillmentOrderRejectFulfillmentRequest(id: $id, lineItems: [{ fulfillmentOrderLineItemId: "gid://shopify/FulfillmentOrderLineItem/1", message: "one only" }]) {
      fulfillmentOrder { id } userErrors { code } } }`, { id: foGid });
    assert.equal(partial.fulfillmentOrderRejectFulfillmentRequest.userErrors[0].code, "FULFILLMENT_ORDER_NOT_SPLITTABLE");

    await gql(`mutation($id: ID!) { fulfillmentOrderSubmitFulfillmentRequest(id: $id) { userErrors { message } } }`, { id: foGid });
    const acc = await gql(`mutation($id: ID!) { fulfillmentOrderAcceptFulfillmentRequest(id: $id, message: "Packed", estimatedShippedAt: "2026-12-09T10:00:00Z") {
      fulfillmentOrder { requestStatus } userErrors { field message } } }`, { id: foGid });
    assert.deepEqual(acc.fulfillmentOrderAcceptFulfillmentRequest, { fulfillmentOrder: { requestStatus: "ACCEPTED" }, userErrors: [] });
    assert.equal(await status(), "ACCEPTED");
  });

  test("delete deactivates the service's location; open work there blocks it", async () => {
    const blocked = await w.admin("DELETE", `/fulfillment-services/${service.id}`, {});
    assert.ok(blocked.status >= 400 && blocked.status < 500, JSON.stringify(blocked.json));
    assert.equal((await w.t.pool.query("select count(*)::int n from base.cm__fulfillment_services where id = $1", [service.id])).rows[0].n, 1);

    const idle = (await w.ok("POST", "/fulfillment-services", { name: "Short Lived" }, 201)).fulfillmentService;
    const gone = await w.ok("DELETE", `/fulfillment-services/${idle.id}`, {});
    assert.deepEqual([gone.deletedId, gone.locationId], [idle.id, idle.locationId]);
    assert.equal((await w.t.pool.query("select active from base.cm__locations where id = $1", [idle.locationId])).rows[0].active, false);
    assert.ok((await w.events("locations/deactivate")).some((p) => p.id === idle.locationId));
    assert.equal((await w.admin("GET", `/fulfillment-services/${idle.id}`)).status, 404);
    // The handle is free again.
    await w.ok("POST", "/fulfillment-services", { name: "Short Lived" }, 201);
  });
});

describe("GATE-SHIPPING-S2B R2: callback URL privacy, app ownership and request_status invariants", () => {
  let w: OrderWorld;
  let ownerKeyId = "";
  type App = { id: string; token: string };
  let appA: App;
  let appB: App;
  let agentKey = "";
  const CANARY = "secret-canary";
  const APP_SCOPES = ["write_fulfillments", "read_fulfillments", "write_assigned_fulfillment_orders", "read_assigned_fulfillment_orders", "read_orders"];

  const gql = async (token: string, query: string, variables: Json = {}) => {
    const res = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token }, body: JSON.stringify({ query, variables }),
    });
    const json = await res.json() as Json;
    assert.equal(res.status, 200, JSON.stringify(json));
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data as Json;
  };
  const install = (title: string): Promise<App> => withTx(w.t.db, async (tx) => {
    const made = await createShopApp(tx, w.shop.orgId, { title, kind: "custom", scopes: APP_SCOPES }, "test");
    const { token } = await installApp(tx, w.shop.orgId, made.id, APP_SCOPES, { display: "Owner", keyId: ownerKeyId }, { merge: false });
    return { id: made.id, token: token!.token };
  });
  const stock = async (locationId: string) => {
    await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50) on conflict do nothing", [w.shop.orgId, w.shop.B.id, locationId]);
    await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 50, 'seed')", [w.shop.orgId, w.shop.B.id, locationId]);
  };
  const foAt = async (locationId: string) => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    let [fo] = (await w.ok("GET", `/orders/${order.number}/fulfillment-orders`, undefined)).fulfillmentOrders;
    if (fo.locationId !== locationId) fo = (await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: locationId })).movedFulfillmentOrder;
    return { order, fo: (await w.ok("GET", `/fulfillment-orders/${fo.id}`, undefined)).fulfillmentOrder as Json };
  };
  const requestStatus = async (foId: string) => (await w.t.pool.query("select status, request_status from base.cm__fulfillment_orders where id = $1", [foId])).rows[0] as { status: string; request_status: string };
  const ACCEPT = `mutation($id: ID!) { fulfillmentOrderAcceptFulfillmentRequest(id: $id, message: "ok") { fulfillmentOrder { id } userErrors { field message code } } }`;
  const REJECT = `mutation($id: ID!) { fulfillmentOrderRejectFulfillmentRequest(id: $id, reason: OTHER, message: "no") { fulfillmentOrder { id } userErrors { field message code } } }`;
  const govCount = async () => (await w.t.pool.query("select count(*)::int n from base.cm__gov_requests where org_id = $1", [w.shop.orgId])).rows[0].n as number;

  let shopService: Json;
  let appService: { id: string; locationId: string };
  before(async () => {
    w = await orderWorld("ful_services_r2");
    ownerKeyId = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Olive Owner" })).id;
    const staff = await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam Staff" });
    agentKey = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "agent", display: "Ops Agent", onBehalfOf: staff.id })).key;
    appA = await install("3PL App A");
    appB = await install("3PL App B");
    // The shop lets its apps register services without a person (level 2), as it would for a 3PL it trusts.
    await w.t.pool.query("insert into base.cm__gov_policy (org_id, rules) values ($1, $2)", [w.shop.orgId, { "cm.fulfillment_service.create": { level: 2 } }]);
    shopService = (await w.ok("POST", "/fulfillment-services", { name: "Shop Own 3PL", callbackUrl: `https://3pl.example.com/hook?token=${CANARY}` }, 201)).fulfillmentService;
    await stock(shopService.locationId);
  });
  after(async () => { await w.done(); });

  test("M1: an agent without customer_pii never reads a service's callback URL: list, one, or a governed request's params", async () => {
    // The owner (a person) reads it.
    assert.equal((await w.ok("GET", `/fulfillment-services/${shopService.id}`, undefined)).fulfillmentService.callbackUrl, `https://3pl.example.com/hook?token=${CANARY}`);
    const list = await w.admin("GET", "/fulfillment-services", undefined, agentKey);
    assert.equal(list.status, 200, JSON.stringify(list.json));
    assert.ok(list.json.fulfillmentServices.length >= 1);
    assert.ok(list.json.fulfillmentServices.every((s: Json) => s.callbackUrl === null));
    assert.ok(!JSON.stringify(list.json).includes(CANARY));
    const one = await w.admin("GET", `/fulfillment-services/${shopService.id}`, undefined, agentKey);
    assert.equal(one.status, 200);
    assert.equal(one.json.fulfillmentService.callbackUrl, null);
    assert.equal(one.json.fulfillmentService.name, "Shop Own 3PL");
    assert.ok(!JSON.stringify(one.json).includes(CANARY));

    // The agent's own create and update wait for a person; neither the approval list nor the request shows the URL it sent.
    const ask = async (method: string, path: string, body: Json) => {
      const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, {
        method, headers: { authorization: `Bearer ${agentKey}`, "content-type": "application/json", "x-archway-approval": "required" }, body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() as Json };
    };
    const asked = await ask("POST", "/fulfillment-services", { name: "Agent 3PL", callbackUrl: `https://agent.example.com/hook?token=${CANARY}` });
    assert.equal(asked.status, 202, JSON.stringify(asked.json));
    const patched = await ask("PATCH", `/fulfillment-services/${shopService.id}`, { callbackUrl: `https://agent.example.com/new?token=${CANARY}` });
    assert.equal(patched.status, 202, JSON.stringify(patched.json));
    for (const id of [asked.json.requestId, patched.json.requestId]) {
      const seen = await w.admin("GET", `/approvals/${id}`, undefined, agentKey);
      assert.equal(seen.status, 200, JSON.stringify(seen.json));
      assert.ok(!JSON.stringify(seen.json).includes(CANARY), JSON.stringify(seen.json));
    }
    const approvals = await w.admin("GET", "/approvals", undefined, agentKey);
    assert.equal(approvals.status, 200);
    assert.ok(!JSON.stringify(approvals.json).includes(CANARY));
    // The owner still sees what was asked.
    assert.ok(JSON.stringify((await w.admin("GET", `/approvals/${asked.json.requestId}`)).json).includes(CANARY));
  });

  test("M3: a service an app registers is that app's; another app cannot accept or reject its requests, the app and a person can", async () => {
    const made = await gql(appA.token, `mutation { fulfillmentServiceCreate(name: "App A Logistics", callbackUrl: "https://a.example.com/cb?token=${CANARY}") { fulfillmentService { id serviceName callbackUrl } userErrors { field message code } } }`);
    assert.deepEqual(made.fulfillmentServiceCreate.userErrors, []);
    // M1 on Admin GraphQL: an app without customer_pii (no read_customers) reads the service but not its callback URL.
    assert.deepEqual([made.fulfillmentServiceCreate.fulfillmentService.serviceName, made.fulfillmentServiceCreate.fulfillmentService.callbackUrl], ["App A Logistics", null]);
    const [row] = (await w.t.pool.query("select id, location_id, app_id from base.cm__fulfillment_services where org_id = $1 and handle = 'app-a-logistics'", [w.shop.orgId])).rows;
    assert.equal(row.app_id, appA.id);
    appService = { id: row.id, locationId: row.location_id };
    // A person's service records no app.
    assert.equal((await w.t.pool.query("select app_id from base.cm__fulfillment_services where id = $1", [shopService.id])).rows[0].app_id, null);
    await stock(appService.locationId);

    const { fo } = await foAt(appService.locationId);
    const foGid = fo.admin_graphql_api_id as string;
    await w.ok("POST", `/fulfillment-orders/${fo.id}/fulfillment-request`, { message: "please" });

    // App B, with write_assigned_fulfillment_orders, is refused before anything is stored.
    const before = await govCount();
    for (const mutation of [ACCEPT, REJECT]) {
      const out = await gql(appB.token, mutation, { id: foGid });
      const payload = out.fulfillmentOrderAcceptFulfillmentRequest ?? out.fulfillmentOrderRejectFulfillmentRequest;
      assert.equal(payload.fulfillmentOrder, null);
      assert.deepEqual(payload.userErrors.map((e: Json) => e.code), ["INVALID_FULFILLMENT_ORDER"]);
    }
    assert.equal(await govCount(), before);
    assert.equal((await requestStatus(fo.id)).request_status, "submitted");
    // The action refuses it too, under the fulfilment order's lock (an approved request replayed later, or a REST call).
    await assert.rejects(withTx(w.db, (tx) => acceptFulfillmentRequest(tx, w.shop.orgId, fo.id, acceptInput({}), new Date(), appB.id), { orgId: w.shop.orgId }), { status: 403, code: "INVALID_FULFILLMENT_ORDER" });
    await assert.rejects(withTx(w.db, (tx) => rejectFulfillmentRequest(tx, w.shop.orgId, fo.id, rejectInput({}), new Date(), appB.id), { orgId: w.shop.orgId }), { status: 403, code: "INVALID_FULFILLMENT_ORDER" });
    assert.equal((await requestStatus(fo.id)).request_status, "submitted");

    // App A rejects its own, the merchant submits again, App A accepts.
    const rejected = await gql(appA.token, REJECT, { id: foGid });
    assert.deepEqual(rejected.fulfillmentOrderRejectFulfillmentRequest.userErrors, []);
    assert.equal((await requestStatus(fo.id)).request_status, "rejected");
    await w.ok("POST", `/fulfillment-orders/${fo.id}/fulfillment-request`, {});
    const accepted = await gql(appA.token, ACCEPT, { id: foGid });
    assert.deepEqual(accepted.fulfillmentOrderAcceptFulfillmentRequest.userErrors, []);
    assert.equal((await requestStatus(fo.id)).request_status, "accepted");

    // A person may answer for any service, App A's included.
    const second = await foAt(appService.locationId);
    await w.ok("POST", `/fulfillment-orders/${second.fo.id}/fulfillment-request`, {});
    await w.ok("POST", `/fulfillment-orders/${second.fo.id}/fulfillment-request/accept`, {});
    assert.equal((await requestStatus(second.fo.id)).request_status, "accepted");

    // No app answers for the shop's own service, App A included.
    const shops = await foAt(shopService.locationId);
    await w.ok("POST", `/fulfillment-orders/${shops.fo.id}/fulfillment-request`, {});
    const refused = await gql(appA.token, ACCEPT, { id: shops.fo.admin_graphql_api_id });
    assert.deepEqual(refused.fulfillmentOrderAcceptFulfillmentRequest.userErrors.map((e: Json) => e.code), ["INVALID_FULFILLMENT_ORDER"]);
    await assert.rejects(withTx(w.db, (tx) => acceptFulfillmentRequest(tx, w.shop.orgId, shops.fo.id, acceptInput({}), new Date(), appA.id), { orgId: w.shop.orgId }), { status: 403 });
    assert.equal((await requestStatus(shops.fo.id)).request_status, "submitted");
    await w.ok("POST", `/fulfillment-orders/${shops.fo.id}/fulfillment-request/reject`, {});

    // Nor does App B change or remove App A's service.
    await assert.rejects(withTx(w.db, (tx) => updateFulfillmentService(tx, w.shop.orgId, appService.id, null, { name: "Hijacked" }, new Date(), appB.id), { orgId: w.shop.orgId }), { status: 403 });
    await assert.rejects(withTx(w.db, (tx) => deleteFulfillmentService(tx, w.shop.orgId, appService.id, {}, "B", appB.id), { orgId: w.shop.orgId }), { status: 403 });
    assert.deepEqual(await w.violations(), []);
  });

  test("M4: a submitted fulfilment order is neither moved nor fulfilled by hand; an accepted one is fulfilled but not moved; closing closes its request", async () => {
    const { order, fo } = await foAt(shopService.locationId);
    const base = `/fulfillment-orders/${fo.id}/fulfillment-request`;
    await w.ok("POST", base, {});
    // Submitted: no move, no manual fulfilment.
    const moved = await w.admin("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: w.shop.locationId });
    assert.equal(moved.status, 409, JSON.stringify(moved.json));
    const fulfilled = await w.admin("POST", `/orders/${order.number}/fulfillments`, { fulfillmentOrderId: fo.id });
    assert.equal(fulfilled.status, 409, JSON.stringify(fulfilled.json));
    assert.match(JSON.stringify(fulfilled.json), /submitted to its fulfilment service/);
    // Accepted: still no move, but the service (or the shop for it) records the fulfilment.
    await w.ok("POST", `${base}/accept`, {});
    assert.equal((await w.admin("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: w.shop.locationId })).status, 409);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { fulfillmentOrderId: fo.id }, 201);
    // The fulfilment order closed, and its request with it; a closed one is not accepted or rejected again.
    assert.deepEqual(await requestStatus(fo.id), { status: "closed", request_status: "closed" });
    for (const step of ["/accept", "/reject"]) {
      const res = await w.admin("POST", `${base}${step}`, {});
      assert.equal(res.status, 409, JSON.stringify(res.json));
    }

    // A rejected request lets the fulfilment order be fulfilled by hand, and an unsubmitted one is untouched by closing.
    const rejected = await foAt(shopService.locationId);
    await w.ok("POST", `/fulfillment-orders/${rejected.fo.id}/fulfillment-request`, {});
    await w.ok("POST", `/fulfillment-orders/${rejected.fo.id}/fulfillment-request/reject`, {});
    await w.ok("POST", `/orders/${rejected.order.number}/fulfillments`, { fulfillmentOrderId: rejected.fo.id }, 201);
    assert.deepEqual(await requestStatus(rejected.fo.id), { status: "closed", request_status: "closed" });
    const plain = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const [plainFo] = (await w.ok("GET", `/orders/${plain.number}/fulfillment-orders`, undefined)).fulfillmentOrders;
    await w.ok("POST", `/orders/${plain.number}/fulfillments`, { fulfillmentOrderId: plainFo.id }, 201);
    assert.deepEqual(await requestStatus(plainFo.id), { status: "closed", request_status: "unsubmitted" });

    // Cancelling the order cancels a submitted fulfilment order and closes its request; it is then neither accepted nor rejected.
    const cancelled = await foAt(shopService.locationId);
    const cbase = `/fulfillment-orders/${cancelled.fo.id}/fulfillment-request`;
    await w.ok("POST", cbase, {});
    await w.ok("POST", `/orders/${cancelled.order.number}/cancel`, { reason: "customer", restock: true });
    assert.deepEqual(await requestStatus(cancelled.fo.id), { status: "cancelled", request_status: "closed" });
    for (const step of ["/accept", "/reject", ""]) {
      const res = await w.admin("POST", `${cbase}${step}`, {});
      assert.equal(res.status, 409, `${step || "submit"} ${JSON.stringify(res.json)}`);
    }
    assert.deepEqual(await w.violations(), []);
  });

  test("M4: accept and reject need an open fulfilment order (on hold: 409)", async () => {
    const { fo } = await foAt(shopService.locationId);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/fulfillment-request`, {});
    await w.ok("POST", `/fulfillment-orders/${fo.id}/hold`, { reason: "OTHER", reasonNotes: "wait" });
    for (const step of ["accept", "reject"]) {
      const res = await w.admin("POST", `/fulfillment-orders/${fo.id}/fulfillment-request/${step}`, {});
      assert.equal(res.status, 409, JSON.stringify(res.json));
      assert.equal(res.json.code ?? res.json.userErrors?.[0]?.code ?? "INVALID_FULFILLMENT_ORDER", "INVALID_FULFILLMENT_ORDER");
    }
    assert.equal((await requestStatus(fo.id)).request_status, "submitted");
  });
});

test("forced RLS: a shop bound as itself never sees, changes or removes another shop's service", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "ful_services_rls");
  const [a, b] = [randomUUID(), randomUUID()];
  await seedShop(admin.db, { orgId: a });
  await seedShop(admin.db, { orgId: b });
  const now = new Date();
  const made = await withTx(admin.db, (tx) => createFulfillmentService(tx, a, { name: "Shared Name" }, now));

  await withTx(app.db, async (tx) => {
    assert.deepEqual(await readServices(tx, b), []);
    assert.deepEqual(await readServices(tx, b, made.fulfillmentService.id), []);
    // Naming A's org in the statement finds nothing while B is bound.
    assert.deepEqual((await tx.execute(sql`select id from base.cm__fulfillment_services where org_id = ${a}`)).rows, []);
    assert.equal((await tx.execute(sql`update base.cm__fulfillment_services set name = 'Stolen' where org_id = ${a}`)).rowCount, 0);
    assert.equal((await tx.execute(sql`delete from base.cm__fulfillment_services where org_id = ${a}`)).rowCount, 0);
  }, { orgId: b });
  await withTx(app.db, (tx) => assert.rejects(updateFulfillmentService(tx, b, made.fulfillmentService.id, null, { name: "Stolen" }, now), { status: 404 }), { orgId: b });
  await withTx(app.db, (tx) => assert.rejects(deleteFulfillmentService(tx, b, made.fulfillmentService.id, {}), { status: 404 }), { orgId: b });
  // B may use the same name (handles are unique per shop), and A's row is untouched.
  await withTx(app.db, (tx) => createFulfillmentService(tx, b, { name: "Shared Name" }, now), { orgId: b });
  // A row written for A while B is bound is refused by the policy.
  await assert.rejects(withTx(app.db, (tx) => tx.execute(sql`insert into base.cm__fulfillment_services (org_id, id, legacy_id, location_id, name, handle)
    values (${a}, ${randomUUID()}, 999999, ${made.location.id}, 'Smuggled', 'smuggled')`), { orgId: b }));
  const rows = (await admin.pool.query("select org_id, name from base.cm__fulfillment_services order by org_id")).rows;
  assert.deepEqual(rows.map((r) => r.name).sort(), ["Shared Name", "Shared Name"]);
  assert.equal(rows.filter((r) => r.org_id === a).length, 1);
});

test("db/0830 replays cleanly and its constraints hold", async (t) => {
  const { admin } = await restrictedTestDatabase(t, "ful_services_mig");
  const migration = readFileSync(new URL("../../db/0830_fulfillment_services.sql", import.meta.url), "utf8");
  await admin.pool.query(migration);
  await admin.pool.query(migration);
  const [table] = (await admin.pool.query(`select relrowsecurity, relforcerowsecurity from pg_class where oid = 'base.cm__fulfillment_services'::regclass`)).rows;
  assert.deepEqual(table, { relrowsecurity: true, relforcerowsecurity: true });
  assert.deepEqual((await admin.pool.query(`select policyname from pg_policies where schemaname = 'base' and tablename = 'cm__fulfillment_services'`)).rows.map((r) => r.policyname), ["tenant_org"]);
  const uniques = (await admin.pool.query(`select pg_get_constraintdef(oid) def from pg_constraint where conrelid = 'base.cm__fulfillment_services'::regclass and contype in ('u', 'p') order by 1`)).rows.map((r) => r.def);
  for (const key of ["(org_id, handle)", "(org_id, legacy_id)", "(org_id, location_id)"]) assert.ok(uniques.some((d) => d.includes(key)), key);
  // db/0807's convention: the owning app, org-scoped, cleared (not deleted) with the app.
  const [appFk] = (await admin.pool.query(`select pg_get_constraintdef(oid) def, convalidated from pg_constraint where conrelid = 'base.cm__fulfillment_services'::regclass and conname = 'cm__fulfillment_services_app_fk'`)).rows;
  assert.match(appFk.def, /FOREIGN KEY \(org_id, app_id\) REFERENCES base\.cm__apps\(org_id, id\) ON DELETE SET NULL \(app_id\)/);
  assert.equal(appFk.convalidated, true);
  assert.equal((await admin.pool.query(`select 1 from pg_indexes where schemaname = 'base' and indexname = 'cm__fulfillment_services_org_app_idx'`)).rowCount, 1);
  const checks = (await admin.pool.query(`select conname, convalidated from pg_constraint where conrelid = 'base.cm__fulfillment_orders'::regclass and conname like '%request_%'`)).rows;
  assert.ok(checks.length >= 2 && checks.every((c) => c.convalidated), JSON.stringify(checks));
  const [column] = (await admin.pool.query(`select column_default from information_schema.columns where table_schema = 'base' and table_name = 'cm__fulfillment_orders' and column_name = 'request_status'`)).rows;
  assert.match(column.column_default, /unsubmitted/);

  const org = randomUUID();
  await seedShop(admin.db, { orgId: org });
  const location = (await admin.pool.query("select id from base.cm__locations where org_id = $1 limit 1", [org])).rows[0].id;
  const insert = (handle: string, extra = "") => admin.pool.query(`insert into base.cm__fulfillment_services (org_id, id, legacy_id, location_id, name, handle${extra ? ", callback_url" : ""})
    values ($1, gen_random_uuid(), (random() * 1e9)::bigint, $2, 'X', $3${extra ? ", $4" : ""})`, extra ? [org, location, handle, extra] : [org, location, handle]);
  await assert.rejects(insert("Not A Slug"), /check/i);
  await assert.rejects(insert("ok-handle", "ftp://3pl.example.com"), /check/i);
  await insert("ok-handle", "https://3pl.example.com/hook");
  await assert.rejects(insert("ok-handle"), /unique|duplicate/i);
  const [requestCheck] = (await admin.pool.query(`select pg_get_constraintdef(oid) def from pg_constraint where conrelid = 'base.cm__fulfillment_orders'::regclass and conname like '%request_status%'`)).rows;
  for (const value of ["unsubmitted", "submitted", "accepted", "rejected", "cancellation_requested", "cancellation_accepted", "cancellation_rejected", "closed"]) assert.ok(requestCheck.def.includes(`'${value}'`), value);
});
