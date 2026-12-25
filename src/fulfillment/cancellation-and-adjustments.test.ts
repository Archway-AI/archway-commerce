// T2 fulfilment depth: a 3PL's cancellation requests, fulfillmentOrderClose, the Admin GraphQL reads and writes of a fulfilment service, the
// `fulfillment_orders/*` webhook scope an OAuth app needs (db/0830), and the carrier's postage adjustments on a label (db/0896).
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { API_VERSION } from "../http/api-version.ts";
import { withTx } from "../db/client.ts";
import { createApp as createShopApp, installApp } from "../apps/store.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { Json, OrderWorld } from "../orders/test-support.ts";
import { acceptCancellationRequest, messageInput, submitCancellationRequest } from "./services.ts";
import { supportedActions } from "./orders.ts";
import { topicAlso, topicNeeds } from "../apps/scopes.ts";
import { shippingAccounts, shippingLabelLedger, shippingLabels } from "../db/schema.ts";
import type { ShippingAccount } from "./label-ledger.ts";
import { platformShopRoutes } from "../shop/platform.ts";
import { shippingWebhookRoutes } from "../webhooks/shipping.ts";
import { parseEasyPostAdjustment } from "./adapters/easypost-tracking.ts";
import { platformFee, recordCarrierAdjustment, recordPurchase } from "./label-ledger.ts";
import { ADMIN_TOKEN } from "../orders/test-support.ts";

