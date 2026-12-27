import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { createAdminApiClient } from "@shopify/admin-api-client";
import { createApp, installApp } from "../apps/store.ts";
import { randomUUID } from "node:crypto";
import { writeCart } from "../cart/cart.ts";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { deliver, seedShop, sessionObject, stripeEvent } from "../checkout/test-support.ts";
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
  let ordersOnly: string;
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
    ordersOnly = await install("Order viewer", ["read_orders"]);
    returnsOnly = await install("Returns intake", ["write_returns"]);
    const other = await seedShop(w.db);
    outsider = (await createKey(w.db, { orgId: other.orgId, kind: "person", role: "owner", display: "Other shop" })).key;
  });
  after(async () => { await w.done(); });

  function client(accessToken: string, key?: string, approval = false) {
    return createAdminApiClient({
      storeDomain: "archway-test.myshopify.com", accessToken, apiVersion: "2026-10",
      customFetchApi: async (url, init) => {
        const headers = new Headers(init?.headers);
        if (key) headers.set("idempotency-key", key);
        if (approval) headers.set("x-archway-approval", "required");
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
    const { fulfillment } = await send(ship);
    const orderId = gid("Order", order.legacyId);
    const { returnableFulfillments } = await gql(available, { orderId }, reader);
    const [shipment] = returnableFulfillments.nodes;
    assert.ok(shipment, JSON.stringify(returnableFulfillments));
    const [line] = shipment.returnableFulfillmentLineItems.nodes;
    assert.equal(line.quantity, ship);
    assert.equal(line.fulfillmentLineItem.quantity, ship);
    return { order, orderId, orderLineId, send, shipment, fulfillment, item: { fulfillmentLineItemId: line.fulfillmentLineItem.id, quantity: 1 } };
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

  for (const timing of ["current", "backdated", "rejected"] as const) test(`a closed return keeps the split credit on replay (${timing})`, async () => {
    const { shop, app, stripe } = w;
    const code = { current: "RETURNREPLAY0001", backdated: "RETURNREPLAY0002", rejected: "RETURNREPLAY0003" }[timing];
    await w.db.transaction(tx => issueGiftCard(tx, shop.orgId, {
      initialMinor: 300, currency: "CAD", codeSha256: codeHash(code), lastCharacters: code.slice(-4), expiresAt: null, note: null,
    }, "test", randomUUID()));
    const { cart } = await writeCart(shop.ctx, {
      kind: "create", input: { lines: [{ merchandiseId: shop.B.gid, quantity: 1 }], giftCardCodes: [code] },
    });
    assert.ok(cart);
    const started = await app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
    assert.ok([200, 303].includes(started.status));
    const session = stripe.last();
    const paymentIntent = `pi_return_replay_${timing}`;
    const event = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: session.key, orgId: shop.orgId, sessionId: session.id, amountTotal: 1200, paymentIntent,
    }));
    assert.equal((await deliver(app, shop.orgId, event)).status, 200);
    const [order] = (await w.t.pool.query(
      "select id from base.cm__orders where org_id=$1 and stripe_payment_intent_id=$2", [shop.orgId, paymentIntent],
    )).rows;
    const [line] = (await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [shop.orgId, order.id])).rows;
    await w.ok("POST", `/orders/${order.id}/fulfillments`, {}, 201);
    const { return: ret } = await w.ok("POST", `/orders/${order.id}/returns/create`, {
      returnLineItems: [{ lineItemId: line.id, quantity: 1 }],
    }, 201);
    await w.ok("POST", `/returns/${ret.id}/receive`, {
      expectedVersion: ret.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }],
    });
    const money = `refunds(first: 5) { nodes { totalRefundedSet { shopMoney { amount } }
      transactions(first: 5) { nodes { id status } } } } transactions(first: 5) { nodes { id status } }`;
    const variables = { id: ret.admin_graphql_api_id };
    const close = async () => (await gql(`mutation($id: ID!) {
      returnClose(id: $id) { return { ${money} } }
    }`, variables, ADMIN_TOKEN, `close-partial-failure-${timing}`)).returnClose.return;
    if (timing === "rejected") {
      // A local reservation is still provisional until the provider books a transaction.
      const issue = stripe.createRefund;
      let during: Json | undefined;
      stripe.refundFault = "rejected";
      stripe.createRefund = async (params, key) => {
        during = await close();
        return issue.call(stripe, params, key);
      };
      try {
        const refused = await w.admin("POST", `/returns/${ret.id}/refund`, {});
        assert.equal(refused.status, 409);
      } finally {
        stripe.createRefund = issue;
        stripe.refundFault = null;
      }
      assert.ok(during);
      assert.equal(during.refunds.nodes[0].totalRefundedSet.shopMoney.amount, "3.0");
      assert.deepEqual(during.transactions.nodes.map((t: Json) => t.status), ["SUCCESS"]);
      assert.deepEqual(await close(), during);
      return;
    }
    stripe.refundStatus = "pending";
    let cardId: string;
    try {
      const result = await w.ok("POST", `/returns/${ret.id}/refund`, {}, 201);
      cardId = result.refund.id;
    } finally {
      stripe.refundStatus = "succeeded";
    }
    const initial = await close();
    assert.equal(initial.refunds.nodes[0].totalRefundedSet.shopMoney.amount, "10.0");
    assert.deepEqual(initial.transactions.nodes.map((t: Json) => t.status).sort(), ["PENDING", "SUCCESS"]);
    const failed = stripeEvent("refund.failed", {
      id: cardId, payment_intent: paymentIntent, status: "failed", amount: 700, currency: "cad",
    });
    // A provider clock can predate the closure. The order's write sequence determines visibility.
    if (timing === "backdated") failed.created = Math.floor(Date.now() / 1000) - 60;
    assert.equal((await deliver(app, shop.orgId, failed)).status, 200);
    const current = (await gql(`query($id: ID!) { return(id: $id) { ${money} } }`, variables)).return;
    assert.equal(current.refunds.nodes[0].totalRefundedSet.shopMoney.amount, "3.0");
    assert.deepEqual(current.transactions.nodes.map((t: Json) => t.status).sort(), ["FAILURE", "SUCCESS"]);
    assert.deepEqual(await close(), initial);
    const reopened = (await gql(`mutation($id: ID!) {
      returnReopen(id: $id) { return { ${money} } }
    }`, variables)).returnReopen.return;
    assert.deepEqual(reopened, current);
    assert.deepEqual(await close(), initial);
  });

  test("refund connections follow only the credited return and its transactions, with independent grants and cursors", async () => {
    const { order, orderId, item } = await shipped(3, 3);
    const make = async () => (await gql(create, { input: { orderId, returnLineItems: [item] } })).returnCreate.return;
    const first = await make();
    const other = await make();
    const [row] = (await w.t.pool.query("select id, version from base.cm__returns where org_id=$1 and legacy_id=$2",
      [w.shop.orgId, first.id.split("/").at(-1)])).rows;
    await w.ok("POST", `/returns/${row.id}/receive`, {
      expectedVersion: row.version, returnLineItems: [{ returnLineItemId: first.returnLineItems.nodes[0].id.split("/").at(-1), quantity: 1 }],
    });
    await w.ok("POST", `/returns/${row.id}/refund`, { amountMinor: 300 }, 201);
    const money = "refunds(first: 5) { nodes { id transactions(first: 5) { nodes { id } } } } transactions(first: 5) { nodes { id } }";
    const replay = async () => (await gql(`mutation($id: ID!) {
      returnClose(id: $id) { return { ${money} order { returns(first: 5) { nodes { id ${money} } } } } }
    }`, { id: first.id }, ADMIN_TOKEN, "close-after-partial-credit")).returnClose.return;
    const receipt = await replay();
    assert.equal(receipt.refunds.nodes.length, 1);
    await gql("mutation($id: ID!) { returnReopen(id: $id) { return { id } } }", { id: first.id });
    await w.ok("POST", `/orders/${order.number}/refunds`, { amountMinor: 100, reason: "Courtesy" }, 201);
    await w.ok("POST", `/returns/${row.id}/refund`, { amountMinor: 200 }, 201);
    assert.deepEqual(await replay(), receipt);

    const fields = `id totalRefundedSet { shopMoney { amount } } return { id }
      transactions(first: 5) { nodes { id kind status } }`;
    const query = `query($id: ID!, $after: String) { return(id: $id) {
      refunds(first: 1, after: $after) { nodes { ${fields} } pageInfo { hasNextPage endCursor } }
      transactions(first: 5) { nodes { id kind status } }
      last: transactions(last: 1) { nodes { id } }
      newest: refunds(first: 1, reverse: true) { nodes { id } }
    } }`;
    const orderQuery = `query($id: ID!) { order(id: $id) { refunds { ${fields} } } }`;
    const all = (await gql(orderQuery, { id: orderId }, reader)).order.refunds;
    assert.equal(all.length, 3);
    const linked = all.filter((refund: Json) => refund.return?.id === first.id);
    assert.equal(linked.length, 2);
    assert.equal(all.find((refund: Json) => refund.return === null).totalRefundedSet.shopMoney.amount, "1.0");
    const page = async (id: string, after?: string) => (await gql(query, { id, after }, reader)).return;
    const start = await page(first.id);
    assert.equal(start.refunds.pageInfo.hasNextPage, true);
    const end = await page(first.id, start.refunds.pageInfo.endCursor);
    assert.equal(end.refunds.pageInfo.hasNextPage, false);
    assert.deepEqual([...start.refunds.nodes, ...end.refunds.nodes], linked);
    assert.deepEqual(start.newest.nodes, [{ id: linked[1].id }]);
    const transactions = linked.flatMap((refund: Json) => refund.transactions.nodes);
    assert.equal(transactions.length, 2);
    assert.deepEqual(start.transactions.nodes, transactions);
    assert.deepEqual(start.last.nodes, [{ id: transactions[1].id }]);
    const untouched = await page(other.id);
    assert.deepEqual(untouched.refunds.nodes, []);
    assert.deepEqual(untouched.transactions.nodes, []);
    assert.equal((await gql(query, { id: first.id }, outsider)).return, null);
    assert.ok((await client(returnsOnly).request(query, { variables: { id: first.id } })).errors);
    assert.ok((await client(ordersOnly).request(orderQuery, { variables: { id: orderId } })).errors);
  });

  test("canceling an open return releases only its own shipment and preserves prior approval", async () => {
    const { order, orderId, item, shipment } = await shipped(2, 2);
    const input = { orderId, returnLineItems: [item] };
    const make = async () => {
      const result = (await gql(create, { input })).returnCreate;
      assert.deepEqual(result.userErrors, []);
      return result.return;
    };
    const first = await make();
    const second = await make();
    const cancel = `mutation($id: ID!) { result: returnCancel(id: $id) { ${payload} } }`;
    const change = async (id: string, key: string, token = ADMIN_TOKEN) => (await gql(cancel, { id }, token, key)).result;
    const remaining = async () => (await gql(available, { orderId }, reader)).returnableFulfillments.nodes;
    assert.deepEqual(await remaining(), []);
    assert.ok((await client(reader).request(cancel, { variables: { id: first.id } })).errors);
    assert.equal((await change(first.id, "foreign-cancel", outsider)).userErrors[0].code, "NOT_FOUND");
    const stock = await w.level(w.shop.A.id);
    const result = await change(first.id, "cancel-first");
    assert.deepEqual(result.userErrors, []);
    assert.deepEqual(result.return, {
      ...first, status: "CANCELED", returnLineItems: { nodes: [{ ...first.returnLineItems.nodes[0], processableQuantity: 0 }] },
    });
    assert.deepEqual((await gql(read, { id: first.id })).return, result.return);
    const [restored] = await remaining();
    assert.equal(restored.id, shipment.id);
    assert.equal(restored.returnableFulfillmentLineItems.nodes[0].quantity, 1);
    const again = await change(first.id, "cancel-again");
    assert.equal(again.return, null);
    assert.equal(again.userErrors[0].code, "INVALID_STATE");
    assert.deepEqual(again.userErrors[0].field, ["id"]);
    const conflict = await change(second.id, "cancel-first");
    assert.equal(conflict.return, null);
    assert.equal(conflict.userErrors.length, 1);
    assert.deepEqual((await gql(read, { id: second.id })).return, second);
    const reopened = (await gql(`mutation($id: ID!) { returnReopen(id:$id) { ${payload} } }`, { id: first.id })).returnReopen;
    assert.equal(reopened.userErrors[0].code, "INVALID_STATE");
    const replacement = await make();
    assert.notEqual(replacement.name, first.name);
    assert.deepEqual(await change(first.id, "cancel-first"), result);
    assert.deepEqual(await remaining(), []);
    assert.deepEqual(await w.level(w.shop.A.id), stock);
    const events = (await w.events("returns/cancel")).filter(row => row.admin_graphql_api_id === first.id);
    assert.equal(events.length, 1);
    const history = await w.ok("GET", `/orders/${order.id}`, undefined);
    assert.ok(history.timeline.some((entry: Json) => entry.title === `Return ${first.name} canceled`));
  });

  test("cancellation after intervening work or a changed approval is refused", async () => {
    const { orderId, item } = await shipped(1, 1);
    const input = { orderId, returnLineItems: [item] };
    const { id } = (await gql(request, { input })).returnRequest.return;
    const cancel = `mutation($id: ID!) { result: returnCancel(id: $id) { ${payload} } }`;
    const denied = async () => {
      const result = (await gql(cancel, { id })).result;
      assert.equal(result.return, null);
      assert.equal(result.userErrors[0].code, "INVALID_STATE");
    };
    await denied();
    const approve = (await gql(`mutation($id: ID!) { returnApproveRequest(input: {id:$id}) { ${payload} } }`, { id })).returnApproveRequest;
    assert.deepEqual(approve.userErrors, []);
    const key = "cancel-pending-receipt";
    const pending = await client(writer, key, true).request<Json>(cancel, { variables: { id } });
    assert.equal(pending.data!.result.userErrors[0].code, "PENDING_APPROVAL");
    const [decision] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id=$1 and idempotency_key=$2", [w.shop.orgId, key])).rows;
    const [ret] = (await w.t.pool.query("select id, version from base.cm__returns where org_id=$1 and legacy_id=$2", [w.shop.orgId, id.split("/").at(-1)])).rows;
    await w.ok("POST", `/returns/${ret.id}/receive`, {
      expectedVersion: ret.version, returnLineItems: [{ returnLineItemId: approve.return.returnLineItems.nodes[0].id.split("/").at(-1), quantity: 1 }],
    });
    assert.equal((await w.admin("POST", `/approvals/${decision.id}/approve`, {})).json.approval.status, "failed");
    await denied();
    assert.equal((await gql(read, { id })).return.status, "OPEN");
    assert.deepEqual((await w.events("returns/cancel")).filter(row => row.admin_graphql_api_id === id), []);
  });

  test("reopening a closed return preserves its approval and isolates reversals, retries and stale decisions", async () => {
    const { orderId, item } = await shipped(1, 1);
    const { id } = (await gql(create, { input: { orderId, returnLineItems: [item] } })).returnCreate.return;
    const close = `mutation($id: ID!) { result: returnClose(id: $id) { ${payload} } }`;
    const reopen = `mutation($id: ID!) { result: returnReopen(id: $id) {
      return { ${selection} order { id } } userErrors { code field message }
    } }`;
    const change = async (query: string, key: string, token = ADMIN_TOKEN) => (await gql(query, { id }, token, key)).result;
    const pending = async (query: string, key: string) => {
      const requested = await client(writer, key, true).request<Json>(query, { variables: { id } });
      assert.equal(requested.errors, undefined);
      assert.equal(requested.data!.result.userErrors[0].code, "PENDING_APPROVAL");
      const [row] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id=$1 and idempotency_key=$2", [w.shop.orgId, key])).rows;
      return row.id;
    };
    const approve = async (requestId: string) => (await w.admin("POST", `/approvals/${requestId}/approve`, {})).json.approval.status;
    const first = (await gql(read, { id })).return;
    const invalid = await change(reopen, "reopen-already-open");
    assert.equal(invalid.return, null);
    assert.equal(invalid.userErrors[0].code, "INVALID_STATE");
    assert.deepEqual(invalid.userErrors[0].field, ["id"]);
    const firstClose = await pending(close, "pending-close");
    const closed = await change(close, "close-first");
    assert.equal(closed.return.status, "CLOSED");
    assert.ok(closed.return.closedAt);
    assert.ok((await client(reader).request(reopen, { variables: { id } })).errors);
    assert.deepEqual(await change(reopen, "foreign-reopen", outsider), {
      return: null, userErrors: [{ field: ["id"], code: "NOT_FOUND", message: "Return not found." }],
    });
    const firstReopen = await pending(reopen, "pending-reopen");
    const reopened = await change(reopen, "reopen-first");
    assert.deepEqual(reopened, { return: { ...first, order: { id: orderId } }, userErrors: [] });
    assert.deepEqual(await change(close, "close-first"), closed);
    assert.equal(await approve(firstClose), "failed");
    assert.deepEqual((await gql(read, { id })).return, first);
    const reclosed = await change(close, "close-again");
    assert.equal(reclosed.return.status, "CLOSED");
    const replayNested = async () => {
      const response = await change(`mutation($id: ID!) {
        result: returnReopen(id: $id) {
          userErrors { code }
          return {
            ${selection}
            order {
              returns(first: 5) { nodes { ${selection} } }
              open: returns(first: 5, query: "status:open") { nodes { ${selection} } }
              closed: returns(first: 5, query: "status:closed") { nodes { id } }
            }
          }
        }
      }`, "reopen-first");
      assert.deepEqual(response.userErrors, []);
      assert.deepEqual(response.return, {
        ...first, order: { returns: { nodes: [first] }, open: { nodes: [first] }, closed: { nodes: [] } },
      });
    };
    await replayNested();
    assert.deepEqual(await change(reopen, "reopen-first"), reopened);
    assert.equal(await approve(firstReopen), "failed");
    assert.deepEqual((await gql(read, { id })).return, reclosed.return);
    const events = await w.t.pool.query(`select topic from base.cm__outbox where org_id=$1
      and payload->>'admin_graphql_api_id'=$2 and topic in ('returns/close', 'returns/reopen') order by created_at, id`, [w.shop.orgId, id]);
    assert.deepEqual(events.rows.map(row => row.topic), ["returns/close", "returns/reopen", "returns/close"]);
    assert.equal(await approve(await pending(reopen, "approve-reopen")), "executed");
    assert.deepEqual((await gql(read, { id })).return, first);

    const [ret] = (await w.t.pool.query("select id, version from base.cm__returns where org_id=$1 and legacy_id=$2", [w.shop.orgId, id.split("/").at(-1)])).rows;
    await w.ok("POST", `/returns/${ret.id}/receive`, {
      expectedVersion: ret.version, returnLineItems: [{ returnLineItemId: first.returnLineItems.nodes[0].id.split("/").at(-1), quantity: 1 }],
    });
    assert.deepEqual(await change(reopen, "reopen-first"), reopened);
    await replayNested();
    assert.equal((await gql(read, { id })).return.returnLineItems.nodes[0].processedQuantity, 1);
  });

  for (const mutation of ["returnCancel", "returnReopen"]) {
    test(`a pending ${mutation} cannot outlive an app's write grant`, async () => {
      const { orgId } = w.shop;
      const { orderId, item } = await shipped(1, 1);
      const opened = (await gql(create, { input: { orderId, returnLineItems: [item] } })).returnCreate.return;
      const { id } = opened;
      const close = `mutation($id: ID!) { returnClose(id: $id) { ${payload} } }`;
      const initial = mutation === "returnReopen" ? (await gql(close, { id })).returnClose.return : opened;
      const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
      const { appId, token } = await withTx(w.db, async tx => {
        const app = await createApp(tx, orgId, { title: "Temporary " + mutation, kind: "custom", scopes: ["write_returns"] }, "test");
        const grant = await installApp(tx, orgId, app.id, ["write_returns"], { display: "Owner", keyId: owner.id }, { merge: false });
        return { appId: app.id, token: grant.token!.token };
      });
      const key = mutation + "-expiring-grant";
      const result = await client(token, key, true).request<Json>(`mutation($id: ID!) {
        result: ${mutation}(id: $id) { return { status } userErrors { code } }
      }`, { variables: { id } });
      assert.equal(result.errors, undefined);
      assert.equal(result.data!.result.userErrors[0].code, "PENDING_APPROVAL");
      const [request] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id=$1 and idempotency_key=$2", [orgId, key])).rows;
      await w.t.pool.query("update base.cm__app_installations set granted_scopes=array['read_returns'] where org_id=$1 and app_id=$2", [orgId, appId]);
      const decision = await w.admin("POST", `/approvals/${request.id}/approve`, {});
      assert.equal(decision.json.approval.status, "failed");
      assert.deepEqual((await gql(read, { id })).return, initial);
    });
  }

  test("declining releases capacity, creation checks approval and preserves a decimal shipping fee", async () => {
    const { order, orderId, item } = await shipped(1, 1);
    const input = { orderId, returnLineItems: [item] };
    const submitted = (await gql(request, { input }, ADMIN_TOKEN, "before-decline")).returnRequest;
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
    assert.deepEqual((await gql(request, { input }, ADMIN_TOKEN, "before-decline")).returnRequest, submitted);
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
      const { order, orderId, item, send } = await shipped(2, 1);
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
      assert.match((await submit(input, `${key}-new`)).userErrors[0].message, /0 fulfilled units/);
      const otherWriter = (await gql(mutation, { input }, writer, key))[action];
      assert.equal(otherWriter.return, null);
      assert.match(otherWriter.userErrors[0].message, /another requester/);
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

  test("split shipments keep separate limits through concurrent claims, cancellation and return reads", async () => {
    const { orderId, item, send, fulfillment } = await shipped(3, 1);
    await send(2);
    const remaining = async () => (await gql(available, { orderId })).returnableFulfillments.nodes
      .map((node: Json) => node.returnableFulfillmentLineItems.nodes[0]);
    const [first, second] = await remaining();
    assert.equal(first.fulfillmentLineItem.id, item.fulfillmentLineItemId);
    assert.notEqual(second.fulfillmentLineItem.id, item.fulfillmentLineItemId);
    assert.equal(second.quantity, 2);
    const combined = await gql(request, {
      input: { orderId, returnLineItems: [item, { ...item, fulfillmentLineItemId: second.fulfillmentLineItem.id }] },
    });
    assert.match(combined.returnRequest.userErrors[0].message, /separate return/);
    const submit = async () => (await gql(request, { input: { orderId, returnLineItems: [item] } })).returnRequest;
    const attempts = await Promise.all([submit(), submit()]);
    const accepted = attempts.filter((x) => x.return);
    assert.equal(accepted.length, 1);
    const lookup = `query($id: ID!) { node(id: $id) { ... on ReturnLineItem { fulfillmentLineItem { id } } } }`;
    const id = accepted[0].return.returnLineItems.nodes[0].id;
    assert.equal((await gql(lookup, { id }, reader)).node.fulfillmentLineItem.id, item.fulfillmentLineItemId);
    assert.ok((await client(assigned).request(lookup, { variables: { id } })).errors);
    const cancel = await w.admin("POST", `/fulfillments/${fulfillment.id}/cancel`, { expectedVersion: fulfillment.version });
    assert.equal(cancel.status, 409);
    assert.deepEqual(await remaining(), [second]);
    const otherLine = { fulfillmentLineItemId: second.fulfillmentLineItem.id, quantity: 2 };
    const other = (await gql(create, { input: { orderId, returnLineItems: [otherLine] } })).returnCreate;
    assert.deepEqual(other.userErrors, []);
    assert.deepEqual(await remaining(), []);
    assert.deepEqual(await w.violations(), []);
  });

  test("an unshipped cancellation consumes order capacity without using the shipped unit", async () => {
    const { order, orderId, orderLineId, item } = await shipped(2, 1);
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: orderLineId, quantity: 1, restockType: "CANCEL" }],
    }, 201);
    const groups = (await gql(available, { orderId })).returnableFulfillments.nodes;
    assert.equal(groups[0].returnableFulfillmentLineItems.nodes[0].quantity, 1);
    const result = (await gql(request, { input: { orderId, returnLineItems: [item] } })).returnRequest;
    assert.deepEqual(result.userErrors, []);
    assert.deepEqual((await gql(available, { orderId })).returnableFulfillments.nodes, []);
    assert.deepEqual(await w.violations(), []);
  });

  test("a recent shipment never renews an expired shipment and an unassigned claim hides split stock", async () => {
    const { order, orderId, item, send } = await shipped(2, 1);
    await w.t.pool.query("update base.cm__fulfillments set created_at=now()-interval '35 days' where order_id=$1", [order.id]);
    await send(1);
    const groups = (await gql(available, { orderId })).returnableFulfillments.nodes;
    assert.equal(groups.length, 1);
    const latest = groups[0].returnableFulfillmentLineItems.nodes[0].fulfillmentLineItem.id;
    assert.notEqual(latest, item.fulfillmentLineItemId);
    const submit = async (fulfillmentLineItemId: string) => (await gql(request, {
      input: { orderId, returnLineItems: [{ fulfillmentLineItemId, quantity: 1 }] },
    })).returnRequest;
    assert.match((await submit(item.fulfillmentLineItemId)).userErrors[0].message, /return window/i);
    assert.deepEqual((await submit(latest)).userErrors, []);
    await w.t.pool.query("update base.cm__return_lines set fulfillment_id=null where order_id=$1", [order.id]);
    await w.t.pool.query("update base.cm__fulfillments set created_at=now() where order_id=$1", [order.id]);
    assert.deepEqual((await gql(available, { orderId })).returnableFulfillments.nodes, []);
    assert.equal((await submit(latest)).return, null);
  });

  test("returnCalculate quotes fees and tax without reserving units and matches the committed request", async () => {
    const { order, orderId, item } = await shipped(1, 1);
    const input = {
      orderId, returnLineItems: [{ ...item, restockingFee: { percentage: 12.5 } }],
      returnShippingFee: { amount: { amount: "1.25", currencyCode: "CAD" } },
    };
    const quote = `query($input: CalculateReturnInput!) { returnCalculate(input: $input) {
      id returnShippingFee { amountSet { shopMoney { amount currencyCode } } taxAmountSet { shopMoney { amount } } }
      returnLineItems { fulfillmentLineItem { id } quantity subtotalSet { shopMoney { amount } }
        totalTaxSet { shopMoney { amount } } restockingFee { percentage amountSet { shopMoney { amount } } } }
    } }`;
    assert.equal((await gql(quote, { input }, outsider)).returnCalculate, null);
    assert.equal((await gql(quote, { input }, assigned)).returnCalculate, null);
    const invalid = { ...input, returnLineItems: [{ ...item, quantity: 0 }] };
    assert.equal((await gql(quote, { input: invalid }, assigned)).returnCalculate, null);
    const overflow = { ...input, returnShippingFee: { amount: { amount: "92233720368547758.08", currencyCode: "CAD" } } };
    assert.ok((await client(reader).request(quote, { variables: { input: overflow } })).errors);
    const rejected = (await gql(request, { input: overflow })).returnRequest;
    assert.match(rejected.userErrors[0].message, /exceeds the supported amount/);
    const result = (await gql(quote, { input }, reader)).returnCalculate;
    const [line] = result.returnLineItems;
    assert.equal(line.fulfillmentLineItem.id, item.fulfillmentLineItemId);
    assert.equal(line.quantity, 1);
    assert.equal(line.subtotalSet.shopMoney.amount, "20.0");
    assert.equal(line.totalTaxSet.shopMoney.amount, "0.0");
    assert.equal(line.restockingFee.amountSet.shopMoney.amount, "2.5");
    assert.deepEqual(result.returnShippingFee.amountSet.shopMoney, { amount: "1.25", currencyCode: "CAD" });
    assert.equal(result.returnShippingFee.taxAmountSet.shopMoney.amount, "0.0");
    assert.deepEqual((await gql(quote, { input }, reader)).returnCalculate, result);
    assert.equal((await w.t.pool.query("select id from base.cm__returns where order_id=$1", [order.id])).rowCount, 0);
    const commit = `mutation($input: ReturnRequestInput!) { returnRequest(input: $input) {
      return { returnShippingFees { amountSet { shopMoney { amount currencyCode } } }
        returnLineItems(first: 1) { nodes { ... on ReturnLineItem { restockingFee { percentage amountSet { shopMoney { amount } } } } } } }
      userErrors { message }
    } }`;
    const actual = (await gql(commit, { input })).returnRequest;
    assert.deepEqual(actual.userErrors, []);
    assert.deepEqual(actual.return.returnShippingFees[0].amountSet, result.returnShippingFee.amountSet);
    assert.deepEqual(actual.return.returnLineItems.nodes[0].restockingFee, line.restockingFee);
    assert.ok((await client(reader).request(quote, { variables: { input } })).errors);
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
