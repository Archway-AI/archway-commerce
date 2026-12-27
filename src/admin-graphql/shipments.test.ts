import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { adminGid, derivedLegacyId, parseAdminGid } from "./gids.ts";

const list = `query($query: String, $after: String, $closed: Boolean) {
  fulfillmentOrders(first: 1, query: $query, after: $after, includeClosed: $closed) {
    nodes { id status fulfillAt } pageInfo { endCursor hasNextPage }
  }
}`;
const reschedule = `mutation($id: ID!, $at: DateTime!) {
  fulfillmentOrderReschedule(id: $id, fulfillAt: $at) {
    fulfillmentOrder { id status fulfillAt } userErrors { code field message }
  }
}`;
const move = `mutation($id: ID!, $to: ID!, $lines: [FulfillmentOrderLineItemInput!]) {
  fulfillmentOrderMove(id: $id, newLocationId: $to, fulfillmentOrderLineItems: $lines) {
    originalFulfillmentOrder { id } remainingFulfillmentOrder { id }
    movedFulfillmentOrder { id status fulfillAt } userErrors { code field message }
  }
}`;
const track = `mutation($id: ID!, $tracking: FulfillmentTrackingInput!) {
  fulfillmentTrackingInfoUpdate(fulfillmentId: $id, trackingInfoInput: $tracking) {
    fulfillment { id trackingInfo { company number url } } userErrors { field message code }
  }
}`;
const event = `mutation($event: FulfillmentEventInput!) {
  fulfillmentEventCreate(fulfillmentEvent: $event) {
    fulfillmentEvent { id status happenedAt message city latitude } userErrors { code field message }
  }
}`;
const cancel = `mutation($id:ID!) { fulfillmentCancel(id: $id) { fulfillment { id status } userErrors { code field message } } }`;