describe("3PL cancellation requests, close, and the Admin GraphQL service reads", () => {
  let w: OrderWorld;
  let ownerKeyId = "";
  type App = { id: string; token: string };
  let appA: App;
  let appB: App;
  let readOnly: App;
  const FULL = ["write_fulfillments", "read_fulfillments", "read_locations", "write_assigned_fulfillment_orders", "read_assigned_fulfillment_orders", "read_orders", "read_customers"];

  const gql = async (token: string, query: string, variables: Json = {}) => {
    const res = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token }, body: JSON.stringify({ query, variables }),
    });
    const json = await res.json() as Json;
    assert.equal(res.status, 200, JSON.stringify(json));
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    return json.data as Json;
  };
  const install = (title: string, scopes: string[]): Promise<App> => withTx(w.t.db, async (tx) => {
    const made = await createShopApp(tx, w.shop.orgId, { title, kind: "custom", scopes }, "test");
    const { token } = await installApp(tx, w.shop.orgId, made.id, scopes, { display: "Owner", keyId: ownerKeyId }, { merge: false });
    return { id: made.id, token: token!.token };
  });
  const stock = async (locationId: string) => {
    await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50) on conflict do nothing", [w.shop.orgId, w.shop.B.id, locationId]);
    await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 50, 'seed')", [w.shop.orgId, w.shop.B.id, locationId]);
  };
  const foAt = async (locationId: string, quantity = 1) => {
    const order = await w.place([{ variant: w.shop.B, quantity }]);
    let [fo] = (await w.ok("GET", `/orders/${order.number}/fulfillment-orders`, undefined)).fulfillmentOrders;
    if (fo.locationId !== locationId) fo = (await w.ok("POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: locationId })).movedFulfillmentOrder;
    return { order, fo: (await w.ok("GET", `/fulfillment-orders/${fo.id}`, undefined)).fulfillmentOrder as Json };
  };
  const state = async (foId: string) => (await w.t.pool.query("select status, request_status from base.cm__fulfillment_orders where id = $1", [foId])).rows[0] as { status: string; request_status: string };
  const sent = async (topic: string, foId: string) => (await w.events(topic)).filter((p) => String(p.fulfillment_order?.id) === String(foId) || p.fulfillment_order?.admin_graphql_api_id === foId);
  const mutation = (field: string) => `mutation($id: ID!, $message: String) { ${field}(id: $id, message: $message) { fulfillmentOrder { id status requestStatus } userErrors { field message code } } }`;

  let service: { id: string; locationId: string; gid: string };
  before(async () => {
    w = await orderWorld("t2_cancel", { events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, inline: false } });
    ownerKeyId = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Olive Owner" })).id;
    appA = await install("3PL A", FULL);
    appB = await install("3PL B", FULL);
    readOnly = await install("Reader", ["read_assigned_fulfillment_orders", "read_fulfillments", "read_orders", "read_customers"]);
    // The shop lets its apps register, change and remove their services without a person (level 2), as it would for a 3PL it trusts.
    await w.t.pool.query("insert into base.cm__gov_policy (org_id, rules) values ($1, $2)", [w.shop.orgId,
      { "cm.fulfillment_service.create": { level: 2 }, "cm.fulfillment_service.update": { level: 2 }, "cm.fulfillment_service.delete": { level: 2 } }]);
    const made = await gql(appA.token, `mutation { fulfillmentServiceCreate(name: "Cancel Logistics") { fulfillmentService { id } userErrors { message } } }`);
    assert.deepEqual(made.fulfillmentServiceCreate.userErrors, []);
    const [row] = (await w.t.pool.query("select id, location_id from base.cm__fulfillment_services where org_id = $1 and handle = 'cancel-logistics'", [w.shop.orgId])).rows;
    service = { id: row.id, locationId: row.location_id, gid: made.fulfillmentServiceCreate.fulfillmentService.id };
    await stock(service.locationId);
  });
  after(async () => { await w.done(); });

  test("pure rules: a requested or rejected cancellation pins the fulfilment order; an accepted one lets it move", () => {
    assert.deepEqual(supportedActions("open", "accepted"), ["create_fulfillment", "hold"]);
    assert.deepEqual(supportedActions("open", "cancellation_requested"), ["hold"]);
    assert.deepEqual(supportedActions("open", "cancellation_rejected"), ["create_fulfillment", "hold"]);
    assert.deepEqual(supportedActions("open", "cancellation_accepted"), ["create_fulfillment", "hold", "move"]);
    assert.deepEqual(messageInput({ message: "stop" }), { message: "stop" });
    assert.deepEqual(messageInput(undefined), { message: null });
    assert.throws(() => messageInput({ message: 5 }));
  });

  test("submit -> accept -> cancellation request -> accept: the fulfilment order is pinned while it waits, then moves again; each step queues its webhook", async () => {
    const { order, fo } = await foAt(service.locationId);
    const base = `/fulfillment-orders/${fo.id}`;
    // A cancellation needs an accepted request.
    for (const step of ["", "/accept", "/reject"]) assert.equal((await w.admin("POST", `${base}/cancellation-request${step}`, {})).status, 409, `unsubmitted ${step}`);
    await w.ok("POST", `${base}/fulfillment-request`, {});
    assert.equal((await w.admin("POST", `${base}/cancellation-request`, {})).status, 409, "submitted, not accepted");
    assert.deepEqual((await gql(appA.token, `mutation($id: ID!) { fulfillmentOrderAcceptFulfillmentRequest(id: $id) { userErrors { message } } }`, { id: fo.admin_graphql_api_id })).fulfillmentOrderAcceptFulfillmentRequest.userErrors, []);

    const asked = await w.ok("POST", `${base}/cancellation-request`, { message: "Customer changed their mind" });
    assert.equal(asked.fulfillmentOrder.requestStatus, "cancellation_requested");
    assert.equal(asked.fulfillmentOrder.requestMessage, "Customer changed their mind");
    assert.ok(!asked.fulfillmentOrder.supportedActions.includes("move"));
    assert.ok(!asked.fulfillmentOrder.supportedActions.includes("create_fulfillment"));
    const [hook] = await sent("fulfillment_orders/cancellation_request_submitted", fo.admin_graphql_api_id);
    assert.deepEqual([hook.fulfillment_order.request_status, hook.fulfillment_order_merchant_request.kind, hook.fulfillment_order_merchant_request.message],
      ["cancellation_requested", "CANCELLATION_REQUEST", "Customer changed their mind"]);
    // Asking twice is refused and queues nothing more; the order is pinned: no move, no manual fulfilment.
    assert.equal((await w.admin("POST", `${base}/cancellation-request`, {})).status, 409);
    assert.equal((await sent("fulfillment_orders/cancellation_request_submitted", fo.admin_graphql_api_id)).length, 1);
    assert.equal((await w.admin("POST", `${base}/move`, { newLocationId: w.shop.locationId })).status, 409);
    const blocked = await w.admin("POST", `/orders/${order.number}/fulfillments`, { fulfillmentOrderId: fo.id });
    assert.equal(blocked.status, 409, JSON.stringify(blocked.json));
    assert.match(JSON.stringify(blocked.json), /cancellation of the fulfilment order is requested/);

    // Another app cannot answer; App A, the service's own, can.
    const refused = await gql(appB.token, mutation("fulfillmentOrderAcceptCancellationRequest"), { id: fo.admin_graphql_api_id });
    assert.deepEqual(refused.fulfillmentOrderAcceptCancellationRequest.userErrors.map((e: Json) => e.code), ["INVALID_FULFILLMENT_ORDER"]);
    assert.equal((await state(fo.id)).request_status, "cancellation_requested");
    const accepted = await gql(appA.token, mutation("fulfillmentOrderAcceptCancellationRequest"), { id: fo.admin_graphql_api_id, message: "Cancelled at the dock" });
    assert.deepEqual(accepted.fulfillmentOrderAcceptCancellationRequest, { fulfillmentOrder: { id: fo.admin_graphql_api_id, status: "OPEN", requestStatus: "CANCELLATION_ACCEPTED" }, userErrors: [] });
    const [acceptHook] = await sent("fulfillment_orders/cancellation_request_accepted", fo.admin_graphql_api_id);
    assert.deepEqual([acceptHook.fulfillment_order.request_status, acceptHook.message], ["cancellation_accepted", "Cancelled at the dock"]);
    // Answered once: neither answer again.
    for (const step of ["/accept", "/reject"]) assert.equal((await w.admin("POST", `${base}/cancellation-request${step}`, {})).status, 409);

    // Unpinned: the fulfilment order moves back to the shop's own location.
    const moved = await w.admin("POST", `${base}/move`, { newLocationId: w.shop.locationId });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.deepEqual(await w.violations(), []);
  });

  test("a rejected cancellation keeps the fulfilment order pinned; closing it as incomplete closes the request so the merchant can reroute it", async () => {
    const { order, fo } = await foAt(service.locationId);
    const base = `/fulfillment-orders/${fo.id}`;
    await w.ok("POST", `${base}/fulfillment-request`, {});
    // Close needs an accepted request.
    assert.equal((await w.admin("POST", `${base}/close`, {})).status, 409);
    await w.ok("POST", `${base}/fulfillment-request/accept`, {});
    await w.ok("POST", `${base}/cancellation-request`, {});
    assert.equal((await w.admin("POST", `${base}/close`, {})).status, 409, "a requested cancellation is answered first");
    const rejected = await w.ok("POST", `${base}/cancellation-request/reject`, { message: "Already packed" });
    assert.equal(rejected.fulfillmentOrder.requestStatus, "cancellation_rejected");
    const [hook] = await sent("fulfillment_orders/cancellation_request_rejected", fo.admin_graphql_api_id);
    assert.deepEqual([hook.fulfillment_order.request_status, hook.message], ["cancellation_rejected", "Already packed"]);
    assert.equal((await w.admin("POST", `${base}/move`, { newLocationId: w.shop.locationId })).status, 409, "the service keeps it");

    const closed = await gql(appA.token, mutation("fulfillmentOrderClose"), { id: fo.admin_graphql_api_id, message: "Out of stock at the dock" });
    assert.deepEqual(closed.fulfillmentOrderClose, { fulfillmentOrder: { id: fo.admin_graphql_api_id, status: "INCOMPLETE", requestStatus: "CLOSED" }, userErrors: [] });
    const [failed] = await sent("fulfillment_orders/fulfillment_service_failed_to_complete", fo.admin_graphql_api_id);
    assert.deepEqual([failed.fulfillment_order.status, failed.fulfillment_order.request_status, failed.message], ["incomplete", "closed", "Out of stock at the dock"]);
    // Reading the order syncs its fulfilment orders: the status is not derived back to open.
    await w.ok("GET", `/orders/${order.number}/fulfillment-orders`, undefined);
    assert.deepEqual(await state(fo.id), { status: "incomplete", request_status: "closed" });
    assert.equal((await w.admin("POST", `${base}/close`, {})).status, 409, "closed once");
    // Unpinned: the merchant can move the remaining units to another location (Shopify fulfillmentOrderClose semantics).
    const moved = await w.admin("POST", `${base}/move`, { newLocationId: w.shop.locationId });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal(moved.json.movedFulfillmentOrder.status, "open");
    assert.equal((await state(fo.id)).status, "closed");
    assert.deepEqual(await w.violations(), []);
  });

  test("fulfillmentOrderClose closes an in-progress (partially fulfilled) fulfilment order as incomplete and lets the remainder move", async () => {
    const { order, fo } = await foAt(service.locationId, 2);
    const base = `/fulfillment-orders/${fo.id}`;
    await w.ok("POST", `${base}/fulfillment-request`, {});
    await w.ok("POST", `${base}/fulfillment-request/accept`, {});
    // Ship 1 of 2 units so the FO becomes in_progress.
    const lineId = fo.lineItems[0].orderLineId as string;
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { fulfillmentOrderId: fo.id, lines: [{ orderLineId: lineId, quantity: 1 }] }, 201);
    assert.deepEqual(await state(fo.id), { status: "in_progress", request_status: "accepted" });

    const closed = await gql(appA.token, mutation("fulfillmentOrderClose"), { id: fo.admin_graphql_api_id, message: "Second box damaged" });
    assert.deepEqual(closed.fulfillmentOrderClose, { fulfillmentOrder: { id: fo.admin_graphql_api_id, status: "INCOMPLETE", requestStatus: "CLOSED" }, userErrors: [] });
    // Sync keeps incomplete even though 1 unit already shipped.
    await w.ok("GET", `/orders/${order.number}/fulfillment-orders`, undefined);
    assert.deepEqual(await state(fo.id), { status: "incomplete", request_status: "closed" });
    assert.equal((await w.admin("POST", `${base}/close`, {})).status, 409, "cannot close again");
    // Move the remaining 1 unit to the shop's own warehouse.
    const moved = await w.admin("POST", `${base}/move`, { newLocationId: w.shop.locationId });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal(moved.json.movedFulfillmentOrder.status, "open");
    assert.equal(moved.json.movedFulfillmentOrder.lineItems[0].remainingQuantity, 1);
    assert.equal((await state(fo.id)).status, "closed");
    assert.deepEqual(await w.violations(), []);
  });

  test("the actions refuse a service's own app only: a person, and the service's app, may answer; the lock inside the action checks again", async () => {
    const { fo } = await foAt(service.locationId);
    await w.ok("POST", `/fulfillment-orders/${fo.id}/fulfillment-request`, {});
    await w.ok("POST", `/fulfillment-orders/${fo.id}/fulfillment-request/accept`, {});
    await withTx(w.db, (tx) => submitCancellationRequest(tx, w.shop.orgId, fo.id, { message: null }, new Date()), { orgId: w.shop.orgId });
    await assert.rejects(withTx(w.db, (tx) => acceptCancellationRequest(tx, w.shop.orgId, fo.id, { message: null }, new Date(), appB.id), { orgId: w.shop.orgId }), { status: 403, code: "INVALID_FULFILLMENT_ORDER" });
    await withTx(w.db, (tx) => acceptCancellationRequest(tx, w.shop.orgId, fo.id, { message: null }, new Date(), appA.id), { orgId: w.shop.orgId });
    assert.equal((await state(fo.id)).request_status, "cancellation_accepted");
    // A merchant may submit the request afresh after the cancellation.
    assert.equal((await w.ok("POST", `/fulfillment-orders/${fo.id}/fulfillment-request`, {})).submittedFulfillmentOrder.requestStatus, "submitted");
  });

  test("Admin GraphQL: fulfillmentService(id), node(id), assignedFulfillmentOrders, fulfillmentServiceUpdate and Delete", async () => {
    const one = await gql(appA.token, `query($id: ID!) { fulfillmentService(id: $id) { id serviceName handle location { name } } node(id: $id) { id } }`, { id: service.gid });
    assert.deepEqual([one.fulfillmentService.serviceName, one.fulfillmentService.location.name, one.fulfillmentService.id], ["Cancel Logistics", "Cancel Logistics", service.gid]);
    // Shopify's FulfillmentService is not a Node: node(id) of one answers null rather than a type the schema does not know.
    assert.equal(one.node, null);
    assert.equal((await gql(appA.token, `query { fulfillmentService(id: "gid://shopify/FulfillmentService/999999999") { id } }`)).fulfillmentService, null);

    // A fresh accepted fulfilment order and a fresh cancellation-requested one, at the service; one at the shop's own location.
    const accepted = await foAt(service.locationId);
    await w.ok("POST", `/fulfillment-orders/${accepted.fo.id}/fulfillment-request`, {});
    await w.ok("POST", `/fulfillment-orders/${accepted.fo.id}/fulfillment-request/accept`, {});
    const requested = await foAt(service.locationId);
    await w.ok("POST", `/fulfillment-orders/${requested.fo.id}/fulfillment-request`, {});
    await w.ok("POST", `/fulfillment-orders/${requested.fo.id}/fulfillment-request/accept`, {});
    await w.ok("POST", `/fulfillment-orders/${requested.fo.id}/cancellation-request`, {});
    const elsewhere = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const [shopFo] = (await w.ok("GET", `/orders/${elsewhere.number}/fulfillment-orders`, undefined)).fulfillmentOrders;

    const q = `query($status: FulfillmentOrderAssignmentStatus) { assignedFulfillmentOrders(first: 50, assignmentStatus: $status) { nodes { id requestStatus assignedLocation { name } } } }`;
    const all = (await gql(appA.token, q)).assignedFulfillmentOrders.nodes as Json[];
    const ids = all.map((n) => n.id);
    assert.ok(ids.includes(accepted.fo.admin_graphql_api_id) && ids.includes(requested.fo.admin_graphql_api_id));
    assert.ok(!ids.includes(shopFo.admin_graphql_api_id), "a fulfilment order at the shop's own location is not assigned to the app");
    assert.ok(all.every((n) => n.assignedLocation.name === "Cancel Logistics"));
    const pending = (await gql(appA.token, q, { status: "CANCELLATION_REQUESTED" })).assignedFulfillmentOrders.nodes as Json[];
    assert.deepEqual(pending.map((n) => [n.id, n.requestStatus]), [[requested.fo.admin_graphql_api_id, "CANCELLATION_REQUESTED"]]);
    const live = (await gql(appA.token, q, { status: "FULFILLMENT_ACCEPTED" })).assignedFulfillmentOrders.nodes as Json[];
    assert.ok(live.some((n) => n.id === accepted.fo.admin_graphql_api_id) && live.every((n) => n.requestStatus === "ACCEPTED"));
    // Another app's services own none of these.
    assert.deepEqual((await gql(appB.token, q)).assignedFulfillmentOrders.nodes, []);
    // node(id) of a fulfilment order.
    const viaNode = await gql(appA.token, `query($id: ID!) { node(id: $id) { __typename id ... on FulfillmentOrder { requestStatus } } }`, { id: requested.fo.admin_graphql_api_id });
    assert.deepEqual(viaNode.node, { __typename: "FulfillmentOrder", id: requested.fo.admin_graphql_api_id, requestStatus: "CANCELLATION_REQUESTED" });

    // Update: the owner only.
    const update = `mutation($id: ID!, $name: String) { fulfillmentServiceUpdate(id: $id, name: $name, trackingSupport: false) { fulfillmentService { serviceName trackingSupport handle } userErrors { field message code } } }`;
    const other = await gql(appB.token, update, { id: service.gid, name: "Hijacked" });
    assert.deepEqual([other.fulfillmentServiceUpdate.fulfillmentService, other.fulfillmentServiceUpdate.userErrors.map((e: Json) => e.code)], [null, ["INVALID_FULFILLMENT_ORDER"]]);
    const renamed = await gql(appA.token, update, { id: service.gid, name: "Cancel Logistics Ltd" });
    assert.deepEqual(renamed.fulfillmentServiceUpdate, { fulfillmentService: { serviceName: "Cancel Logistics Ltd", trackingSupport: false, handle: "cancel-logistics" }, userErrors: [] });
    assert.equal((await gql(appA.token, update, { id: "gid://shopify/FulfillmentService/999999999" })).fulfillmentServiceUpdate.userErrors[0].code, "NOT_FOUND");

    // Delete: refused for another app, and while the service has open work.
    const del = `mutation($id: ID!) { fulfillmentServiceDelete(id: $id) { deletedId userErrors { field message code } } }`;
    assert.deepEqual((await gql(appB.token, del, { id: service.gid })).fulfillmentServiceDelete.userErrors.map((e: Json) => e.code), ["INVALID_FULFILLMENT_ORDER"]);
    const busy = await gql(appA.token, del, { id: service.gid });
    assert.equal(busy.fulfillmentServiceDelete.deletedId, null);
    assert.equal(busy.fulfillmentServiceDelete.userErrors.length, 1);
    const idle = await gql(appB.token, `mutation { fulfillmentServiceCreate(name: "Short Lived 3PL") { fulfillmentService { id } userErrors { message } } }`);
    const gone = await gql(appB.token, del, { id: idle.fulfillmentServiceCreate.fulfillmentService.id });
    assert.deepEqual(gone.fulfillmentServiceDelete, { deletedId: idle.fulfillmentServiceCreate.fulfillmentService.id, userErrors: [] });
    assert.equal((await gql(appB.token, `query($id: ID!) { fulfillmentService(id: $id) { id } }`, { id: idle.fulfillmentServiceCreate.fulfillmentService.id })).fulfillmentService, null);
    const kept = await gql(appB.token, `mutation($id: ID!) { fulfillmentServiceDelete(id: $id, inventoryAction: KEEP) { deletedId userErrors { code } } }`, { id: service.gid });
    assert.equal(kept.fulfillmentServiceDelete.deletedId, null);
  });

  test("an OAuth app subscribes to fulfillment_orders/* only with a fulfilment order read scope (and read_customers, as the payload carries the buyer)", async () => {
    assert.deepEqual(topicNeeds("fulfillment_orders/cancellation_request_submitted"), ["read_assigned_fulfillment_orders", "read_merchant_managed_fulfillment_orders", "read_third_party_fulfillment_orders"]);
    assert.deepEqual(topicAlso("fulfillment_orders/cancellation_request_submitted"), ["read_customers"]);
    const subscribe = async (token: string, topic: string) => {
      const res = await w.app.request(`/admin/api/${API_VERSION}/webhooks.json`, {
        method: "POST", headers: { "x-shopify-access-token": token, "content-type": "application/json" },
        body: JSON.stringify({ webhook: { topic, address: "https://hooks.example.com/3pl", format: "json" } }),
      });
      return { status: res.status, json: await res.json() as Json };
    };
    for (const topic of ["fulfillment_orders/cancellation_request_submitted", "fulfillment_orders/cancellation_request_accepted", "fulfillment_orders/cancellation_request_rejected",
      "fulfillment_orders/fulfillment_service_failed_to_complete", "fulfillment_orders/fulfillment_request_submitted"]) {
      const made = await subscribe(appA.token, topic);
      assert.equal(made.status, 201, `${topic}: ${JSON.stringify(made.json)}`);
    }
    // No fulfilment order scope: refused. Orders alone do not open a fulfilment order topic.
    const bare = await install("Orders only", ["read_orders", "read_customers"]);
    const refused = await subscribe(bare.token, "fulfillment_orders/cancellation_request_submitted");
    assert.ok(refused.status >= 400 && refused.status < 500, JSON.stringify(refused.json));
    // A fulfilment order scope without read_customers is refused too: the payload carries the buyer's address.
    const noCustomers = await install("No customers", ["read_assigned_fulfillment_orders"]);
    assert.ok((await subscribe(noCustomers.token, "fulfillment_orders/cancellation_request_submitted")).status >= 400);
    // The read-only app may read assigned orders but not write: asking for a cancellation needs a write scope.
    const res = await w.app.request(`/admin/api/${API_VERSION}/graphql.json`, {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": readOnly.token },
      body: JSON.stringify({ query: mutation("fulfillmentOrderSubmitCancellationRequest"), variables: { id: "gid://shopify/FulfillmentOrder/1" } }),
    });
    const denied = await res.json() as Json;
    assert.equal(denied.errors[0].extensions.code, "ACCESS_DENIED", JSON.stringify(denied));
  });
});

