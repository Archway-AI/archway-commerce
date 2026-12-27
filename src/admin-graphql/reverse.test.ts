import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { gid } from "../format.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

const lineFields = `id createdAt totalQuantity fulfillmentLineItem { id quantity }
  dispositions { id type quantity createdAt location { id } }`;
const orderFields = `id createdAt status order { id } thirdPartyConfirmation { status }
  lineItems(first: 5) { nodes { ${lineFields} } }`;
const lookup = `query($id:ID!) { reverseFulfillmentOrder(id:$id) { ${orderFields} } }`;
const nodes = `query($ids:[ID!]!) { nodes(ids:$ids) { __typename id } }`;

describe("Admin reverse fulfillment orders", () => {
  let w: OrderWorld;
  let reader: string;
  let assigned: string;
  let ordersOnly: string;
  let other: string;

  before(async () => {
    w = await orderWorld("agqlreverse", { stockA: 20 });
    const orgId = w.shop.orgId;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const install = (title: string, scopes: string[]) => withTx(w.db, async tx => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      return (await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false })).token!.token;
    });
    reader = await install("Returns viewer", ["read_returns", "read_orders", "read_locations"]);
    assigned = await install("Service returns", ["read_returns", "read_assigned_fulfillment_orders"]);
    ordersOnly = await install("Orders viewer", ["read_orders"]);
    other = (await createKey(w.db, { orgId: (await seedShop(w.db)).orgId, kind: "person", role: "owner", display: "Other shop" })).key;
  });
  after(async () => { await w.done(); });

  async function request(query: string, variables: Json, token = ADMIN_TOKEN, key?: string) {
    const response = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key && { "idempotency-key": key }) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(response.status, 200);
    return await response.json() as Json;
  }

  async function gql(query: string, variables: Json, token = ADMIN_TOKEN, key?: string) {
    const result = await request(query, variables, token, key);
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return result.data as Json;
  }

  async function approved(split: boolean) {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }]);
    const path = `/orders/${order.id}/fulfillments`;
    if (split) {
      const lines = await w.t.pool.query("select id, quantity from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
      for (const line of lines.rows) {
        await w.ok("POST", path, { provider: "manual", lines: [{ orderLineId: line.id, quantity: line.quantity }] }, 201);
      }
    } else await w.ok("POST", path, {}, 201);
    const orderId = gid("Order", order.legacyId);
    const available = await gql(`query($orderId:ID!) {
      returnableFulfillments(orderId:$orderId, first:5) {
        nodes { returnableFulfillmentLineItems(first:5) { nodes { quantity fulfillmentLineItem { id } } } }
      }
    }`, { orderId });
    const returnLineItems = available.returnableFulfillments.nodes.flatMap((group: Json) =>
      group.returnableFulfillmentLineItems.nodes.map((line: Json) => ({ fulfillmentLineItemId: line.fulfillmentLineItem.id, quantity: line.quantity })));
    assert.equal(returnLineItems.length, 2);
    const { returnRequest } = await gql(`mutation($input:ReturnRequestInput!) {
      returnRequest(input:$input) { return { id reverseFulfillmentOrders(first:5) { nodes { id } } } userErrors { message } }
    }`, { input: { orderId, returnLineItems } });
    assert.deepEqual(returnRequest.userErrors, []);
    assert.deepEqual(returnRequest.return.reverseFulfillmentOrders.nodes, []);
    const id = returnRequest.return.id;
    const { returnApproveRequest } = await gql(`mutation($id:ID!) {
      returnApproveRequest(input:{id:$id}) {
        return { id requestApprovedAt reverseFulfillmentOrders(first:5) { nodes { ${orderFields} } } }
        userErrors { message }
      }
    }`, { id });
    assert.deepEqual(returnApproveRequest.userErrors, []);
    const groups: Json[] = returnApproveRequest.return.reverseFulfillmentOrders.nodes;
    assert.equal(groups.length, split ? 2 : 1);
    for (const group of groups) {
      assert.equal(group.status, "OPEN");
      assert.equal(group.createdAt, returnApproveRequest.return.requestApprovedAt);
      assert.deepEqual(group.order, { id: orderId });
      assert.equal(group.thirdPartyConfirmation, null);
    }
    assert.deepEqual(groups.flatMap(group => group.lineItems.nodes.map((line: Json) => line.fulfillmentLineItem.id)).sort(),
      returnLineItems.map((line: Json) => line.fulfillmentLineItemId).sort());
    return { id, order, groups };
  }

  test("two shipments have distinct reverse orders, stable cursors and cancellation state", async () => {
    const { id, groups } = await approved(true);
    const query = `query($id:ID!, $after:String) { return(id:$id) {
      reverseFulfillmentOrders(first:1, after:$after, reverse:true) { nodes { id } pageInfo { hasNextPage endCursor } }
    } }`;
    const first = (await gql(query, { id }, reader)).return.reverseFulfillmentOrders;
    assert.deepEqual(first.nodes, [{ id: groups[1].id }]);
    assert.equal(first.pageInfo.hasNextPage, true);
    const last = (await gql(query, { id, after: first.pageInfo.endCursor }, reader)).return.reverseFulfillmentOrders;
    assert.deepEqual(last.nodes, [{ id: groups[0].id }]);
    assert.equal(last.pageInfo.hasNextPage, false);
    const { returnCancel } = await gql(`mutation($id:ID!) {
      returnCancel(id:$id) { return { reverseFulfillmentOrders(first:5) { nodes { id status } } } userErrors { message } }
    }`, { id });
    assert.deepEqual(returnCancel.userErrors, []);
    assert.deepEqual(returnCancel.return.reverseFulfillmentOrders.nodes, groups.map(group => ({ id: group.id, status: "CANCELED" })));
  });

  test("reopening replays the original reverse orders even after a later disposition closes the shipment", async () => {
    const { id, groups: [group] } = await approved(false);
    const closed = await gql(`mutation($id:ID!) {
      returnClose(id:$id) { return { reverseFulfillmentOrders(first:1) { nodes { status } } } userErrors { message } }
    }`, { id });
    assert.deepEqual(closed.returnClose.return.reverseFulfillmentOrders.nodes, [{ status: "CLOSED" }]);
    const reopen = () => gql(`mutation($id:ID!) {
      returnReopen(id:$id) {
        return { reverseFulfillmentOrders(first:1) { nodes { status order { returns(first:1) { nodes {
          reverseFulfillmentOrders(first:1) { nodes { ${orderFields} } }
        } } } } } }
        userErrors { message }
      }
    }`, { id }, ADMIN_TOKEN, "reverse-reopen-1");
    const receipt = await reopen();
    const [snapshot] = receipt.returnReopen.return.reverseFulfillmentOrders.nodes;
    assert.equal(snapshot.status, "OPEN");
    assert.deepEqual(snapshot.order.returns.nodes[0].reverseFulfillmentOrders.nodes, [group]);
    const inputs = group.lineItems.nodes.map((line: Json) => ({
      reverseFulfillmentOrderLineItemId: line.id, quantity: line.totalQuantity, dispositionType: "NOT_RESTOCKED",
    }));
    const { reverseFulfillmentOrderDispose } = await gql(`mutation($inputs:[ReverseFulfillmentOrderDisposeInput!]!) {
      reverseFulfillmentOrderDispose(dispositionInputs:$inputs) { userErrors { message } }
    }`, { inputs });
    assert.deepEqual(reverseFulfillmentOrderDispose.userErrors, []);
    assert.equal((await gql(lookup, { id: group.id })).reverseFulfillmentOrder.status, "CLOSED");
    assert.deepEqual(await reopen(), receipt);
  });

  test("orders, lines and dispositions obey the order window, grants and shop boundary through every lookup", async () => {
    const { order, groups: [group] } = await approved(false);
    const id = group.id;
    const [first, second] = group.lineItems.nodes;
    assert.deepEqual((await gql(lookup, { id }, reader)).reverseFulfillmentOrder, group);
    assert.equal((await gql(lookup, { id: first.id })).reverseFulfillmentOrder, null);
    // The second line is a valid Node but does not name another reverse order.
    assert.equal((await gql(lookup, { id: second.id.replace("OrderLineItem", "Order") })).reverseFulfillmentOrder, null);
    const page = `query($id:ID!, $after:String) {
      reverseFulfillmentOrder(id:$id) { lineItems(first:1, after:$after) { nodes { id fulfillmentLineItem { id } } pageInfo { endCursor } } }
    }`;
    const restricted = (await gql(page, { id }, assigned)).reverseFulfillmentOrder.lineItems;
    assert.deepEqual(restricted.nodes, [{ id: first.id, fulfillmentLineItem: null }]);
    const last = (await gql(page, { id, after: restricted.pageInfo.endCursor }, reader)).reverseFulfillmentOrder.lineItems;
    assert.deepEqual(last.nodes, [{ id: second.id, fulfillmentLineItem: { id: second.fulfillmentLineItem.id } }]);
    const denied = await request(lookup, { id }, ordersOnly);
    assert.equal(denied.errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal(denied.data.reverseFulfillmentOrder, null);
    const dispose = `mutation($input:[ReverseFulfillmentOrderDisposeInput!]!) {
      reverseFulfillmentOrderDispose(dispositionInputs:$input) { userErrors { code message } }
    }`;
    const locationId = gid("Location", w.shop.locationId);
    const restock = { reverseFulfillmentOrderLineItemId: first.id, quantity: first.totalQuantity, dispositionType: "RESTOCKED", locationId };
    assert.deepEqual((await gql(dispose, { input: [restock] })).reverseFulfillmentOrderDispose.userErrors, []);
    const partial = (await gql(lookup, { id }, reader)).reverseFulfillmentOrder;
    assert.equal(partial.status, "OPEN");
    const [disposition] = partial.lineItems.nodes[0].dispositions;
    assert.ok(disposition.createdAt);
    assert.equal(disposition.type, "RESTOCKED");
    assert.equal(disposition.quantity, first.totalQuantity);
    assert.deepEqual(disposition.location, { id: locationId });
    const missing = { reverseFulfillmentOrderLineItemId: second.id, quantity: second.totalQuantity, dispositionType: "MISSING" };
    assert.deepEqual((await gql(dispose, { input: [missing] })).reverseFulfillmentOrderDispose.userErrors, []);
    const closed = (await gql(lookup, { id }, reader)).reverseFulfillmentOrder;
    assert.equal(closed.status, "CLOSED");
    assert.equal(closed.lineItems.nodes[1].dispositions[0].location, null);
    const ids = [id, first.id, disposition.id];
    assert.deepEqual((await gql(nodes, { ids }, reader)).nodes, [
      { __typename: "ReverseFulfillmentOrder", id },
      { __typename: "ReverseFulfillmentOrderLineItem", id: first.id },
      { __typename: "ReverseFulfillmentOrderDisposition", id: disposition.id },
    ]);
    assert.deepEqual((await gql(nodes, { ids }, other)).nodes, [null, null, null]);
    const restrictedLocation = await request(`query($id:ID!) {
      node(id:$id) { ... on ReverseFulfillmentOrderDisposition { quantity location { id } } }
    }`, { id: disposition.id }, assigned);
    assert.equal(restrictedLocation.errors[0].extensions.code, "ACCESS_DENIED");
    assert.deepEqual(restrictedLocation.data.node, { quantity: first.totalQuantity, location: null });
    assert.equal((await gql(lookup, { id }, other)).reverseFulfillmentOrder, null);
    await w.t.pool.query("update base.cm__orders set created_at=now()-interval '61 days' where org_id=$1 and id=$2", [w.shop.orgId, order.id]);
    assert.deepEqual((await gql(nodes, { ids }, reader)).nodes, [null, null, null]);
    assert.equal((await gql(lookup, { id }, reader)).reverseFulfillmentOrder, null);
    assert.deepEqual((await gql(lookup, { id })).reverseFulfillmentOrder, closed);
  });
});
