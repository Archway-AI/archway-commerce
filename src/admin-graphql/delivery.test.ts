import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createAdminApiClient } from "@shopify/admin-api-client";
import { createApp, installApp } from "../apps/store.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { withTx } from "../db/client.ts";
import { settleBackgroundEmails, deliverEmails } from "../email/deliver.ts";
import { gid } from "../format.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

const shipping = `deliverable { ... on ReverseDeliveryShippingDeliverable {
  label { createdAt updatedAt publicFileUrl } tracking { number url carrierName }
} }`;
const packet = `id createdAt ${shipping} reverseDeliveryLineItems(first: 5) { nodes {
  id quantity reverseFulfillmentOrderLineItem { id }
} }`;
const result = `reverseDelivery { ${packet} reverseFulfillmentOrder {
  id status reverseDeliveries(first: 5) { nodes { ${packet} } }
} } userErrors { field message code }`;
const create = `mutation($id:ID!, $items:[ReverseDeliveryLineItemInput!]!, $tracking:ReverseDeliveryTrackingInput, $label:ReverseDeliveryLabelInput, $notify:Boolean) {
  result: reverseDeliveryCreateWithShipping(reverseFulfillmentOrderId:$id, reverseDeliveryLineItems:$items, trackingInput:$tracking,
    labelInput:$label, notifyCustomer:$notify) { ${result} }
}`;
const update = `mutation($id:ID!, $tracking:ReverseDeliveryTrackingInput, $label:ReverseDeliveryLabelInput, $notify:Boolean) {
  result: reverseDeliveryShippingUpdate(reverseDeliveryId:$id, trackingInput:$tracking, labelInput:$label, notifyCustomer:$notify) { ${result} }
}`;
const read = `query($id:ID!) { reverseDelivery(id:$id) { ${packet} } }`;
const label = { fileUrl: "https://carrier.example/return-label.pdf?order=17&parcel=1" };
const tracking = { number: "1Z999AA10123456784", url: "https://carrier.example/returns/parcel" };
const topic = "reverse_deliveries/attach_deliverable";

