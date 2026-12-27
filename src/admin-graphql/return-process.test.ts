import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { returnClient } from "./return-test-support.ts";
import { createApp, installApp } from "../apps/store.ts";
import { withTx } from "../db/client.ts";
import { gid } from "../format.ts";
import { deliverEmails, settleBackgroundEmails } from "../email/deliver.ts";
import { createKey } from "../governance/keys.ts";
import { ADMIN_TOKEN, orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

const reverse = `id totalQuantity dispositions { id type quantity location { id } }`;
const selection = `id status closedAt returnLineItems(first:5) { nodes { id processedQuantity processableQuantity unprocessedQuantity } }
  reverseFulfillmentOrders(first:5) { nodes { id status lineItems(first:5) { nodes { ${reverse} } } } }
  order { updatedAt displayFinancialStatus currentTotalPriceSet { shopMoney { amount } } totalRefundedSet { shopMoney { amount } } refunds(first:5) { id } transactions(first:5) { id } }
  refunds(first:5) { nodes { id totalRefundedSet { shopMoney { amount currencyCode } } } }
  transactions(first:5) { nodes { id kind status } }`;
const process = `mutation($input: ReturnProcessInput!) {
  returnProcess(input:$input) { return { ${selection} } userErrors { field message code } }
}`;
const dispose = `mutation($items: [ReverseFulfillmentOrderDisposeInput!]!) {
  reverseFulfillmentOrderDispose(dispositionInputs:$items) {
    reverseFulfillmentOrderLineItems { ${reverse} } userErrors { field message code }
  }
}`;

describe("Admin return processing", () => {
  let w: OrderWorld;
  let locationId: string;
  let returnsOnly: string;
  before(async () => {
    w = await orderWorld("agqlprocessing", { stockA: 60 });
    const orgId = w.shop.orgId;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Installer" });
    returnsOnly = await withTx(w.db, async tx => {
      const scopes = ["write_returns"];
      const app = await createApp(tx, orgId, { title: "Returns", kind: "custom", scopes }, "test");
      return (await installApp(tx, orgId, app.id, scopes, { display: "Installer", keyId: owner.id }, { merge: false })).token!.token;
    });
    locationId = (await gql("{ locations(first:1) { nodes { id } } }", {})).locations.nodes[0].id;
  });
  after(async () => { await w.done(); });

  const gql = returnClient(() => w);
  const read = async (id: string) => (await gql(`query($id:ID!) { return(id:$id) { ${selection} } }`, { id })).return;
  async function open(quantity = 2) {
    const order = await w.place([{ variant: w.shop.A, quantity }]);
    await w.ok("POST", `/orders/${order.id}/fulfillments`, {}, 201);
    const orderId = gid("Order", order.legacyId);
    const available = await gql(`query($orderId:ID!) {
      order(id:$orderId) { transactions(first:5) { id kind } }
      returnableFulfillments(orderId:$orderId, first:5) {
        nodes { returnableFulfillmentLineItems(first:5) { nodes { fulfillmentLineItem { id } } } }
      }
    }`, { orderId });
    const [shipment] = available.returnableFulfillments.nodes;
    const fulfillmentLineItemId = shipment.returnableFulfillmentLineItems.nodes[0].fulfillmentLineItem.id;
    const { returnCreate } = await gql(`mutation($input: ReturnInput!) {
      returnCreate(returnInput:$input) { return { ${selection} } userErrors { message } }
    }`, { input: { orderId, returnLineItems: [{ fulfillmentLineItemId, quantity }] } });
    assert.deepEqual(returnCreate.userErrors, []);
    const current = returnCreate.return;
    const { id } = current.returnLineItems.nodes[0];
    const [line] = current.reverseFulfillmentOrders.nodes[0].lineItems.nodes;
    const restock = { reverseFulfillmentOrderLineItemId: line.id, quantity: 1, dispositionType: "RESTOCKED", locationId };
    const parentId = available.order.transactions[0].id;
    const transfer = { issueRefund: { orderTransactions: [{ parentId, transactionAmount: { amount: "3.00", currencyCode: "CAD" } }] } };
    const input = { returnId: current.id, returnLineItems: [{ id, quantity: 1 }] };
    return { current, id, input, restock, transfer };
  }

  test("process and dispose split quantities once and freeze nested receipts across later changes", async () => {
    const { current, id, input, restock } = await open(3);
    const before = await w.level(w.shop.A.id);
    const events = (await w.events("reverse_fulfillment_orders/dispose")).length;
    const disposed = async () => (await gql(dispose, { items: [restock] }, "warehouse-first")).reverseFulfillmentOrderDispose;
    const receipt = await disposed();
    assert.deepEqual(receipt.userErrors, []);
    assert.equal(receipt.reverseFulfillmentOrderLineItems[0].dispositions[0].location.id, locationId);
    assert.equal((await read(current.id)).returnLineItems.nodes[0].processedQuantity, 0);
    const first = async () => (await gql(process, { input }, "process-first")).returnProcess;
    const saved = await first();
    assert.deepEqual(saved.userErrors, []);
    assert.equal(saved.return.returnLineItems.nodes[0].processableQuantity, 2);
    const over = (await gql(dispose, { items: [{ ...restock, quantity: 3 }] }, "warehouse-extra")).reverseFulfillmentOrderDispose;
    assert.deepEqual(over.userErrors[0].field, ["dispositionInputs", "0", "quantity"]);
    assert.equal(over.userErrors[0].code, "INVALID");
    const batch = { ...input, returnLineItems: [{ id, quantity: 2, dispositions: [
      restock, { ...restock, locationId: null, dispositionType: "NOT_RESTOCKED" },
    ] }] };
    const last = (await gql(process, { input: batch }, "process-last")).returnProcess;
    assert.deepEqual(last.userErrors, []);
    assert.equal(last.return.returnLineItems.nodes[0].processedQuantity, 3);
    assert.equal(last.return.reverseFulfillmentOrders.nodes[0].status, "CLOSED");
    assert.equal(last.return.status, "CLOSED");
    assert.ok(last.return.closedAt);
    assert.deepEqual((await gql(process, { input: batch }, "process-last")).returnProcess, last);
    assert.equal((await w.events("returns/close")).filter(e => e.admin_graphql_api_id === current.id).length, 1);
    assert.deepEqual(await disposed(), receipt);
    assert.deepEqual(await first(), saved);
    assert.ok((await gql(process, { input: batch }, "process-first")).returnProcess.userErrors.length);
    const closed = (await gql(dispose, { items: [restock] }, "warehouse-closed")).reverseFulfillmentOrderDispose;
    assert.equal(closed.userErrors[0].code, "INVALID_STATE");
    assert.deepEqual(await read(current.id), last.return);
    assert.equal((await w.level(w.shop.A.id)).on_hand, before.on_hand + 2);
    assert.equal((await w.events("reverse_fulfillment_orders/dispose")).length, events + 2);
    assert.equal((await w.events("returns/process")).filter(e => e.admin_graphql_api_id === current.id).length, 2);
  });

  test("a receipt without a final stock decision stays open", async () => {
    for (const pending of [false, true]) {
      const { current, id, input, restock } = await open(1);
      const dispositions = pending ? [{ ...restock, dispositionType: "PROCESSING_REQUIRED", locationId: null }] : [];
      const result = (await gql(process, { input: { ...input, returnLineItems: [{ id, quantity: 1, dispositions }] } },
        "await-inspection-" + current.id)).returnProcess;
      assert.deepEqual(result.userErrors, []);
      assert.equal(result.return.status, "OPEN");
      assert.equal(result.return.closedAt, null);
      assert.equal(result.return.reverseFulfillmentOrders.nodes[0].status, "OPEN");
      assert.equal((await w.events("returns/close")).some(e => e.admin_graphql_api_id === current.id), false);
      const before = await w.level(w.shop.A.id);
      const inspect = async () => (await gql(dispose, { items: [restock] }, "final-" + current.id)).reverseFulfillmentOrderDispose;
      const resolved = await inspect();
      assert.deepEqual(resolved.userErrors, []);
      assert.deepEqual(await inspect(), resolved);
      assert.equal((await w.level(w.shop.A.id)).on_hand, before.on_hand + 1);
      const final = await read(current.id);
      assert.equal(final.reverseFulfillmentOrders.nodes[0].status, "CLOSED");
      assert.equal(final.status, "CLOSED");
      assert.ok(final.closedAt);
      assert.equal((await w.events("returns/close")).filter(e => e.admin_graphql_api_id === current.id).length, 1);
    }
  });

  test("an original-payment refund commits receipt, inventory and the linked financial result once", async () => {
    const { current, id, input, restock, transfer } = await open();
    const before = await w.level(w.shop.A.id);
    const request = { ...input, notifyCustomer: true, financialTransfer: transfer, note: "Warehouse inspection",
      returnLineItems: [{ id, quantity: 1, dispositions: [restock] }] };
    const settle = async () => (await gql(process, { input: request }, "process-original")).returnProcess;
    const first = await settle();
    assert.deepEqual(first.userErrors, []);
    assert.equal(first.return.status, "OPEN");
    assert.equal(Number(first.return.order.totalRefundedSet.shopMoney.amount), 3);
    assert.equal(first.return.order.displayFinancialStatus, "PARTIALLY_REFUNDED");
    assert.equal(first.return.refunds.nodes.length, 1);
    assert.equal(first.return.transactions.nodes.length, 1);
    assert.equal(Number(first.return.refunds.nodes[0].totalRefundedSet.shopMoney.amount), 3);
    assert.equal(first.return.returnLineItems.nodes[0].processedQuantity, 1);
    assert.deepEqual(await read(current.id), first.return);
    const next = (await gql(process, { input: request }, "process-second")).returnProcess;
    assert.deepEqual(next.userErrors, []);
    assert.equal(next.return.refunds.nodes.length, 2);
    assert.equal(next.return.status, "CLOSED");
    assert.ok(next.return.closedAt);
    assert.deepEqual(await settle(), first);
    assert.equal((await w.level(w.shop.A.id)).on_hand, before.on_hand + 2);
    assert.deepEqual(await read(current.id), next.return);
  });

  test("invalid disposition, currency, pending approval and missing payment scope leave goods and funds untouched", async () => {
    const { current, id, input, restock, transfer } = await open(1);
    const level = await w.level(w.shop.A.id);
    const value = { ...input, financialTransfer: transfer, returnLineItems: [{ id, quantity: 1, dispositions: [restock] }] };
    const refused = async (body: Json, key: string, token = ADMIN_TOKEN, hold = false) => {
      const result = (await gql(process, { input: body }, key, token, hold)).returnProcess;
      assert.equal(result.return, null);
      assert.ok(result.userErrors.length);
      assert.deepEqual(await read(current.id), current);
      assert.deepEqual(await w.level(w.shop.A.id), level);
      return result.userErrors[0];
    };
    const [{ parentId }] = transfer.issueRefund.orderTransactions;
    const differentCurrency = { issueRefund: { orderTransactions: [{ parentId, transactionAmount: { amount: "3", currencyCode: "USD" } }] } };
    assert.equal((await refused({ ...value, financialTransfer: differentCurrency }, "foreign")).field.at(-1), "currencyCode");
    assert.equal((await refused({ ...value, exchangeLineItems: [{ id, quantity: 1 }] }, "exchange")).code, "FEATURE_NOT_ENABLED");
    await refused({ ...value, returnLineItems: [{ id, quantity: 1, dispositions: [{ ...restock, quantity: 2 }] }] }, "over");
    await refused({ ...value, financialTransfer: { issueRefund: { ...transfer.issueRefund, allowOverRefunding: true } } }, "over-pay");
    const mismatched = { issueRefund: { orderTransactions: [{ parentId: gid("OrderTransaction", id.split("/").at(-1)!), transactionAmount: { amount: "3", currencyCode: "CAD" } }] } };
    const parentError = await refused({ ...value, financialTransfer: mismatched }, "bad-parent");
    assert.deepEqual(parentError.field, ["input", "financialTransfer", "issueRefund", "orderTransactions", "0", "parentId"]);
    const denied = await refused({ ...value, financialTransfer: mismatched }, "missing-payment-scope", returnsOnly);
    assert.equal(denied.code, "MISSING_PERMISSION");
    assert.doesNotMatch(denied.message, /stripe|parentId|gift.card/i);
    assert.equal((await refused(value, "missing-payment-scope-valid", returnsOnly)).code, "MISSING_PERMISSION");
    assert.equal((await refused(value, "await-approval", ADMIN_TOKEN, true)).code, "PENDING_APPROVAL");
  });

  test("notifyCustomer sends only the requested receipt or refund notification", async () => {
    const { input, transfer } = await open(4);
    async function messages() {
      await settleBackgroundEmails();
      await deliverEmails(w.db, w.email);
      return w.mailbox.sent.filter(m => /Return received|refunded|refund for/i.test(m.subject)).map(m => m.subject);
    }
    const initial = await messages();
    assert.deepEqual((await gql(process, { input }, "silent-receipt")).returnProcess.userErrors, []);
    assert.deepEqual(await messages(), initial);
    const credit = { ...input, financialTransfer: transfer };
    assert.deepEqual((await gql(process, { input: { ...credit, notifyCustomer: false } }, "silent-credit")).returnProcess.userErrors, []);
    assert.deepEqual(await messages(), initial);
    const notify = async () => gql(process, { input: { ...input, notifyCustomer: true } }, "receipt-mail");
    assert.deepEqual((await notify()).returnProcess.userErrors, []);
    await notify();
    const received = await messages();
    assert.equal(received.length, initial.length + 1);
    assert.match(received.at(-1)!, /Return received/);
    assert.deepEqual((await gql(process, { input: { ...credit, notifyCustomer: true } }, "credit-mail")).returnProcess.userErrors, []);
    const notices = await messages();
    assert.equal(notices.length, received.length + 1, JSON.stringify(w.mailbox.sent.map(m => m.subject)));
    assert.match(notices.at(-1)!, /refund/i);
  });

  test("a lost payment response resumes only the refund and keeps one physical receipt", async () => {
    const { current, input, transfer, id, restock } = await open(1);
    const value = { ...input, financialTransfer: transfer, returnLineItems: [{ id, quantity: 1, dispositions: [restock] }] };
    const execute = async () => (await gql(process, { input: value }, "resume-process")).returnProcess;
    const before = await w.level(w.shop.A.id);
    w.stripe.refundFault = "timeout_after";
    assert.ok((await execute()).userErrors.length);
    const recovered = await execute();
    assert.deepEqual(recovered.userErrors, []);
    assert.deepEqual(await execute(), recovered);
    assert.equal(recovered.return.refunds.nodes.length, 1);
    assert.equal(recovered.return.returnLineItems.nodes[0].processedQuantity, 1);
    assert.equal(recovered.return.reverseFulfillmentOrders.nodes[0].lineItems.nodes[0].dispositions.length, 1);
    assert.equal((await w.level(w.shop.A.id)).on_hand, before.on_hand + 1);
    assert.equal((await w.events("returns/process")).filter(e => e.admin_graphql_api_id === current.id).length, 1);
  });

  test("a declined processor leg leaves a single physical receipt and allows a refund-only recovery", async () => {
    const { current, input, transfer, id, restock } = await open(1);
    const body = { ...input, financialTransfer: transfer, returnLineItems: [{ id, quantity: 1, dispositions: [restock] }] };
    const level = await w.level(w.shop.A.id);
    const create = w.stripe.createRefund;
    w.stripe.createRefund = async () => {
      throw Object.assign(new Error("Charge disputed"), { type: "StripeInvalidRequestError", statusCode: 400, code: "charge_disputed" });
    };
    try {
      const failure = (await gql(process, { input: body }, "declined-refund")).returnProcess;
      assert.match(failure.userErrors[0].message, /already processed/);
    } finally {
      w.stripe.createRefund = create;
    }
    const state = await read(current.id);
    assert.equal(state.refunds.nodes.length, 0);
    assert.equal(state.returnLineItems.nodes[0].processedQuantity, 1);
    const [ret] = (await w.t.pool.query("select id from base.cm__returns where org_id=$1 and legacy_id=$2", [w.shop.orgId, current.id.split("/").at(-1)])).rows;
    await w.ok("POST", `/returns/${ret.id}/refund`, { amountMinor: 300 }, 201);
    assert.equal((await read(current.id)).refunds.nodes.length, 1);
    assert.equal((await w.level(w.shop.A.id)).on_hand, level.on_hand + 1);
  });

  test("operations approved after another receipt or a scope change cannot move money or stock", async () => {
    const { orgId } = w.shop;
    const owner = await createKey(w.db, { orgId, kind: "person", role: "owner", display: "Returns owner" });
    const { appId, token } = await withTx(w.db, async tx => {
      const scopes = ["write_returns", "write_orders"];
      const app = await createApp(tx, orgId, { title: "Temporary refund permission", kind: "custom", scopes }, "test");
      const grant = await installApp(tx, orgId, app.id, scopes, { display: "Owner", keyId: owner.id }, { merge: false });
      return { appId: app.id, token: grant.token!.token };
    });
    for (const key of ["late-receipt", "lost-refund-scope"]) {
      const { current, input, id, restock, transfer } = await open();
      const body = { ...input, financialTransfer: transfer, returnLineItems: [{ id, quantity: 1, dispositions: [restock] }] };
      const mutation = `mutation($input:ReturnProcessInput!) { returnProcess(input:$input) { return { id } userErrors { code message } } }`;
      const pending = (await gql(mutation, { input: body }, key, token, true)).returnProcess;
      assert.equal(pending.userErrors[0].code, "PENDING_APPROVAL", JSON.stringify(pending));
      const [request] = (await w.t.pool.query("select id from base.cm__gov_requests where org_id=$1 and idempotency_key=$2", [orgId, key])).rows;
      if (key === "late-receipt") {
        assert.deepEqual((await gql(process, { input }, "other-receipt")).returnProcess.userErrors, []);
      } else {
        await w.t.pool.query("update base.cm__app_installations set granted_scopes=array['write_returns'] where org_id=$1 and app_id=$2", [orgId, appId]);
      }
      const level = await w.level(w.shop.A.id);
      const state = await read(current.id);
      const result = await w.admin("POST", `/approvals/${request.id}/approve`, {});
      assert.equal(result.json.approval.status, "failed");
      assert.deepEqual(await w.level(w.shop.A.id), level);
      assert.deepEqual(await read(current.id), state);
    }
  });

  test("failed disposal rolls back the processing attempt, including outbox rows", async () => {
    const { current, id, input, restock, transfer } = await open(1);
    assert.deepEqual((await gql(dispose, { items: [restock] }, "earlier-restock")).reverseFulfillmentOrderDispose.userErrors, []);
    const before = await read(current.id);
    const level = await w.level(w.shop.A.id);
    const events = (await w.events("returns/receive")).length;
    const body = { ...input, financialTransfer: transfer, returnLineItems: [{ id, quantity: 1, dispositions: [restock] }] };
    const result = (await gql(process, { input: body }, "failed-disposition")).returnProcess;
    assert.ok(result.userErrors.length);
    assert.deepEqual(await read(current.id), before);
    assert.deepEqual(await w.level(w.shop.A.id), level);
    assert.equal((await w.events("returns/receive")).length, events);
  });
});