describe("a carrier's reweigh and postage adjustments of a bought label", () => {
  let w: OrderWorld;
  let account: ShippingAccount;
  let savedKek: string | undefined;
  let hooks: ReturnType<typeof shippingWebhookRoutes>;
  const PLATFORM_SECRET = "platform-webhook-secret";
  const BYOK_SECRET = "shop-own-easypost-secret";
  const env: NodeJS.ProcessEnv = { ARCHWAY_SHIPPING_WEBHOOK_SECRET: PLATFORM_SECRET };
  const USAGE_KEY = "cmplat_" + "a".repeat(43);
  let n = 0;

  before(async () => {
    savedKek = process.env.ARCHWAY_SECRETS_KEY;
    process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
    w = await orderWorld("t2_adjust");
    // The shop's own EasyPost key signs its webhooks with a sealed secret of the shop's.
    await w.ok("POST", "/settings/secrets", { name: "shipping.easypostWebhookSecret", value: BYOK_SECRET });
    hooks = shippingWebhookRoutes(w.t.db, undefined, undefined, undefined, () => ({ env }));
    [account] = await w.t.db.insert(shippingAccounts).values({ orgId: w.shop.orgId, provider: "easypost_managed", externalAccountId: "user_adjust", mode: "test",
      billingMode: "platform_consolidated", markupBps: 500 }).returning();
  });
  after(async () => {
    if (savedKek === undefined) delete process.env.ARCHWAY_SECRETS_KEY; else process.env.ARCHWAY_SECRETS_KEY = savedKek;
    await w.done();
  });

  /** A purchased label of a new order, with its purchase entry: through the managed account, or the shop's own key. */
  const label = async (managed: boolean) => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const providerLabelId = `shp_adjust_${++n}`;
    const [row] = await w.t.db.insert(shippingLabels).values({ orgId: w.shop.orgId, id: randomUUID(), orderId: order.id, direction: "outbound", reference: `out:${order.id}:1`,
      provider: managed ? "archway_shipping" : "easypost", providerLabelId, status: "purchased", costMinor: 610n, currency: "CAD" }).returning();
    await withTx(w.t.db, (tx) => recordPurchase(tx, row, managed ? account : null), { orgId: w.shop.orgId });
    return { order, label: row };
  };
  const entries = async (labelId: string, entryType: "carrier_adjustment" | "purchase" = "carrier_adjustment") =>
    (await w.t.db.select().from(shippingLabelLedger).where(and(eq(shippingLabelLedger.orgId, w.shop.orgId), eq(shippingLabelLedger.shippingLabelId, labelId), eq(shippingLabelLedger.entryType, entryType)))
      .orderBy(shippingLabelLedger.createdAt)).map((e) => [e.carrierCostMinor, e.platformFeeMinor, e.billedMinor, e.billingMode, e.providerReference, e.adjustmentReason, e.declaredWeightGrams, e.actualWeightGrams]);
  const sign = (body: string, secret: string) => "hmac-sha256-hex=" + createHmac("sha256", secret).update(body).digest("hex");
  const post = async (path: string, event: Json, secret = PLATFORM_SECRET) => {
    const body = JSON.stringify(event);
    const res = await hooks.request(path, { method: "POST", body, headers: { "content-type": "application/json", "x-hmac-signature": sign(body, secret) } });
    return { status: res.status, json: await res.json() as Json };
  };
  const adjusted = (providerLabelId: string, id: string, amount: string, over: Json = {}) => ({
    object: "Event", id: `evt_${id}`, description: "shipment.postage_adjusted", mode: "test", user_id: "user_adjust",
    result: { object: "Shipment", id: providerLabelId, postage_adjustment: { id, amount, currency: "CAD", reason: "Reweighed by the carrier", declared_weight: 16, actual_weight: 24, ...over } },
  });
  const platform = (event: Json, secret?: string) => post("/webhooks/shipping/platform/easypost", event, secret);
  const outbox = async () => (await w.events("shipping_labels/carrier_adjustment")).map((p) => [p.label_id, p.carrier_cost, p.platform_fee, p.billed]);

  test("the parser reads an adjustment's shipment, reference, signed amount, reason and weights (ounces as grams), and nothing else", () => {
    assert.deepEqual(parseEasyPostAdjustment(adjusted("shp_x", "adj_p", "-0.40")), {
      providerLabelId: "shp_x", reference: "adj_p", amount: "-0.40", currency: "CAD", reason: "Reweighed by the carrier", declaredWeightGrams: 454, actualWeightGrams: 680,
    });
    assert.equal(parseEasyPostAdjustment({ ...adjusted("shp_x", "adj_p", "1.00"), description: "tracker.updated" }), null);
    assert.equal(parseEasyPostAdjustment(adjusted("", "adj_p", "1.00")), null);
    assert.equal(parseEasyPostAdjustment(adjusted("shp_x", "adj_p", "")), null);
    // No adjustment id: the event's id stands in, so a repeated event is still one adjustment.
    assert.equal(parseEasyPostAdjustment({ ...adjusted("shp_x", "", "1.00") })?.reference, "ep:evt_");
  });

  test("the platform webhook records a surcharge and a credit with the markup, once each, however often the carrier repeats it", async () => {
    const { label: l } = await label(true);
    const surcharge = adjusted(l.providerLabelId!, "adj_s", "1.25");
    assert.equal((await platform(surcharge, "wrong")).status, 401);
    for (const event of [{ ...surcharge, user_id: "user_other" }, { ...surcharge, mode: "production" }, adjusted("shp_unknown", "adj_u", "1.25"), adjusted(l.providerLabelId!, "adj_z", "0.00"), adjusted(l.providerLabelId!, "adj_bad", "1.255")]) {
      assert.deepEqual(await platform(event), { status: 200, json: { ok: true, ignored: true, recorded: 0 } });
    }
    assert.deepEqual(await entries(l.id), []);

    assert.deepEqual((await platform(surcharge)).json, { ok: true, adjusted: true });
    assert.deepEqual((await platform(surcharge)).json, { ok: true, adjusted: false });
    // 125 minor at 500 bps: the markup is 6 (rounded half up), billed 131; the weights are the carrier's ounces in grams.
    assert.equal(platformFee(125n, account), 6n);
    assert.deepEqual(await entries(l.id), [[125n, 6n, 131n, "platform_consolidated", "adj_s", "Reweighed by the carrier", 454, 680]]);

    // A credit is the same entry negated: the markup is given back with it.
    assert.deepEqual((await platform(adjusted(l.providerLabelId!, "adj_c", "-0.40", { reason: "Overcharge", declared_weight: 24, actual_weight: 16 }))).json, { ok: true, adjusted: true });
    assert.deepEqual((await entries(l.id)).map((e) => e.slice(0, 5)), [[125n, 6n, 131n, "platform_consolidated", "adj_s"], [-40n, -2n, -42n, "platform_consolidated", "adj_c"]]);
    assert.equal((await entries(l.id, "purchase")).length, 1, "the purchase entry is untouched");
    // One outbox event per adjustment, none for the repeat.
    assert.deepEqual((await outbox()).filter((e) => e[0] === l.id), [[l.id, "1.25", "0.06", "1.31"], [l.id, "-0.40", "-0.02", "-0.42"]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("the shop's own EasyPost webhook records a surcharge and a credit with no markup, once, and only for a label bought with that key", async () => {
    const { label: own } = await label(false);
    const { label: managed } = await label(true);
    const path = `/webhooks/shipping/easypost/${w.shop.orgId}`;
    const event = (providerLabelId: string, id: string, amount: string) => { const { user_id: _u, mode: _m, ...rest } = adjusted(providerLabelId, id, amount); return rest; };
    assert.equal((await post(path, event(own.providerLabelId!, "adj_b1", "2.00"), "wrong")).status, 401);
    assert.deepEqual((await post(path, event(own.providerLabelId!, "adj_b1", "2.00"), BYOK_SECRET)).json, { ok: true, adjusted: true });
    assert.deepEqual((await post(path, event(own.providerLabelId!, "adj_b1", "2.00"), BYOK_SECRET)).json, { ok: true, adjusted: false });
    assert.deepEqual((await post(path, event(own.providerLabelId!, "adj_b2", "-0.75"), BYOK_SECRET)).json, { ok: true, adjusted: true });
    assert.deepEqual((await entries(own.id)).map((e) => e.slice(0, 5)), [[200n, 0n, 200n, "byok", "adj_b1"], [-75n, 0n, -75n, "byok", "adj_b2"]]);
    // A managed label is not reached by the shop's own key's webhook.
    assert.deepEqual((await post(path, event(managed.providerLabelId!, "adj_b3", "9.00"), BYOK_SECRET)).json, { ok: true, ignored: true, recorded: 0 });
    assert.deepEqual(await entries(managed.id), []);
    assert.equal((await post(`/webhooks/shipping/easypost/${randomUUID()}`, event(own.providerLabelId!, "adj_b4", "1.00"), BYOK_SECRET)).status, 404);
  });

  test("an adjustment in a currency the label was not bought in is acknowledged and records nothing, so the carrier does not retry it for ever", async () => {
    const { label: l } = await label(true);
    assert.deepEqual(await platform(adjusted(l.providerLabelId!, "adj_usd_hook", "1.00", { currency: "USD" })), { status: 200, json: { ok: true, ignored: true, recorded: 0 } });
    assert.deepEqual(await entries(l.id), []);
  });

  test("recordCarrierAdjustment refuses nothing-to-adjust and a currency the label was not bought in", async () => {
    const { label: l } = await label(true);
    await assert.rejects(withTx(w.t.db, (tx) => recordCarrierAdjustment(tx, l, { amountMinor: 0n, providerReference: "adj_0" }), { orgId: w.shop.orgId }), { status: 400 });
    await assert.rejects(withTx(w.t.db, (tx) => recordCarrierAdjustment(tx, l, { amountMinor: 5n, currency: "USD", providerReference: "adj_usd" }), { orgId: w.shop.orgId }), { status: 422 });
    assert.deepEqual(await entries(l.id), []);
  });

  test("a manual adjustment is one entry per request and per reference; the ledger and the order's labels show it", async () => {
    const { order, label: l } = await label(true);
    const request = async (body: Json, idempotencyKey = randomUUID()) => {
      const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/shipping-labels/${l.id}/adjustments`, {
        method: "POST", body: JSON.stringify(body), headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": idempotencyKey },
      });
      return { status: res.status, json: await res.json() as Json };
    };
    const sameRequest = randomUUID();
    const first = await request({ amount: "2.10", reason: "Invoice 1234", declaredWeightGrams: 500, actualWeightGrams: 900 }, sameRequest);
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.deepEqual([first.json.entry.carrierCostMinor, first.json.entry.platformFeeMinor, first.json.entry.billedMinor, first.json.created], ["210", "11", "221", true]);
    // The same request sent again is the one entry; another request with the same carrier reference is not a second.
    assert.equal((await request({ amount: "2.10", reason: "Invoice 1234", declaredWeightGrams: 500, actualWeightGrams: 900 }, sameRequest)).json.entry.id, first.json.entry.id);
    const keyed = await request({ amount: "3.00", providerReference: "inv-1234-line-2" });
    assert.equal(keyed.status, 201, JSON.stringify(keyed.json));
    const again = await request({ amount: "3.00", providerReference: "inv-1234-line-2" });
    assert.deepEqual([again.status, again.json.created, again.json.entry.id], [200, false, keyed.json.entry.id]);
    assert.equal((await entries(l.id)).length, 2);

    for (const bad of [{ amount: "0.00" }, { amount: "abc" }, { amount: "1.234" }, { amount: "1.00", declaredWeightGrams: -1 }, {}]) assert.equal((await request(bad)).status, 400, JSON.stringify(bad));
    const pending = await label(true);
    await w.t.db.update(shippingLabels).set({ status: "voided", voidedAt: new Date() }).where(eq(shippingLabels.id, pending.label.id));
    const voided = await w.admin("POST", `/shipping-labels/${pending.label.id}/adjustments`, { amount: "1.00" });
    assert.equal(voided.status, 409, JSON.stringify(voided.json));
    assert.equal((await w.admin("POST", `/shipping-labels/${randomUUID()}/adjustments`, { amount: "1.00" })).status, 404);

    const ledger = await w.ok("GET", `/shipping/ledger?labelId=${l.id}`, undefined);
    assert.deepEqual(ledger.entries.map((e: Json) => [e.entryType, e.carrierCostMinor, e.adjustmentReason]), [["carrier_adjustment", "300", null], ["carrier_adjustment", "210", "Invoice 1234"], ["purchase", "610", null]]);
    assert.deepEqual((await w.ok("GET", `/shipping/ledger?labelId=${l.id}&entryType=carrier_adjustment&limit=1`, undefined)).entries.map((e: Json) => e.carrierCostMinor), ["300"]);
    assert.equal((await w.admin("GET", "/shipping/ledger?entryType=bogus")).status, 400);

    const labels = (await w.ok("GET", `/orders/${order.number}/shipping-labels`, undefined)).labels;
    assert.deepEqual(labels[0].adjustments.map((a: Json) => [a.carrierCostMinor, a.adjustmentReason, a.declaredWeightGrams, a.actualWeightGrams]), [["210", "Invoice 1234", 500, 900], ["300", null, null, null]]);
    assert.deepEqual(await w.violations(), []);
  });

  test("platform usage counts the adjustments of the labels the platform paid for, and their money is in the totals", async () => {
    const now = new Date();
    const window = `from=${new Date(now.getTime() - 86_400_000).toISOString()}&to=${new Date(now.getTime() + 86_400_000).toISOString()}`;
    const usage = await platformShopRoutes(w.t.db, USAGE_KEY).request(`/admin/v1/platform/usage?${window}`, { headers: { authorization: `Bearer ${USAGE_KEY}` } });
    const body = await usage.json() as { shops: { orgId: string; shippingLabels?: { adjustmentCount: number; carrierCostMinor: Record<string, string> } }[] };
    const mine = body.shops.find((shop) => shop.orgId === w.shop.orgId)!.shippingLabels!;
    const [{ n, cost }] = (await w.t.pool.query(`select count(*) filter (where entry_type = 'carrier_adjustment')::int n, sum(carrier_cost_minor)::text cost
      from base.cm__shipping_label_ledger where org_id = $1 and billing_mode = 'platform_consolidated'`, [w.shop.orgId])).rows;
    assert.ok(n >= 4);
    assert.equal(mine.adjustmentCount, n);
    assert.equal(mine.carrierCostMinor.CAD, cost);
  });
});
