import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createAdminApiClient } from "@shopify/admin-api-client";
import { createApp, installApp } from "../apps/store.ts";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { gid } from "../format.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

const selection = `id name status totalQuantity closedAt requestApprovedAt decline { reason note }
  returnLineItems(first: 5) { nodes { id quantity processableQuantity processedQuantity unprocessedQuantity
    customerNote returnReasonNote returnReasonDefinition { id handle } } }`;
const payload = `return { ${selection} } userErrors { code field message }`;
const request = `mutation($input: ReturnRequestInput!) { returnRequest(input: $input) { ${payload} } }`;
const create = `mutation($input: ReturnInput!) { returnCreate(returnInput: $input) { ${payload} } }`;
const read = `query($id: ID!) { return(id: $id) { ${selection} } }`;
const available = `query($orderId: ID!) { returnableFulfillments(orderId: $orderId, first: 5) {
  nodes { id fulfillment { id } returnableFulfillmentLineItems(first: 5) { nodes { quantity fulfillmentLineItem { id quantity } } } }
} }`;

describe("Admin returns", () => {
  let w: OrderWorld;
  let reader: string;
  let writer: string;
  let assigned: string;
  let merchant: string;
  let returnsOnly: string;
  let outsider: string;

  before(async () => {
    w = await orderWorld("agqlreturns", { stockA: 50 });
    const orgId = w.shop.orgId;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    const install = (title: string, scopes: string[]) => withTx(w.db, async (tx) => {
      const app = await createApp(tx, orgId, { title, kind: "custom", scopes }, "test");
      return (await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false })).token!.token;
    });
    reader = await install("Return viewer", ["read_returns", "read_orders"]);
    writer = await install("Returns desk", ["write_returns", "read_orders"]);
    assigned = await install("Warehouse returns", ["read_returns", "read_assigned_fulfillment_orders"]);
    merchant = await install("Shop returns", ["read_returns", "read_merchant_managed_fulfillment_orders"]);
    returnsOnly = await install("Returns intake", ["write_returns"]);
    const other = await seedShop(w.db);
    outsider = (await createKey(w.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
  });
  after(async () => { await w.done(); });

  function client(accessToken: string, key?: string) {
    return createAdminApiClient({
      storeDomain: "archway-test.myshopify.com", accessToken, apiVersion: "2026-10",
      customFetchApi: async (url, init) => {
        const headers = new Headers(init?.headers);
        if (key) headers.set("idempotency-key", key);
        return w.app.request(new URL(url.toString()).pathname, { ...init, headers });
      },
    });
  }
  async function gql(query: string, variables: Json, token: string = ADMIN_TOKEN, key?: string) {
    const result = await client(token, key).request<Json>(query, { variables });
    assert.equal(result.errors, undefined, JSON.stringify(result.errors));
    return result.data!;
  }
  async function shipped(quantity: number, ship: number) {
    const order = await w.place([{ variant: w.shop.A, quantity }]);
    const [{ id: orderLineId }] = (await w.t.pool.query("select id from base.cm__order_lines where order_id=$1", [order.id])).rows;
    const send = (count: number) => w.ok("POST", `/orders/${order.id}/fulfillments`, { provider: "manual", lines: [{ orderLineId, quantity: count }] }, 201);
    await send(ship);
    const orderId = gid("Order", order.legacyId);
    const { returnableFulfillments } = await gql(available, { orderId }, reader);
    const [shipment] = returnableFulfillments.nodes;
    assert.ok(shipment, JSON.stringify(returnableFulfillments));
    const [line] = shipment.returnableFulfillmentLineItems.nodes;
    assert.equal(line.quantity, ship);
    assert.equal(line.fulfillmentLineItem.quantity, ship);
    return { order, orderId, send, shipment, item: { fulfillmentLineItemId: line.fulfillmentLineItem.id, quantity: 1 } };
  }

  test("returnable shipments follow the same location grants as direct fulfillment reads", async () => {
    const { orderId, shipment, item } = await shipped(1, 1);
    const ids = { orderId, id: shipment.id, fulfillment: shipment.fulfillment.id };
    const query = `query($orderId: ID!, $id: ID!, $fulfillment: ID!) {
      fulfillment(id: $fulfillment) { id }
      returnableFulfillment(id: $id) { fulfillment { id trackingInfo { number } } }
      node(id: $id) { id }
      returnableFulfillments(orderId: $orderId, first: 5) {
        nodes { returnableFulfillmentLineItems(first: 5) { nodes { fulfillmentLineItem { id } } } }
      }
    }`;
    assert.deepEqual(await gql(query, ids, assigned), {
      fulfillment: null, returnableFulfillment: null, node: null, returnableFulfillments: { nodes: [] },
    });
    assert.deepEqual(await gql(query, ids, merchant), await gql(query, ids, reader));
    const lookup = `query($id: ID!) { returnableFulfillment(id: $id) { id } }`;
    assert.equal((await gql(lookup, { id: shipment.id }, returnsOnly)).returnableFulfillment, null);
    const input = { orderId, returnLineItems: [item] };
    const result = (await gql(request, { input }, returnsOnly)).returnRequest;
    assert.deepEqual(result.userErrors, []);
    assert.equal((await gql(read, { id: result.return.id }, returnsOnly)).return.status, "REQUESTED");
  });

  test("a return request reserves shipped units exactly once, obeys permissions and moves through approval and closure", async () => {
    const { orderId, shipment, item } = await shipped(3, 2);
    const readShipment = await gql(`query($id: ID!) {
      returnableFulfillment(id: $id) { id fulfillment { id } }
    }`, { id: shipment.id });
    assert.equal(readShipment.returnableFulfillment.fulfillment.id, shipment.fulfillment.id);
    const reasons = await gql(`{ returnReasonDefinitions(handles: ["defective"], first: 2) { nodes { id handle } } }`, {}, reader);
    const [reason] = reasons.returnReasonDefinitions.nodes;
    const input = { orderId, returnLineItems: [{ ...item, returnReasonDefinitionId: reason.id, customerNote: "Torn corner" }] };
    assert.ok((await client(reader).request(request, { variables: { input } })).errors);
    const result = (await gql(request, { input }, ADMIN_TOKEN, "return-request-01")).returnRequest;
    assert.deepEqual(result.userErrors, []);
    assert.deepEqual((await gql(request, { input }, ADMIN_TOKEN, "return-request-01")).returnRequest, result);
    const ret = result.return;
    assert.equal(ret.status, "REQUESTED");
    assert.equal(ret.totalQuantity, 1);
    const [line] = ret.returnLineItems.nodes;
    assert.equal(line.customerNote, "Torn corner");
    assert.deepEqual(line.returnReasonDefinition, reason);
    const id = ret.id;
    const refs = { ids: [id, line.id, shipment.id] };
    const nodes = `query($ids: [ID!]!) { nodes(ids: $ids) { __typename id ... on ReturnLineItem { customerNote } } }`;
    const resolved = await gql(nodes, refs, reader);
    assert.deepEqual(resolved.nodes, [
      { __typename: "Return", id }, { __typename: "ReturnLineItem", id: line.id, customerNote: null },
      { __typename: "ReturnableFulfillment", id: shipment.id },
    ]);
    assert.deepEqual((await gql(nodes, refs, outsider)).nodes, [null, null, null]);
    const [redacted] = (await gql(read, { id }, reader)).return.returnLineItems.nodes;
    assert.equal(redacted.customerNote, null);
    assert.equal(redacted.returnReasonNote, "");
    assert.equal((await gql(read, { id }, outsider)).return, null);
    const remaining = (await gql(available, { orderId })).returnableFulfillments.nodes[0];
    assert.equal(remaining.returnableFulfillmentLineItems.nodes[0].quantity, 1);
    const approved = (await gql(`mutation($id: ID!) { returnApproveRequest(input: { id: $id }) { ${payload} } }`, { id })).returnApproveRequest;
    assert.deepEqual(approved.userErrors, []);
    assert.equal(approved.return.status, "OPEN");
    assert.ok(approved.return.requestApprovedAt);
    assert.equal(approved.return.returnLineItems.nodes[0].processableQuantity, 1);
    const closed = (await gql(`mutation($id: ID!) { returnClose(id: $id) { ${payload} } }`, { id })).returnClose;
    assert.deepEqual(closed.userErrors, []);
    assert.equal(closed.return.status, "CLOSED");
    assert.ok(closed.return.closedAt);
    const history = await gql(`query($orderId: ID!) { order(id: $orderId) { returns(first: 3, query: "status:closed") { nodes { id } } } }`, { orderId });
    assert.deepEqual(history.order.returns.nodes, [{ id }]);
  });

  test("declining releases capacity, creation checks approval and preserves a decimal shipping fee", async () => {
    const { order, orderId, item } = await shipped(1, 1);
    const input = { orderId, returnLineItems: [item] };
    const submitted = (await gql(request, { input })).returnRequest;
    const id = submitted.return.id;
    assert.deepEqual((await gql(available, { orderId })).returnableFulfillments.nodes, []);
    const decline = `mutation($input: ReturnDeclineRequestInput!) { returnDeclineRequest(input: $input) { ${payload} } }`;
    const reject = { id, declineReason: "OTHER", declineNote: "Incorrect item requested" };
    const unsupported = await gql(decline, { input: { ...reject, notifyCustomer: true } });
    assert.equal(unsupported.returnDeclineRequest.userErrors[0].code, "INVALID");
    assert.equal((await gql(read, { id })).return.status, "REQUESTED");
    const result = (await gql(decline, { input: reject })).returnDeclineRequest;
    assert.deepEqual(result.userErrors, []);
    assert.equal(result.return.status, "DECLINED");
    assert.deepEqual(result.return.decline, { reason: "OTHER", note: reject.declineNote });
    assert.equal((await gql(read, { id }, reader)).return.decline.note, null);
    const args = { input: { ...input, returnShippingFee: { amount: { amount: "1.25", currencyCode: "CAD" } } } };
    const pending = (await gql(create, args, writer)).returnCreate;
    assert.equal(pending.userErrors[0].code, "PENDING_APPROVAL");
    assert.equal((await gql(available, { orderId })).returnableFulfillments.nodes.length, 1);
    const created = (await gql(create, args)).returnCreate;
    assert.deepEqual(created.userErrors, []);
    assert.equal(created.return.status, "OPEN");
    const records = await w.t.pool.query("select return_shipping_fee_minor from base.cm__returns where order_id=$1 and status='open'", [order.id]);
    assert.deepEqual(records.rows, [{ return_shipping_fee_minor: "125" }]);
    assert.deepEqual((await gql(available, { orderId })).returnableFulfillments.nodes, []);
  });

  test("fulfillment identity, quantity, cross-shop access and the app order window are enforced", async () => {
    const first = await shipped(3, 1);
    const second = await shipped(1, 1);
    const start = (item: Json, token = ADMIN_TOKEN) => gql(request, { input: { orderId: first.orderId, returnLineItems: [item] } }, token);
    assert.equal((await start(first.item, outsider)).returnRequest.userErrors[0].code, "NOT_FOUND");
    const wrongItem = (await start(second.item)).returnRequest.userErrors[0];
    assert.equal(wrongItem.code, "NOT_FOUND");
    assert.deepEqual(wrongItem.field, ["input", "returnLineItems", "0", "fulfillmentLineItemId"]);
    assert.equal((await start({ ...first.item, quantity: 2 })).returnRequest.return, null);
    assert.equal((await start({ ...first.item, returnReasonDefinitionId: "unknown" })).returnRequest.userErrors[0].code, "INVALID");
    const [a, b] = await Promise.all([start(first.item), start(first.item)]);
    assert.equal([a, b].filter((x) => x.returnRequest.return !== null).length, 1);
    assert.equal([a, b].filter((x) => x.returnRequest.userErrors.length > 0).length, 1);
    const live = a.returnRequest.return ?? b.returnRequest.return;
    const id = live.id;
    await w.t.pool.query("update base.cm__orders set created_at=now()-interval '61 days' where id=$1", [first.order.id]);
    assert.equal((await gql(read, { id }, reader)).return, null);
    const nodes = await gql(`query($ids: [ID!]!) { nodes(ids: $ids) { id } }`, {
      ids: [id, live.returnLineItems.nodes[0].id, first.shipment.id],
    }, reader);
    assert.deepEqual(nodes.nodes, [null, null, null]);
    assert.equal((await start(first.item, writer)).returnRequest.userErrors[0].code, "NOT_FOUND");
    assert.equal((await gql(read, { id })).return.id, id);
  });

  for (const [action, mutation] of [["returnRequest", request], ["returnCreate", create]] as const) {
    test(`${action} replays the original claim after a second shipment without accepting another claim`, async () => {
      const { order, orderId, item, send } = await shipped(3, 2);
      const token = action === "returnRequest" ? returnsOnly : ADMIN_TOKEN;
      const key = `partial-${action}`;
      const input = { orderId, returnLineItems: [item] };
      const submit = async (body = input, idempotencyKey = key) => (await gql(mutation, { input: body }, token, idempotencyKey))[action];
      const original = await submit();
      assert.deepEqual(original.userErrors, []);
      await send(1);
      assert.deepEqual(await submit(), original);
      const changed = await submit({ orderId, returnLineItems: [{ ...item, quantity: 2 }] });
      assert.equal(changed.return, null);
      assert.match(changed.userErrors[0].message, /idempotency key/i);
      assert.equal((await submit(input, `${key}-new`)).userErrors[0].code, "NOT_FOUND");
      assert.equal((await gql(mutation, { input }, writer, key))[action].userErrors[0].code, "NOT_FOUND");
      const denied = await client(reader, key).request(mutation, { variables: { input } });
      assert.equal(denied.errors?.graphQLErrors?.[0].extensions?.code, "ACCESS_DENIED");
      const history = await gql(`query($orderId: ID!) { order(id: $orderId) { returns(first: 5) { nodes { id } } } }`, { orderId });
      assert.deepEqual(history.order.returns.nodes, [{ id: original.return.id }]);
      if (action === "returnRequest") {
        await w.t.pool.query("update base.cm__orders set created_at=now()-interval '61 days' where id=$1", [order.id]);
        assert.equal((await submit()).userErrors[0].code, "NOT_FOUND");
      }
    });
  }

  test("a return cannot be attributed to a split shipment or a different successful fulfillment", async () => {
    const { orderId, item, send } = await shipped(2, 1);
    await send(1);
    assert.deepEqual((await gql(available, { orderId })).returnableFulfillments.nodes, []);
    const response = (await gql(request, { input: { orderId, returnLineItems: [item] } })).returnRequest;
    assert.equal(response.return, null);
    assert.equal(response.userErrors[0].code, "NOT_FOUND");
  });

  test("the shop's policy profile exposes its actual return window and enforces policy scope", async () => {
    const { orderId, item } = await shipped(1, 1);
    const profiles = `{ returnPolicyProfiles(default: true, first: 1) { nodes { id default returnRules { canAcceptReturns returnWindowDays } } } }`;
    assert.ok((await client(reader).request(profiles)).errors);
    const [profile] = (await gql(profiles, {})).returnPolicyProfiles.nodes;
    assert.equal(profile.default, true);
    assert.deepEqual(profile.returnRules, { canAcceptReturns: true, returnWindowDays: 30 });
    await w.ok("PUT", "/return-policy", { returnWindowDays: 0 });
    const policy = `query($id: ID!) { returnPolicyProfile(id: $id) { id returnRules { canAcceptReturns returnWindowDays } } }`;
    assert.equal((await gql(policy, { id: profile.id }, outsider)).returnPolicyProfile, null);
    const node = `query($id: ID!) { node(id: $id) { id ... on ReturnPolicyProfile { default } } }`;
    assert.ok((await client(reader).request(node, { variables: { id: profile.id } })).errors);
    assert.deepEqual((await gql(node, { id: profile.id })).node, { id: profile.id, default: true });
    const current = (await gql(policy, { id: profile.id })).returnPolicyProfile;
    assert.deepEqual(current.returnRules, { canAcceptReturns: false, returnWindowDays: 0 });
    assert.deepEqual((await gql(available, { orderId })).returnableFulfillments.nodes, []);
    assert.equal((await gql(request, { input: { orderId, returnLineItems: [item] } })).returnRequest.return, null);
    assert.deepEqual(await w.violations(), []);
  });
});