describe("Admin shipment lifecycle", () => {
  let w: OrderWorld;
  let router: string;
  let assigned: string;
  let other: string;

  async function install(title: string, scopes: string[]) {
    const orgId = w.shop.orgId;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    return withTx(w.db, async tx => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      return (await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false })).token!.token;
    });
  }

  before(async () => {
    w = await orderWorld("agqlship");
    router = await install("Shop dispatcher", ["write_merchant_managed_fulfillment_orders"]);
    assigned = await install("Warehouse", ["write_assigned_fulfillment_orders", "write_fulfillments", "read_locations"]);
    await w.t.pool.query("insert into base.cm__gov_policy (org_id, rules) values ($1, $2)", [w.shop.orgId, { "cm.fulfillment_service.create": { level: 2 } }]);
    const otherShop = await seedShop(w.db);
    other = (await createKey(w.db, { orgId: otherShop.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
  });
  after(async () => { await w.done(); });

  async function post(query: string, variables: Json, token: string, key?: string) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key && { "idempotency-key": key }) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Json;
  }

  async function gql(query: string, variables: Json, token = ADMIN_TOKEN, key?: string) {
    const body = await post(query, variables, token, key);
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data as Json;
  }

  async function place(quantity = 1) {
    const order = await w.place([{ variant: w.shop.B, quantity }]);
    const [fo] = (await w.ok("GET", `/orders/${order.number}/fulfillment-orders`, undefined)).fulfillmentOrders;
    return { order, fo, id: fo.admin_graphql_api_id as string };
  }

  test("pages, location filters, the order window and assigned scopes constrain routing", async () => {
    const first = await place();
    const second = await place(2);
    const query = `assigned_location_id:${first.fo.locationId} AND status:open`;
    const page = (await gql(list, { query }, router)).fulfillmentOrders;
    assert.deepEqual(page.nodes.map((n: Json) => n.id), [first.id]);
    assert.equal(page.pageInfo.hasNextPage, true);
    const legacyLocation = { query: `assigned_location_id:${derivedLegacyId(first.fo.locationId)}` };
    assert.equal((await gql(list, legacyLocation, router)).fulfillmentOrders.nodes[0].id, first.id);
    assert.equal((await gql(list, { query, after: page.pageInfo.endCursor }, router)).fulfillmentOrders.nodes[0].id, second.id);
    assert.deepEqual((await gql(list, {}, assigned)).fulfillmentOrders.nodes, []);
    assert.deepEqual((await gql(list, {}, other)).fulfillmentOrders.nodes, []);
    const at = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const originalDate = new Date(Date.now() + 2 * 86_400_000).toISOString();
    await w.ok("POST", `/fulfillment-orders/${first.fo.id}/reschedule`, { newFulfillAt: originalDate });
    const input = { id: first.id, at };
    assert.equal((await post(reschedule, input, assigned)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal((await gql(reschedule, input, other)).fulfillmentOrderReschedule.userErrors[0].code, "FULFILLMENT_ORDER_NOT_FOUND");
    const scheduled = (await gql(reschedule, input, router)).fulfillmentOrderReschedule;
    assert.deepEqual(scheduled.userErrors, []);
    assert.deepEqual(scheduled.fulfillmentOrder, { id: first.id, status: "SCHEDULED", fulfillAt: at });
    const registered = (await gql(`mutation {
      fulfillmentServiceCreate(name: "North Depot") { fulfillmentService { location { id } } userErrors { message } }
    }`, {}, assigned)).fulfillmentServiceCreate;
    assert.deepEqual(registered.userErrors, []);
    const to = registered.fulfillmentService.location.id;
    const stock = [w.shop.orgId, w.shop.B.id, parseAdminGid(to)!.id];
    await w.t.pool.query("insert into base.cm__inventory_levels (org_id, variant_id, location_id, on_hand) values ($1, $2, $3, 50) on conflict do nothing", stock);
    await w.t.pool.query("insert into base.cm__inventory_adjustments (org_id, id, variant_id, location_id, on_hand_delta, reason) values ($1, gen_random_uuid(), $2, $3, 50, 'seed')", stock);
    const args = { id: second.id, to, lines: [{ id: adminGid("FulfillmentOrderLineItem", second.fo.lineItems[0].orderLineId), quantity: 1 }] };
    assert.equal((await gql(move, args, router)).fulfillmentOrderMove.userErrors.length, 1);
    const moved = (await gql(move, args, ADMIN_TOKEN, "move-single-unit")).fulfillmentOrderMove;
    assert.deepEqual(moved.userErrors, []);
    assert.equal(moved.remainingFulfillmentOrder.id, second.id);
    assert.deepEqual((await gql(move, args, ADMIN_TOKEN, "move-single-unit")).fulfillmentOrderMove, moved);
    const movedId = moved.movedFulfillmentOrder.id;
    assert.notEqual(movedId, second.id);
    const filter = { query: `id:${parseAdminGid(movedId)!.id}` };
    assert.equal((await gql(list, filter, assigned)).fulfillmentOrders.nodes[0].id, movedId);
    assert.deepEqual((await gql(list, filter, router)).fulfillmentOrders.nodes, []);
    const unassigned = await install("Different warehouse", ["read_assigned_fulfillment_orders", "read_orders"]);
    assert.deepEqual((await gql(list, filter, unassigned)).fulfillmentOrders.nodes, []);
    const byId = "query($id: ID!) { fulfillmentOrder(id:$id) { id } node(id:$id) { id } }";
    assert.deepEqual(await gql(byId, { id: movedId }, assigned), { fulfillmentOrder: { id: movedId }, node: { id: movedId } });
    assert.deepEqual(await gql(byId, { id: movedId }, unassigned), { fulfillmentOrder: null, node: null });
    const nested = "query($id:ID!) { order(id:$id) { fulfillmentOrders(first:5) { nodes { id } } } }";
    const nestedResult = await gql(nested, { id: adminGid("Order", second.order.id) }, unassigned);
    assert.deepEqual(nestedResult.order.fulfillmentOrders.nodes, []);
    await w.t.pool.query("update base.cm__orders set created_at = now() - interval '61 days' where org_id = $1 and id = $2", [w.shop.orgId, second.order.id]);
    assert.deepEqual((await gql(list, filter, assigned)).fulfillmentOrders.nodes, []);
    assert.equal((await gql(list, filter)).fulfillmentOrders.nodes[0].id, movedId);
  });

  test("tracking, shipment event history, cancellation and retries update the native shipment once", async () => {
    const placed = await place();
    const made = await w.ok("POST", `/orders/${placed.order.number}/fulfillments`, { fulfillmentOrderId: placed.fo.id }, 201);
    const id = adminGid("Fulfillment", made.fulfillment.legacyId);
    const filter = { query: `id:${placed.fo.legacyId}` };
    assert.deepEqual((await gql(list, filter)).fulfillmentOrders.nodes, []);
    assert.equal((await gql(list, { ...filter, closed: true })).fulfillmentOrders.nodes[0].status, "CLOSED");
    const tracking = { company: "UPS", number: "1Z999AA10123456784" };
    assert.equal((await gql(track, { id, tracking }, assigned)).fulfillmentTrackingInfoUpdate.userErrors.length, 1);
    assert.equal((await gql(track, { id, tracking: { numbers: ["one", "two"] } }, router)).fulfillmentTrackingInfoUpdate.userErrors.length, 1);
    const update = () => gql(track, { id, tracking }, router, "track-package");
    const result = (await update()).fulfillmentTrackingInfoUpdate;
    assert.deepEqual(result.userErrors, []);
    assert.equal(result.fulfillment.trackingInfo[0].number, tracking.number);
    assert.deepEqual((await update()).fulfillmentTrackingInfoUpdate, result);
    const happenedAt = new Date(Date.now() - 30_000).toISOString();
    const input = { event: { fulfillmentId: id, happenedAt, status: "IN_TRANSIT", message: "At depot", city: "Toronto", latitude: 43.65 } };
    assert.equal((await post(event, input, router)).errors[0].extensions.code, "ACCESS_DENIED");
    const writer = await install("Carrier", ["write_fulfillments"]);
    const invalid = await gql(event, { event: { ...input.event, latitude: 91 } }, writer);
    assert.equal(invalid.fulfillmentEventCreate.userErrors.length, 1);
    const created = (await gql(event, input, writer, "carrier-update")).fulfillmentEventCreate;
    assert.deepEqual(created.userErrors, []);
    assert.deepEqual([created.fulfillmentEvent.message, created.fulfillmentEvent.city, created.fulfillmentEvent.latitude], [null, null, null]);
    assert.equal((await gql(event, input, writer, "carrier-update")).fulfillmentEventCreate.fulfillmentEvent.id, created.fulfillmentEvent.id);
    const conflict = await gql(event, { event: { ...input.event, status: "DELIVERED" } }, writer, "carrier-update");
    assert.equal(conflict.fulfillmentEventCreate.userErrors.length, 1);
    const nodeQuery = "query($id:ID!) { node(id:$id) { ... on FulfillmentEvent { id message } } }";
    const eventRef = { id: created.fulfillmentEvent.id };
    assert.deepEqual((await gql(nodeQuery, eventRef, writer)).node, { ...eventRef, message: null });
    assert.equal((await gql(nodeQuery, eventRef, other)).node, null);
    const stranger = await install("Unassigned", ["read_assigned_fulfillment_orders"]);
    assert.equal((await gql(nodeQuery, eventRef, stranger)).node, null);
    const read = await gql(`query($id:ID!) {
      fulfillment(id:$id) { displayStatus events(first: 2) { nodes { id status happenedAt message city latitude } } }
    }`, { id });
    assert.equal(read.fulfillment.displayStatus, "IN_TRANSIT");
    assert.deepEqual(read.fulfillment.events.nodes, [{ ...created.fulfillmentEvent, message: "At depot", city: "Toronto", latitude: 43.65 }]);
    assert.equal((await w.events("fulfillment_events/create")).length, 1);
    assert.equal((await gql(cancel, { id }, other)).fulfillmentCancel.userErrors.length, 1);
    const cancelled = (await gql(cancel, { id }, router, "cancel-shipment")).fulfillmentCancel;
    assert.deepEqual(cancelled.userErrors, []);
    assert.equal(cancelled.fulfillment.status, "CANCELLED");
    assert.deepEqual((await gql(cancel, { id }, router, "cancel-shipment")).fulfillmentCancel, cancelled);
    assert.equal((await gql(list, filter)).fulfillmentOrders.nodes[0].status, "OPEN");
    assert.equal((await gql(event, input)).fulfillmentEventCreate.userErrors.length, 1);
    assert.deepEqual(await w.violations(), []);
  });

  test("a manual hold enters the scoped connection once and leaves after release", async () => {
    const { id } = await place();
    const both = await install("Hold manager", ["read_orders", "read_merchant_managed_fulfillment_orders"]);
    const held = `query($query:String){ manualHoldsFulfillmentOrders(first:5, query:$query) { nodes { id status } } }`;
    const lookup = { query: `id:'${id}'` };
    assert.deepEqual((await gql(held, lookup, both)).manualHoldsFulfillmentOrders.nodes, []);
    const hold = `mutation($id:ID!){ fulfillmentOrderHold(id:$id, fulfillmentHold:{reason:OTHER,handle:"verification"}) {
      fulfillmentHold { id } userErrors { message }
    } }`;
    const result = (await gql(hold, { id })).fulfillmentOrderHold;
    assert.deepEqual(result.userErrors, []);
    assert.deepEqual((await gql(held, lookup, both)).manualHoldsFulfillmentOrders.nodes, [{ id, status: "ON_HOLD" }]);
    assert.equal((await post(held, lookup, router)).errors[0].extensions.code, "ACCESS_DENIED");
    assert.deepEqual((await gql(held, lookup, other)).manualHoldsFulfillmentOrders.nodes, []);
    const release = `mutation($id:ID!, $holds:[ID!]){ fulfillmentOrderReleaseHold(id:$id, holdIds:$holds) { userErrors { message } } }`;
    assert.deepEqual((await gql(release, { id, holds: [result.fulfillmentHold.id] })).fulfillmentOrderReleaseHold.userErrors, []);
    assert.deepEqual((await gql(held, lookup, both)).manualHoldsFulfillmentOrders.nodes, []);
  });

  test("pending order counts share the order filter, shop scope and app date window", async () => {
    const reader = await install("Payments count", ["read_orders"]);
    const query = `{ pendingOrdersCount { count precision } ordersCount(query:"financial_status:pending") { count precision } }`;
    const before = (await gql(query, {}, reader)).pendingOrdersCount.count;
    const { order } = await place();
    await w.t.pool.query("update base.cm__orders set financial_status='pending' where org_id=$1 and id=$2", [w.shop.orgId, order.id]);
    const data = await gql(query, {}, reader);
    assert.deepEqual(data.pendingOrdersCount, { count: before + 1, precision: "EXACT" });
    assert.deepEqual(data.pendingOrdersCount, data.ordersCount);
    assert.equal((await gql(query, {}, other)).pendingOrdersCount.count, 0);
    assert.equal((await post(query, {}, router)).errors[0].extensions.code, "ACCESS_DENIED");
    await w.t.pool.query("update base.cm__orders set created_at=now()-interval '61 days' where org_id=$1 and id=$2", [w.shop.orgId, order.id]);
    assert.equal((await gql(query, {}, reader)).pendingOrdersCount.count, before);
  });

  test("a schedule waiting for review leaves the fulfillment order open", async () => {
    const { id } = await place();
    await w.t.pool.query("update base.cm__gov_policy set rules = $2 where org_id = $1",
      [w.shop.orgId, { "cm.fulfillment_order.reschedule": { level: 1 } }]);
    const at = new Date(Date.now() + 5 * 86_400_000).toISOString();
    const pending = (await gql(reschedule, { id, at }, router)).fulfillmentOrderReschedule;
    assert.equal(pending.userErrors[0].code, "PENDING_APPROVAL");
    assert.equal(pending.fulfillmentOrder, null);
    const current = await gql("query($id:ID!){ fulfillmentOrder(id:$id){ status fulfillAt } }", { id });
    assert.deepEqual(current.fulfillmentOrder, { status: "OPEN", fulfillAt: null });
  });
});
