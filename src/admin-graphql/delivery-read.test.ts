import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { gid } from "../format.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

const shipping = `deliverable { __typename ... on ReverseDeliveryShippingDeliverable {
  tracking { number url carrierName } label { publicFileUrl createdAt updatedAt }
} }`;
const line = `id createdAt quantity dispositions { id type quantity }
  reverseFulfillmentOrderLineItem { id totalQuantity dispositions { type quantity } }`;
const fields = `id createdAt ${shipping} reverseFulfillmentOrder { id }
  reverseDeliveryLineItems(first:5) { nodes { ${line} } }`;
const lookup = `query($id:ID!) { reverseDelivery(id:$id) { ${fields} } }`;

describe("Admin reverse delivery reads", () => {
  let w: OrderWorld;
  let reader: string;
  let ordersOnly: string;
  let other: string;

  before(async () => {
    w = await orderWorld("agqldeliveryread", { stockA: 20 });
    const orgId = w.shop.orgId;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const install = (title: string, scopes: string[]) => withTx(w.db, async tx => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      return (await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false })).token!.token;
    });
    reader = await install("Delivery viewer", ["read_returns"]);
    ordersOnly = await install("Orders viewer", ["read_orders"]);
    other = (await createKey(w.db, { orgId: (await seedShop(w.db)).orgId, kind: "person", role: "owner", display: "Other shop" })).key;
  });
  after(async () => { await w.done(); });

  async function request(query: string, variables: Json, token: string, key?: string) {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": token, ...(key && { "idempotency-key": key }) },
      body: JSON.stringify({ query, variables }),
    });
    assert.equal(res.status, 200);
    return await res.json() as Json;
  }

  async function gql(query: string, variables: Json, token = ADMIN_TOKEN, key?: string) {
    const result = await request(query, variables, token, key);
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return result.data as Json;
  }

  async function open() {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }]);
    await w.ok("POST", `/orders/${order.id}/fulfillments`, {}, 201);
    const orderId = gid("Order", order.legacyId);
    const available = await gql(`query($id:ID!) {
      returnableFulfillments(orderId:$id, first:1) {
        nodes { returnableFulfillmentLineItems(first:5) { nodes { quantity fulfillmentLineItem { id } } } }
      }
    }`, { id: orderId });
    const returnLineItems = available.returnableFulfillments.nodes[0].returnableFulfillmentLineItems.nodes.map((item: Json) =>
      ({ fulfillmentLineItemId: item.fulfillmentLineItem.id, quantity: item.quantity }));
    const { returnCreate } = await gql(`mutation($input:ReturnInput!) {
      returnCreate(returnInput:$input) {
        return { id reverseFulfillmentOrders(first:1) { nodes { id lineItems(first:5) { nodes { id totalQuantity } } } } }
        userErrors { message }
      }
    }`, { input: { orderId, returnLineItems } });
    assert.deepEqual(returnCreate.userErrors, []);
    const [group] = returnCreate.return.reverseFulfillmentOrders.nodes;
    const [pair, single] = group.lineItems.nodes.sort((a: Json, b: Json) => b.totalQuantity - a.totalQuantity);
    return { order, returnId: returnCreate.return.id, groupId: group.id, pair, single };
  }

  async function pack(groupId: string, items: Json[]) {
    const { reverseDeliveryCreateWithShipping: result } = await gql(`mutation($id:ID!, $items:[ReverseDeliveryLineItemInput!]!) {
      reverseDeliveryCreateWithShipping(reverseFulfillmentOrderId:$id, reverseDeliveryLineItems:$items,
        trackingInput:{number:"1Z999AA10123456784"}, labelInput:{fileUrl:"https://labels.example.com/return.pdf"}, notifyCustomer:false) {
        reverseDelivery { ${fields} } userErrors { message }
      }
    }`, { id: groupId, items });
    assert.deepEqual(result.userErrors, []);
    return result.reverseDelivery;
  }

  test("a return can span multiple packages with independent delivery and line cursors", async () => {
    const { groupId, pair, single } = await open();
    const unit = { reverseFulfillmentOrderLineItemId: pair.id, quantity: 1 };
    const first = await pack(groupId, [unit, { reverseFulfillmentOrderLineItemId: single.id, quantity: 1 }]);
    const second = await pack(groupId, [unit]);
    assert.notEqual(first.id, second.id);
    assert.equal(first.reverseFulfillmentOrder.id, groupId);
    const { tracking, label } = first.deliverable;
    assert.equal(first.deliverable.__typename, "ReverseDeliveryShippingDeliverable");
    assert.equal(tracking.carrierName, "UPS");
    assert.equal(tracking.number, "1Z999AA10123456784");
    assert.match(tracking.url, /^https:\/\/www\.ups\.com\//);
    assert.equal(label.publicFileUrl, "https://labels.example.com/return.pdf");
    assert.ok(label.createdAt && label.updatedAt);
    const page = `query($id:ID!, $after:String) { reverseFulfillmentOrder(id:$id) {
      reverseDeliveries(first:1, after:$after, reverse:true) { edges { cursor node { ${fields} } } pageInfo { hasNextPage } }
    } }`;
    const latest = (await gql(page, { id: groupId })).reverseFulfillmentOrder.reverseDeliveries;
    assert.equal(latest.pageInfo.hasNextPage, true);
    assert.deepEqual(latest.edges[0].node, second);
    const earlier = (await gql(page, { id: groupId, after: latest.edges[0].cursor })).reverseFulfillmentOrder.reverseDeliveries;
    assert.equal(earlier.pageInfo.hasNextPage, false);
    assert.deepEqual(earlier.edges[0].node, first);
    const back = `query($id:ID!, $before:String) { reverseDelivery(id:$id) {
      reverseDeliveryLineItems(last:1, before:$before) { edges { node { ${line} } cursor } }
    } }`;
    const last = (await gql(back, { id: first.id })).reverseDelivery.reverseDeliveryLineItems.edges[0];
    assert.equal(last.node.reverseFulfillmentOrderLineItem.id, single.id);
    const preceding = (await gql(back, { id: first.id, before: last.cursor })).reverseDelivery.reverseDeliveryLineItems.edges[0];
    assert.equal(preceding.node.reverseFulfillmentOrderLineItem.id, pair.id);
    assert.notEqual(preceding.node.id, second.reverseDeliveryLineItems.nodes[0].id);
    const disposed = await gql(`mutation($id:ID!) {
      reverseFulfillmentOrderDispose(dispositionInputs:[{reverseFulfillmentOrderLineItemId:$id, quantity:1, dispositionType:MISSING}]) {
        userErrors { message }
      }
    }`, { id: pair.id });
    assert.deepEqual(disposed.reverseFulfillmentOrderDispose.userErrors, []);
    for (const { id } of [first, second]) {
      const [item] = (await gql(lookup, { id })).reverseDelivery.reverseDeliveryLineItems.nodes;
      assert.equal(item.dispositions.length, id === first.id ? 1 : 0);
      if (id === first.id) {
        const [saved] = item.dispositions;
        assert.equal(saved.type, "MISSING");
        assert.equal(saved.quantity, 1);
        assert.deepEqual((await gql(`query($id:ID!){ node(id:$id) {
          ... on ReverseFulfillmentOrderDisposition { id type quantity }
        } }`, { id: saved.id })).node, saved);
      }
      assert.deepEqual(item.reverseFulfillmentOrderLineItem.dispositions, [{ type: "MISSING", quantity: 1 }]);
    }
  });

  test("both node types follow the return grant, order window and shop, including aliases", async () => {
    const { order, groupId } = await open();
    const delivery = await pack(groupId, []);
    const [item] = delivery.reverseDeliveryLineItems.nodes;
    const ids = [delivery.id, item.id];
    const query = `query($ids:[ID!]!, $delivery:ID!, $line:ID!) {
      package: reverseDelivery(id:$delivery) { id }
      wrong: reverseDelivery(id:$line) { id }
      nodes(ids:$ids) { __typename id ... on ReverseDeliveryLineItem { quantity } }
    }`;
    const vars = { ids, delivery: delivery.id, line: item.id };
    const visible = await gql(query, vars, reader);
    assert.deepEqual(visible, {
      package: { id: delivery.id }, wrong: null,
      nodes: [{ __typename: "ReverseDelivery", id: delivery.id }, { __typename: "ReverseDeliveryLineItem", id: item.id, quantity: item.quantity }],
    });
    const denied = await request(lookup, { id: delivery.id }, ordersOnly);
    assert.equal(denied.errors[0].extensions.code, "ACCESS_DENIED");
    assert.equal(denied.data.reverseDelivery, null);
    const hidden = { package: null, wrong: null, nodes: [null, null] };
    assert.deepEqual(await gql(query, vars, other), hidden);
    await w.t.pool.query("update base.cm__orders set created_at=now()-interval '61 days' where org_id=$1 and id=$2", [w.shop.orgId, order.id]);
    assert.deepEqual(await gql(query, vars, reader), hidden);
    assert.deepEqual((await gql(lookup, { id: delivery.id })).reverseDelivery, delivery);
  });

  test("a reopened return keeps its original package metadata through a later label change", async () => {
    const { returnId, groupId } = await open();
    const delivery = await pack(groupId, []);
    const close = await gql(`mutation($id:ID!) { returnClose(id:$id) { userErrors { message } } }`, { id: returnId });
    assert.deepEqual(close.returnClose.userErrors, []);
    const reopen = () => gql(`mutation($id:ID!) {
      returnReopen(id:$id) { return { reverseFulfillmentOrders(first:1) { nodes {
        reverseDeliveries(first:1) { nodes { ${fields} } }
      } } } userErrors { message } }
    }`, { id: returnId }, ADMIN_TOKEN, "delivery-reopen-1");
    const receipt = await reopen();
    assert.deepEqual(receipt.returnReopen.return.reverseFulfillmentOrders.nodes[0].reverseDeliveries.nodes, [delivery]);
    const result = await gql(`mutation($id:ID!) {
      reverseDeliveryShippingUpdate(reverseDeliveryId:$id, labelInput:{fileUrl:"https://labels.example.com/reissue.pdf"}, notifyCustomer:false) {
        reverseDelivery { ${fields} } userErrors { message }
      }
    }`, { id: delivery.id });
    assert.deepEqual(result.reverseDeliveryShippingUpdate.userErrors, []);
    const updated = (await gql(lookup, { id: delivery.id })).reverseDelivery;
    assert.equal(updated.deliverable.label.publicFileUrl, "https://labels.example.com/reissue.pdf");
    assert.deepEqual(updated.deliverable.tracking, delivery.deliverable.tracking);
    assert.deepEqual(await reopen(), receipt);
  });
});