describe("Reverse delivery shipping with the Shopify Admin API client", () => {
  let w: OrderWorld;
  let agent: string;
  before(async () => {
    w = await orderWorld("deliverywrites", { stockA: 80 });
    const orgId = w.shop.orgId;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Owner" });
    agent = (await createKey(w.db, { orgId, kind: "agent", display: "Returns assistant", onBehalfOf: owner.id })).key;
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  async function gql(query: string, variables: Json, key?: string, token = ADMIN_TOKEN, hold = false) {
    const client = createAdminApiClient({
      storeDomain: "archway-test.myshopify.com", accessToken: token, apiVersion: "2026-10",
      customFetchApi: async (url, init) => {
        const headers = new Headers(init?.headers);
        if (key) headers.set("idempotency-key", key);
        if (hold) headers.set("x-archway-approval", "required");
        return w.app.request(new URL(url.toString()).pathname, { ...init, headers });
      },
    });
    const response = await client.request<Json>(query, { variables });
    assert.equal(response.errors, undefined, JSON.stringify(response.errors));
    return response.data!;
  }

  async function available() {
    const order = await w.place([{ variant: w.shop.A, quantity: 3 }]);
    await w.ok("POST", `/orders/${order.id}/fulfillments`, {}, 201);
    const orderId = gid("Order", order.legacyId);
    const { returnableFulfillments } = await gql(`query($orderId:ID!) {
      returnableFulfillments(orderId:$orderId,first:1) { nodes {
        returnableFulfillmentLineItems(first:5) { nodes { quantity fulfillmentLineItem { id } } }
      } }
    }`, { orderId });
    const [item] = returnableFulfillments.nodes[0].returnableFulfillmentLineItems.nodes;
    const start = async () => (await gql(`mutation($input:ReturnInput!) {
      returnCreate(returnInput:$input) { return { id returnLineItems(first:1) { nodes { id } } reverseFulfillmentOrders(first:1) { nodes {
        id status lineItems(first:1) { nodes { id } } reverseDeliveries(first:5) { nodes { id } }
      } } } userErrors { message } }
    }`, { input: { orderId, returnLineItems: [{ fulfillmentLineItemId: item.fulfillmentLineItem.id, quantity: item.quantity }] } }, "start-" + order.id)).returnCreate;
    const returnCreate = await start();
    assert.deepEqual(returnCreate.userErrors, []);
    const [group] = returnCreate.return.reverseFulfillmentOrders.nodes;
    const line = { reverseFulfillmentOrderLineItemId: group.lineItems.nodes[0].id, quantity: 1 };
    return { order, id: group.id as string, returnId: returnCreate.return.id as string, line, returnCreate, start };
  }

  async function notices(email: string | null) {
    await settleBackgroundEmails();
    await deliverEmails(w.db, w.email);
    return w.mailbox.sent.filter(item => item.to === email && /Return (label|instructions)/i.test(item.subject));
  }

  test("the empty list packs the shipment, email defaults on, and replay preserves the earlier nested package list", async () => {
    const { order, id, returnId, start, returnCreate } = await available();
    const count = (await w.events(topic)).length;
    const stock = await w.level(w.shop.A.id);
    const initial = async () => (await gql(create, { id, items: [], label, tracking }, "all-units")).result;
    const saved = await initial();
    assert.deepEqual(saved.userErrors, []);
    const first = saved.reverseDelivery;
    assert.deepEqual(first.reverseDeliveryLineItems.nodes.map((line: Json) => line.quantity), [3]);
    assert.equal(first.deliverable.tracking.number, tracking.number);
    assert.equal(first.deliverable.label.publicFileUrl, label.fileUrl);
    const [mail] = await notices(order.email);
    assert.ok(mail);
    assert.match(mail.html, /return-label\.pdf/);
    assert.match(mail.html, /Track your return/);
    assert.match(mail.html, /1Z999AA10123456784/);

    const change = async () => (await gql(update, { id: first.id, tracking: { number: "replacement" }, notify: false }, "correction")).result;
    const second = await change();
    assert.deepEqual(second.userErrors, []);
    assert.deepEqual(second.reverseDelivery.deliverable.label, first.deliverable.label);
    assert.equal(second.reverseDelivery.deliverable.tracking.url, null);
    assert.equal(second.reverseDelivery.deliverable.tracking.number, "replacement");
    const last = (await gql(update, { id: first.id, label: { fileUrl: "https://carrier.example/updated" } }, "new-label")).result;
    assert.deepEqual(last.userErrors, []);
    assert.equal(last.reverseDelivery.deliverable.tracking.number, "replacement");
    assert.equal(last.reverseDelivery.deliverable.label.createdAt, first.deliverable.label.createdAt);
    assert.deepEqual(await change(), second);
    assert.deepEqual(await initial(), saved);
    assert.deepEqual(await start(), returnCreate);
    assert.equal((await notices(order.email)).length, 2);
    assert.equal((await w.events(topic)).length, count + 3);
    assert.deepEqual(await w.level(w.shop.A.id), stock);
    const current = (await gql(read, { id: first.id })).reverseDelivery;
    assert.equal(current.deliverable.label.publicFileUrl, "https://carrier.example/updated");
    const cancel = (await gql("mutation($id:ID!){ returnCancel(id:$id){ return { id } userErrors { code } } }", { id: returnId })).returnCancel;
    assert.equal(cancel.userErrors[0].code, "INVALID_STATE");
    assert.ok((await gql(create, { id, items: [], label }, "another-package")).result.userErrors.length);
    assert.ok((await gql(update, { id: first.id, label }, "correction")).result.userErrors.length);
    assert.deepEqual((await gql(read, { id: first.id })).reverseDelivery, current);
  });

  test("tracking-only instructions omit label claims, restricted reads hide protected links, and missing email is silent", async () => {
    const { order, id, line } = await available();
    const result = (await gql(create, { id, items: [line], tracking }, "tracking-only")).result;
    assert.deepEqual(result.userErrors, []);
    const [mail] = await notices(order.email);
    assert.match(mail.subject, /Return instructions/);
    assert.match(mail.html, /carrier.example\/returns\/parcel/);
    assert.doesNotMatch(mail.html, /Print your return label|Your return label is ready/);
    const vars = { id: result.reverseDelivery.id };
    const hidden = (await gql(read, vars, undefined, agent)).reverseDelivery;
    assert.equal(hidden.id, vars.id);
    assert.deepEqual(hidden.deliverable, { label: null, tracking: null });
    await w.t.pool.query("update base.cm__orders set email=null where org_id=$1 and id=$2", [w.shop.orgId, order.id]);
    assert.deepEqual((await gql(update, { ...vars, label }, "no-recipient")).result.userErrors, []);
    assert.equal((await notices(order.email)).length, 1);
  });

  test("warehouse inspection suppresses any later instructions for the parcel even while the return is open", async () => {
    const { id, order, line, start, returnCreate } = await available();
    const { reverseDelivery } = (await gql(create, { id, items: [line], label }, "before-inspection")).result;
    assert.equal((await notices(order.email)).length, 1);
    const disposed = await gql(`mutation($inputs:[ReverseFulfillmentOrderDisposeInput!]!) {
      reverseFulfillmentOrderDispose(dispositionInputs:$inputs){ userErrors { message } }
    }`, { inputs: [{ ...line, dispositionType: "RESTOCKED", locationId: gid("Location", w.shop.locationId) }] });
    assert.deepEqual(disposed.reverseFulfillmentOrderDispose.userErrors, []);
    const event = (await w.rendered("reverse_fulfillment_orders/dispose")).at(-1)!;
    assert.equal(event.body.dispositions[0].reverse_delivery_line_item.admin_graphql_api_id, reverseDelivery.reverseDeliveryLineItems.nodes[0].id);
    await settleBackgroundEmails();
    const correction = await gql(update, { id: reverseDelivery.id, tracking }, "after-inspection");
    assert.equal(correction.result.userErrors[0].code, "INVALID_STATE");
    const retry = await w.t.pool.query(`update base.cm__outbox set delivered_at=null, attempts=0, next_attempt_at=now()
      where org_id=$1 and topic=$2 and payload->>'order_id'=$3 returning id`, [w.shop.orgId, topic, order.id]);
    assert.equal(retry.rowCount, 1);
    assert.equal((await notices(order.email)).length, 1);
    const [row] = (await w.t.pool.query("select delivered_at from base.cm__outbox where org_id=$1 and id=$2",
      [w.shop.orgId, retry.rows[0].id])).rows;
    assert.ok(row.delivered_at);
    assert.deepEqual(await start(), returnCreate);
  });

  test("physical receipt before inspection stops delayed notices and further shipping", async () => {
    const { id, order, line, start, returnCreate } = await available();
    const { reverseDelivery } = (await gql(create, { id, items: [line], label }, "before-receipt")).result;
    assert.equal((await notices(order.email)).length, 1);
    const returnId = returnCreate.return.id;
    const moved = (await gql(`mutation($input:ReturnProcessInput!) {
      returnProcess(input:$input) { userErrors { code message } }
    }`, { input: { returnId, returnLineItems: [{ id: returnCreate.return.returnLineItems.nodes[0].id, quantity: 3 }] } }, "received")).returnProcess;
    assert.deepEqual(moved.userErrors, []);
    const excess = (await gql(create, { id, items: [line], label }, "already-received")).result;
    assert.equal(excess.reverseDelivery, null);
    await settleBackgroundEmails();
    const correction = await gql(update, { id: reverseDelivery.id, tracking }, "after-receipt");
    assert.equal(correction.result.userErrors[0].code, "INVALID_STATE");
    const retry = await w.t.pool.query(`update base.cm__outbox set delivered_at=null, attempts=0, next_attempt_at=now()
      where org_id=$1 and topic=$2 and payload->>'order_id'=$3 returning id`, [w.shop.orgId, topic, order.id]);
    assert.equal(retry.rowCount, 1);
    assert.equal((await notices(order.email)).length, 1);
    const [row] = (await w.t.pool.query("select delivered_at from base.cm__outbox where org_id=$1 and id=$2",
      [w.shop.orgId, retry.rows[0].id])).rows;
    assert.ok(row.delivered_at);
    assert.deepEqual(await start(), returnCreate);
  });

  test("a delayed first label is never mailed after a correction with notices disabled", async () => {
    const { id, order } = await available();
    const first = (await gql(create, { id, items: [], label }, "delayed")).result.reverseDelivery;
    assert.equal((await notices(order.email)).length, 1);
    const correction = await gql(update, { id: first.id, notify: false, label: { fileUrl: "https://carrier.example/correct" } }, "silent");
    assert.deepEqual(correction.result.userErrors, []);
    await settleBackgroundEmails();
    const retry = await w.t.pool.query(`update base.cm__outbox set delivered_at=null, attempts=0, next_attempt_at=now()
      where org_id=$1 and topic=$2 and payload->>'order_id'=$3 and payload->>'delivery_version'='1' returning id`,
      [w.shop.orgId, topic, order.id]);
    assert.equal(retry.rowCount, 1);
    assert.equal((await notices(order.email)).length, 1);
    const [row] = (await w.t.pool.query("select delivered_at from base.cm__outbox where org_id=$1 and id=$2",
      [w.shop.orgId, retry.rows[0].id])).rows;
    assert.ok(row.delivered_at);
  });

  test("customer erasure strips the stored shipment and event without changing another order", async () => {
    const { id, order } = await available();
    const other = await available();
    const original = (await gql(create, { id, items: [], label, tracking, notify: false }, "erase-label")).result.reverseDelivery;
    const kept = (await gql(create, { id: other.id, items: [], label, notify: false }, "keep-label")).result.reverseDelivery;
    await settleBackgroundEmails();
    const orgId = w.shop.orgId;
    assert.ok(order.customerId);
    const event = (await w.events(topic)).find(item => item.order_id === order.id)!;
    assert.equal(event.shipping_deliverable.label.public_file_url, label.fileUrl);
    await withTx(w.db, tx => redactCustomer(tx, orgId, order.customerId!, { by: "owner", reason: "test" }, true, new Date()), { orgId });
    const after = (await gql(read, { id: original.id })).reverseDelivery;
    assert.deepEqual(after.deliverable, { label: null, tracking: null });
    const scrubbed = (await w.events(topic)).find(item => item.id === event.id);
    assert.deepEqual(scrubbed, { id: event.id, redacted: true });
    const [request] = (await w.t.pool.query(`select params, execution_result from base.cm__gov_requests
      where org_id=$1 and idempotency_key='erase-label'`, [orgId])).rows;
    assert.ok(request);
    assert.doesNotMatch(JSON.stringify(request), /carrier\.example|1Z999AA/);
    assert.deepEqual((await gql(read, { id: kept.id })).reverseDelivery.deliverable, kept.deliverable);
  });

  test("mixed shipments, malformed URLs and invalid quantities cannot create partial packages", async () => {
    const one = await available();
    const other = await available();
    const count = (await w.events(topic)).length;
    for (const [i, variables] of [
      { items: [one.line, other.line] }, { items: [{ ...one.line, quantity: 4 }] },
      { items: [one.line, one.line] }, { items: [{ ...one.line, quantity: 0 }] },
      { items: [], label: { fileUrl: "javascript:invalid" } },
      { items: [], tracking: { url: "https://user@carrier.example/file" } },
      { items: [], tracking: {} }, { items: [], id: one.returnId },
    ].entries()) {
      const result = (await gql(create, { id: one.id, ...variables }, "invalid-" + i)).result;
      assert.equal(result.reverseDelivery, null);
      assert.equal(result.userErrors.length, 1);
      assert.ok(result.userErrors[0].field?.length);
    }
    assert.equal((await w.events(topic)).length, count);
  });

  test("stale approval and lost app permission cannot publish shipping instructions", async () => {
    const { orgId } = w.shop;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const { appId, token } = await withTx(w.db, async tx => {
      const scopes = ["write_returns"];
      const app = await createApp(tx, orgId, { title: "Returns service", kind: "custom", scopes }, "test");
      const grant = await installApp(tx, orgId, app.id, scopes, { display: "Owner", keyId: owner.id }, { merge: false });
      return { appId: app.id, token: grant.token!.token };
    });
    const { order, id, line } = await available();
    const { reverseDelivery } = (await gql(create, { id, items: [line], tracking, notify: false }, "initial")).result;
    const count = (await w.events(topic)).length;
    for (const key of ["stale-shipping", "lost-grant"]) {
      const mutation = `mutation($id:ID!, $label:ReverseDeliveryLabelInput!) {
        reverseDeliveryShippingUpdate(reverseDeliveryId:$id,labelInput:$label) { userErrors { code message } }
      }`;
      const pending = (await gql(mutation, { id: reverseDelivery.id, label }, key, token, true)).reverseDeliveryShippingUpdate;
      assert.equal(pending.userErrors[0].code, "PENDING_APPROVAL");
      if (key === "stale-shipping") {
        const result = (await gql(update, { id: reverseDelivery.id, tracking: { number: "new" }, notify: false }, "new-tracking")).result;
        assert.deepEqual(result.userErrors, []);
      } else {
        await w.t.pool.query("update base.cm__app_installations set granted_scopes=array['read_returns'] where org_id=$1 and app_id=$2", [orgId, appId]);
      }
      const [request] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id=$1 and idempotency_key=$2", [orgId, key])).rows;
      const decision = await w.admin("POST", `/approvals/${request.id}/approve`, {});
      assert.equal(decision.json.approval.status, "failed");
    }
    assert.equal((await notices(order.email)).length, 0);
    assert.equal((await w.events(topic)).length, count + 1);
    assert.equal((await gql(read, { id: reverseDelivery.id })).reverseDelivery.deliverable.label, null);
  });
});
