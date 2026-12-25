// Regression tests for explicit refund quantity semantics across LineState, Admin GraphQL,
// Shopify order webhooks, Customer Account API, and Admin REST getOrder().
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { newClient, query as customerQuery, signIn } from "../customer/test-support.ts";
import type { Client } from "../customer/test-support.ts";
import { inventoryAdjustments, inventoryLevels, orderLines, orders, paymentTransactions, refundLines, refundPlans, refunds } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { lineStates } from "./state.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

describe("refund quantity semantics across Admin GraphQL, Shopify webhooks, Customer Account, and Admin REST", () => {
  let w: OrderWorld;
  let client: Client;

  before(async () => {
    w = await orderWorld("refqtysem", { stockA: 100 });
    client = await newClient(w.t.db, w.shop.orgId);
  });

  after(async () => {
    await settleBackgroundEmails();
    await w.done();
  });

  const lineOf = async (orderId: string, variantId: string) => {
    const [row] = await w.t.db.select({ id: orderLines.id }).from(orderLines)
      .where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, orderId), eq(orderLines.variantId, variantId)));
    assert.ok(row);
    return row.id;
  };

  async function adminGql(queryDoc: string, variables: Record<string, unknown>): Promise<Json> {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST",
      headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN },
      body: JSON.stringify({ query: queryDoc, variables }),
    });
    const body = await res.json() as { data?: Json; errors?: unknown };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data!;
  }

  async function readAdminGqlLine(legacyId: bigint) {
    const data = await adminGql(`query($id: ID!) {
      order(id: $id) {
        lineItems(first: 10) {
          nodes { id quantity currentQuantity unfulfilledQuantity nonFulfillableQuantity refundableQuantity }
        }
        refunds(first: 10) {
          refundLineItems(first: 10) {
            nodes {
              quantity
              lineItem { id quantity currentQuantity unfulfilledQuantity nonFulfillableQuantity refundableQuantity }
            }
          }
        }
        fulfillments(first: 10) {
          fulfillmentLineItems(first: 10) {
            nodes {
              quantity
              lineItem { id quantity currentQuantity unfulfilledQuantity nonFulfillableQuantity refundableQuantity }
            }
          }
        }
      }
    }`, { id: `gid://shopify/Order/${legacyId}` });
    return data.order;
  }

  async function readWebhookLine(legacyId: bigint) {
    const hooks = await w.rendered("orders/create");
    const hook = hooks.find((h) => h.body.id === Number(legacyId));
    assert.ok(hook, `orders/create webhook for ${legacyId}`);
    return hook.body.line_items[0] as Json;
  }

  async function readCustomerLine(email: string, legacyId: bigint) {
    const { tokens } = await signIn(w.c, client, email);
    const res = await customerQuery(w.c, tokens.access_token, `query($id: ID!) {
      order(id: $id) {
        lineItems(first: 10) { nodes { id quantity refundableQuantity } }
      }
    }`, { id: `gid://shopify/Order/${legacyId}` });
    assert.equal(res.json.errors, undefined, JSON.stringify(res.json.errors));
    return res.json.data.order.lineItems.nodes[0] as Json;
  }

  test("1. Ordered 2, Fulfilled 0, CANCEL refund 1: drops currentQuantity and unfulfilledQuantity to 1, nonFulfillableQuantity=1", async () => {
    const email = "sem-cancel@example.com";
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }], { email });
    const lineId = await lineOf(order.id, w.shop.A.id);
    const before = await w.level(w.shop.A.id);

    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "CANCEL" }],
    }, 201);

    const [st] = await lineStates(w.db, w.shop.orgId, order.id);
    assert.deepEqual({
      ordered: st.ordered,
      fulfilled: st.fulfilled,
      cancelledByRefund: st.cancelledByRefund,
      returnedByRefund: st.returnedByRefund,
      noRestockRefunded: st.noRestockRefunded,
      refunded: st.refunded,
      currentQuantity: st.currentQuantity,
      remaining: st.remaining,
      nonFulfillableQuantity: st.nonFulfillableQuantity,
      refundableQuantity: st.refundableQuantity,
    }, {
      ordered: 2, fulfilled: 0, cancelledByRefund: 1, returnedByRefund: 0, noRestockRefunded: 0,
      refunded: 1, currentQuantity: 1, remaining: 1, nonFulfillableQuantity: 1, refundableQuantity: 1,
    });

    const gqlOrder = await readAdminGqlLine(order.legacyId);
    const gqlLine = gqlOrder.lineItems.nodes[0];
    assert.deepEqual(
      [gqlLine.quantity, gqlLine.currentQuantity, gqlLine.unfulfilledQuantity, gqlLine.nonFulfillableQuantity, gqlLine.refundableQuantity],
      [2, 1, 1, 1, 1],
    );
    const refundNestedLine = gqlOrder.refunds[0].refundLineItems.nodes[0].lineItem;
    assert.deepEqual(
      [refundNestedLine.currentQuantity, refundNestedLine.unfulfilledQuantity, refundNestedLine.nonFulfillableQuantity, refundNestedLine.refundableQuantity],
      [1, 1, 1, 1],
    );

    const hookLine = await readWebhookLine(order.legacyId);
    assert.deepEqual([hookLine.quantity, hookLine.current_quantity, hookLine.fulfillable_quantity], [2, 1, 1]);

    const custLine = await readCustomerLine(email, order.legacyId);
    assert.deepEqual([custLine.quantity, custLine.refundableQuantity], [2, 1]);

    const restLine = (await w.ok("GET", `/orders/${order.number}`, undefined)).lines[0];
    assert.deepEqual(
      [restLine.quantity, restLine.refundedQuantity, restLine.currentQuantity, restLine.remainingQuantity, restLine.nonFulfillableQuantity, restLine.refundableQuantity],
      [2, 1, 1, 1, 1, 1],
    );

    assert.equal((await w.level(w.shop.A.id)).committed, before.committed - 1);
    assert.deepEqual(await w.violations(), []);
  });

  test("2. Ordered 2, Fulfilled 0, NO_RESTOCK refund 2: currentQuantity=0, refundableQuantity=0, unfulfilledQuantity stays 2 and inventory untouched", async () => {
    const email = "sem-norestock@example.com";
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }], { email });
    const lineId = await lineOf(order.id, w.shop.A.id);
    const before = await w.level(w.shop.A.id);

    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 2, restockType: "NO_RESTOCK" }],
    }, 201);

    const [st] = await lineStates(w.db, w.shop.orgId, order.id);
    assert.deepEqual({
      ordered: st.ordered,
      fulfilled: st.fulfilled,
      cancelledByRefund: st.cancelledByRefund,
      returnedByRefund: st.returnedByRefund,
      noRestockRefunded: st.noRestockRefunded,
      refunded: st.refunded,
      currentQuantity: st.currentQuantity,
      remaining: st.remaining,
      nonFulfillableQuantity: st.nonFulfillableQuantity,
      refundableQuantity: st.refundableQuantity,
    }, {
      ordered: 2, fulfilled: 0, cancelledByRefund: 0, returnedByRefund: 0, noRestockRefunded: 2,
      refunded: 2, currentQuantity: 0, remaining: 2, nonFulfillableQuantity: 0, refundableQuantity: 0,
    });

    const gqlLine = (await readAdminGqlLine(order.legacyId)).lineItems.nodes[0];
    assert.deepEqual(
      [gqlLine.quantity, gqlLine.currentQuantity, gqlLine.unfulfilledQuantity, gqlLine.nonFulfillableQuantity, gqlLine.refundableQuantity],
      [2, 0, 2, 0, 0],
    );

    const hookLine = await readWebhookLine(order.legacyId);
    assert.deepEqual([hookLine.quantity, hookLine.current_quantity, hookLine.fulfillable_quantity], [2, 0, 2]);

    const custLine = await readCustomerLine(email, order.legacyId);
    assert.deepEqual([custLine.quantity, custLine.refundableQuantity], [2, 0]);

    const restLine = (await w.ok("GET", `/orders/${order.number}`, undefined)).lines[0];
    assert.deepEqual(
      [restLine.quantity, restLine.refundedQuantity, restLine.currentQuantity, restLine.remainingQuantity, restLine.nonFulfillableQuantity, restLine.refundableQuantity],
      [2, 2, 0, 2, 0, 0],
    );

    assert.deepEqual(await w.level(w.shop.A.id), before, "NO_RESTOCK refund must leave committed stock untouched");
    assert.deepEqual(await w.violations(), []);
  });

  test("3. Ordered 3, Fulfilled 2, RETURN refund 1: currentQuantity=2, unfulfilledQuantity stays 1, remaining unit can still ship", async () => {
    const email = "sem-return@example.com";
    const order = await w.place([{ variant: w.shop.A, quantity: 3 }], { email });
    const lineId = await lineOf(order.id, w.shop.A.id);

    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineId, quantity: 2 }] }, 201);
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "RETURN" }],
    }, 201);

    const [st] = await lineStates(w.db, w.shop.orgId, order.id);
    assert.deepEqual({
      ordered: st.ordered,
      fulfilled: st.fulfilled,
      cancelledByRefund: st.cancelledByRefund,
      returnedByRefund: st.returnedByRefund,
      noRestockRefunded: st.noRestockRefunded,
      refunded: st.refunded,
      currentQuantity: st.currentQuantity,
      remaining: st.remaining,
      nonFulfillableQuantity: st.nonFulfillableQuantity,
      refundableQuantity: st.refundableQuantity,
    }, {
      ordered: 3, fulfilled: 2, cancelledByRefund: 0, returnedByRefund: 1, noRestockRefunded: 0,
      refunded: 1, currentQuantity: 2, remaining: 1, nonFulfillableQuantity: 0, refundableQuantity: 2,
    });

    const gqlOrder = await readAdminGqlLine(order.legacyId);
    const gqlLine = gqlOrder.lineItems.nodes[0];
    assert.deepEqual(
      [gqlLine.quantity, gqlLine.currentQuantity, gqlLine.unfulfilledQuantity, gqlLine.nonFulfillableQuantity, gqlLine.refundableQuantity],
      [3, 2, 1, 0, 2],
    );
    const fulfillmentNestedLine = gqlOrder.fulfillments[0].fulfillmentLineItems.nodes[0].lineItem;
    assert.deepEqual(
      [fulfillmentNestedLine.currentQuantity, fulfillmentNestedLine.unfulfilledQuantity],
      [2, 1],
    );

    const hookLine = await readWebhookLine(order.legacyId);
    assert.deepEqual([hookLine.quantity, hookLine.current_quantity, hookLine.fulfillable_quantity], [3, 2, 1]);

    const custLine = await readCustomerLine(email, order.legacyId);
    assert.deepEqual([custLine.quantity, custLine.refundableQuantity], [3, 2]);

    // The remaining 1 unfulfilled unit can still be shipped cleanly!
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineId, quantity: 1 }] }, 201);
    assert.equal((await w.ok("GET", `/orders/${order.number}`, undefined)).order.fulfillmentStatus, "fulfilled");
    assert.deepEqual(await w.violations(), []);
  });

  test("4. Ordered 2, Fulfilled 0, partial CANCEL 1 then partial NO_RESTOCK 1: cumulative currentQuantity=0, remaining=1", async () => {
    const email = "sem-mixed@example.com";
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }], { email });
    const lineId = await lineOf(order.id, w.shop.A.id);

    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "CANCEL" }],
    }, 201);
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "NO_RESTOCK" }],
    }, 201);

    const [st] = await lineStates(w.db, w.shop.orgId, order.id);
    assert.deepEqual({
      ordered: st.ordered,
      cancelledByRefund: st.cancelledByRefund,
      noRestockRefunded: st.noRestockRefunded,
      refunded: st.refunded,
      currentQuantity: st.currentQuantity,
      remaining: st.remaining,
      nonFulfillableQuantity: st.nonFulfillableQuantity,
      refundableQuantity: st.refundableQuantity,
    }, {
      ordered: 2, cancelledByRefund: 1, noRestockRefunded: 1, refunded: 2,
      currentQuantity: 0, remaining: 1, nonFulfillableQuantity: 1, refundableQuantity: 0,
    });

    const gqlLine = (await readAdminGqlLine(order.legacyId)).lineItems.nodes[0];
    assert.deepEqual(
      [gqlLine.quantity, gqlLine.currentQuantity, gqlLine.unfulfilledQuantity, gqlLine.nonFulfillableQuantity, gqlLine.refundableQuantity],
      [2, 0, 1, 1, 0],
    );

    const hookLine = await readWebhookLine(order.legacyId);
    assert.deepEqual([hookLine.quantity, hookLine.current_quantity, hookLine.fulfillable_quantity], [2, 0, 1]);

    const custLine = await readCustomerLine(email, order.legacyId);
    assert.deepEqual([custLine.quantity, custLine.refundableQuantity], [2, 0]);

    assert.deepEqual(await w.violations(), []);
  });

  test("5. Edited order (1 -> 3) and edited+refunded line state preserve placed quantity vs currentQuantity and unfulfilledQuantity", async () => {
    const email = "sem-edit-refund@example.com";
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email });
    const lineId = await lineOf(order.id, w.shop.B.id);

    await w.ok("POST", `/orders/${order.number}/edits`, {
      by: "staff",
      changes: [{ op: "set_quantity", lineId, quantity: 3 }],
    }, 201);

    // Before any refund: original placed quantity=1, edited ordered/current/unfulfilled/refundable=3.
    const editedGql = (await readAdminGqlLine(order.legacyId)).lineItems.nodes[0];
    assert.deepEqual(
      [editedGql.quantity, editedGql.currentQuantity, editedGql.unfulfilledQuantity, editedGql.nonFulfillableQuantity, editedGql.refundableQuantity],
      [1, 3, 3, 0, 3],
    );
    const editedHook = await readWebhookLine(order.legacyId);
    assert.deepEqual([editedHook.quantity, editedHook.current_quantity, editedHook.fulfillable_quantity], [1, 3, 3]);
    const editedCust = await readCustomerLine(email, order.legacyId);
    assert.deepEqual([editedCust.quantity, editedCust.refundableQuantity], [3, 3]);

    // Also verify edit + partial refund combined (e.g. historical/imported order with edited_quantity=3 and 1 CANCEL refund):
    const refundId = randomUUIDv7();
    const stripeRefundId = `re_sem_edit_${refundId.slice(0, 8)}`;
    await w.t.db.insert(refunds).values({
      orgId: w.shop.orgId,
      id: refundId,
      orderId: order.id,
      amountMinor: 1000n,
      stripeRefundId,
      status: "succeeded",
      reason: "partial cancel after edit",
    });
    await w.t.db.insert(paymentTransactions).values({
      orgId: w.shop.orgId,
      id: randomUUIDv7(),
      orderId: order.id,
      kind: "refund",
      status: "succeeded",
      provider: "stripe",
      amountMinor: 1000n,
      currency: order.currency,
      stripeObjectId: stripeRefundId,
      providerEventId: refundId,
    });
    await w.t.db.insert(refundLines).values({
      orgId: w.shop.orgId,
      refundId,
      orderId: order.id,
      orderLineId: lineId,
      quantity: 1,
      amountMinor: 1000n,
      subtotalMinor: 1000n,
      taxMinor: 0n,
      restock: true,
      restockType: "CANCEL",
      locationId: w.shop.locationId,
    });
    await w.t.db.update(orders).set({ refundedMinor: 1000n, financialStatus: "partially_refunded" })
      .where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    await w.t.db.update(inventoryLevels).set({ committed: sql`${inventoryLevels.committed} - 1` })
      .where(and(eq(inventoryLevels.orgId, w.shop.orgId), eq(inventoryLevels.variantId, w.shop.B.id), eq(inventoryLevels.locationId, w.shop.locationId)));
    await w.t.db.insert(inventoryAdjustments).values({
      orgId: w.shop.orgId,
      id: randomUUIDv7(),
      variantId: w.shop.B.id,
      locationId: w.shop.locationId,
      committedDelta: -1,
      reason: "order_cancelled",
      refType: "refund_line",
      refId: refundId,
    });

    const gqlLine = (await readAdminGqlLine(order.legacyId)).lineItems.nodes[0];
    assert.deepEqual(
      [gqlLine.quantity, gqlLine.currentQuantity, gqlLine.unfulfilledQuantity, gqlLine.nonFulfillableQuantity, gqlLine.refundableQuantity],
      [1, 2, 2, 1, 2],
    );

    const hookLine = await readWebhookLine(order.legacyId);
    assert.deepEqual([hookLine.quantity, hookLine.current_quantity, hookLine.fulfillable_quantity], [1, 2, 2]);

    const custLine = await readCustomerLine(email, order.legacyId);
    assert.deepEqual([custLine.quantity, custLine.refundableQuantity], [3, 2]);

    assert.deepEqual(await w.violations(), []);
  });

  test("6. Failed NO_RESTOCK refund (even with refund_plans.restocked = true) does NOT reduce currentQuantity or refundableQuantity", async () => {
    const email = "sem-failed-norestock@example.com";
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { email });
    const lineId = await lineOf(order.id, w.shop.B.id);
    const refundId = randomUUIDv7();
    const stripeRefundId = `re_sem_failed_${refundId.slice(0, 8)}`;

    await w.t.db.insert(refunds).values({
      orgId: w.shop.orgId,
      id: refundId,
      orderId: order.id,
      amountMinor: 1000n,
      stripeRefundId,
      status: "failed",
      reason: "bank declined",
    });
    await w.t.db.insert(paymentTransactions).values({
      orgId: w.shop.orgId,
      id: randomUUIDv7(),
      orderId: order.id,
      kind: "refund",
      status: "failed",
      provider: "stripe",
      amountMinor: 1000n,
      currency: order.currency,
      stripeObjectId: stripeRefundId,
      providerEventId: refundId,
    });
    await w.t.db.insert(refundPlans).values({
      orgId: w.shop.orgId,
      requestId: refundId,
      orderId: order.id,
      committedMinor: 0n,
      stripeMinor: 1000n,
      restockPlan: [],
      restocked: true,
      result: {},
    });
    await w.t.db.insert(refundLines).values({
      orgId: w.shop.orgId,
      refundId,
      orderId: order.id,
      orderLineId: lineId,
      quantity: 1,
      amountMinor: 1000n,
      subtotalMinor: 1000n,
      taxMinor: 0n,
      restock: false,
      restockType: "NO_RESTOCK",
    });

    const [st] = await lineStates(w.db, w.shop.orgId, order.id);
    assert.deepEqual(
      [st.noRestockRefunded, st.refunded, st.currentQuantity, st.refundableQuantity],
      [0, 0, 2, 2],
    );

    const gqlLine = (await readAdminGqlLine(order.legacyId)).lineItems.nodes[0];
    assert.deepEqual([gqlLine.currentQuantity, gqlLine.refundableQuantity], [2, 2]);
    const custLine = await readCustomerLine(email, order.legacyId);
    assert.equal(custLine.refundableQuantity, 2);
    assert.deepEqual(await w.violations(), []);
  });

  test("7. Cancelled order reports unfulfilledQuantity=0 and nonFulfillableQuantity=ordered in Admin GraphQL and fulfillable_quantity=0 in webhook", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    await w.ok("POST", `/orders/${order.number}/cancel`, { reason: "customer", restock: true });

    const gqlLine = (await readAdminGqlLine(order.legacyId)).lineItems.nodes[0];
    assert.deepEqual(
      [gqlLine.quantity, gqlLine.currentQuantity, gqlLine.unfulfilledQuantity, gqlLine.nonFulfillableQuantity, gqlLine.refundableQuantity],
      [2, 2, 0, 2, 2],
    );

    const hookLine = await readWebhookLine(order.legacyId);
    assert.deepEqual([hookLine.quantity, hookLine.current_quantity, hookLine.fulfillable_quantity], [2, 2, 0]);
    assert.deepEqual(await w.violations(), []);
  });

  test("8. Bank-reversed RETURN refund reopens monetary quantities without double-counting after a reopened NO_RESTOCK refund", async () => {
    const email = "sem-bank-rev-return@example.com";
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email });
    const lineId = await lineOf(order.id, w.shop.B.id);

    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const { refund } = await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "RETURN" }],
    }, 201);

    // Bank reverses the payout: physical stock stays returned, but monetary refund is reopened.
    const failedEvent = stripeEvent("refund.failed", {
      id: refund.id, payment_intent: order.stripePaymentIntentId, status: "failed", amount: 1000, currency: "cad",
    });
    assert.equal((await deliver(w.app, w.shop.orgId, failedEvent)).status, 200);

    const [stAfterFail] = await lineStates(w.db, w.shop.orgId, order.id);
    assert.deepEqual({
      ordered: stAfterFail.ordered,
      fulfilled: stAfterFail.fulfilled,
      returnedByRefund: stAfterFail.returnedByRefund,
      noRestockRefunded: stAfterFail.noRestockRefunded,
      refunded: stAfterFail.refunded,
      currentQuantity: stAfterFail.currentQuantity,
      returnable: stAfterFail.returnable,
      remaining: stAfterFail.remaining,
      nonFulfillableQuantity: stAfterFail.nonFulfillableQuantity,
      refundableQuantity: stAfterFail.refundableQuantity,
    }, {
      ordered: 1, fulfilled: 1, returnedByRefund: 1, noRestockRefunded: 0,
      refunded: 0, currentQuantity: 1, returnable: 0, remaining: 0,
      nonFulfillableQuantity: 0, refundableQuantity: 1,
    });

    const gqlAfterFail = (await readAdminGqlLine(order.legacyId)).lineItems.nodes[0];
    assert.deepEqual(
      [gqlAfterFail.currentQuantity, gqlAfterFail.unfulfilledQuantity, gqlAfterFail.nonFulfillableQuantity, gqlAfterFail.refundableQuantity],
      [1, 0, 0, 1],
    );
    const custAfterFail = await readCustomerLine(email, order.legacyId);
    assert.equal(custAfterFail.refundableQuantity, 1);
    const restAfterFail = (await w.ok("GET", `/orders/${order.number}`, undefined)).lines[0];
    assert.deepEqual([restAfterFail.refundedQuantity, restAfterFail.currentQuantity, restAfterFail.refundableQuantity], [0, 1, 1]);

    // Merchant re-issues the monetary refund as NO_RESTOCK: refunded must be 1 (NOT 2).
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "NO_RESTOCK" }],
    }, 201);

    const [stAfterReopen] = await lineStates(w.db, w.shop.orgId, order.id);
    assert.deepEqual({
      returnedByRefund: stAfterReopen.returnedByRefund,
      noRestockRefunded: stAfterReopen.noRestockRefunded,
      refunded: stAfterReopen.refunded,
      currentQuantity: stAfterReopen.currentQuantity,
      returnable: stAfterReopen.returnable,
      refundableQuantity: stAfterReopen.refundableQuantity,
    }, {
      returnedByRefund: 1, noRestockRefunded: 1, refunded: 1, currentQuantity: 0, returnable: 0, refundableQuantity: 0,
    });

    const gqlAfterReopen = (await readAdminGqlLine(order.legacyId)).lineItems.nodes[0];
    assert.deepEqual([gqlAfterReopen.currentQuantity, gqlAfterReopen.refundableQuantity], [0, 0]);
    const custAfterReopen = await readCustomerLine(email, order.legacyId);
    assert.equal(custAfterReopen.refundableQuantity, 0);
    const restAfterReopen = (await w.ok("GET", `/orders/${order.number}`, undefined)).lines[0];
    assert.deepEqual([restAfterReopen.refundedQuantity, restAfterReopen.currentQuantity, restAfterReopen.refundableQuantity], [1, 0, 0]);
    assert.deepEqual(await w.violations(), []);
  });

  test("9. Bank-reversed CANCEL refund keeps stock released while reopening monetary quantities and clamping nonFulfillableQuantity", async () => {
    const email = "sem-bank-rev-cancel@example.com";
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { email });
    const lineId = await lineOf(order.id, w.shop.B.id);

    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineId, quantity: 1 }] }, 201);
    const { refund } = await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "CANCEL" }],
    }, 201);

    const failedEvent = stripeEvent("refund.failed", {
      id: refund.id, payment_intent: order.stripePaymentIntentId, status: "failed", amount: 1000, currency: "cad",
    });
    assert.equal((await deliver(w.app, w.shop.orgId, failedEvent)).status, 200);

    const [stAfterFail] = await lineStates(w.db, w.shop.orgId, order.id);
    assert.deepEqual({
      ordered: stAfterFail.ordered,
      fulfilled: stAfterFail.fulfilled,
      cancelledByRefund: stAfterFail.cancelledByRefund,
      noRestockRefunded: stAfterFail.noRestockRefunded,
      refunded: stAfterFail.refunded,
      currentQuantity: stAfterFail.currentQuantity,
      remaining: stAfterFail.remaining,
      nonFulfillableQuantity: stAfterFail.nonFulfillableQuantity,
      refundableQuantity: stAfterFail.refundableQuantity,
    }, {
      ordered: 2, fulfilled: 1, cancelledByRefund: 1, noRestockRefunded: 0,
      refunded: 0, currentQuantity: 2, remaining: 0,
      nonFulfillableQuantity: 1, refundableQuantity: 2,
    });

    const gqlAfterFail = (await readAdminGqlLine(order.legacyId)).lineItems.nodes[0];
    assert.deepEqual(
      [gqlAfterFail.currentQuantity, gqlAfterFail.unfulfilledQuantity, gqlAfterFail.nonFulfillableQuantity, gqlAfterFail.refundableQuantity],
      [2, 0, 1, 2],
    );
    const hookAfterFail = await readWebhookLine(order.legacyId);
    assert.deepEqual([hookAfterFail.quantity, hookAfterFail.current_quantity, hookAfterFail.fulfillable_quantity], [2, 2, 0]);
    const restAfterFail = (await w.ok("GET", `/orders/${order.number}`, undefined)).lines[0];
    assert.deepEqual([restAfterFail.refundedQuantity, restAfterFail.currentQuantity, restAfterFail.refundableQuantity], [0, 2, 2]);

    // Merchant re-issues the monetary refund as NO_RESTOCK: refunded must be 1 (NOT 2), refundableQuantity drops to 1.
    await w.ok("POST", `/orders/${order.number}/refunds`, {
      refundLineItems: [{ lineItemId: lineId, quantity: 1, restockType: "NO_RESTOCK" }],
    }, 201);

    const [stAfterReopen] = await lineStates(w.db, w.shop.orgId, order.id);
    assert.deepEqual({
      cancelledByRefund: stAfterReopen.cancelledByRefund,
      noRestockRefunded: stAfterReopen.noRestockRefunded,
      refunded: stAfterReopen.refunded,
      currentQuantity: stAfterReopen.currentQuantity,
      remaining: stAfterReopen.remaining,
      nonFulfillableQuantity: stAfterReopen.nonFulfillableQuantity,
      refundableQuantity: stAfterReopen.refundableQuantity,
    }, {
      cancelledByRefund: 1, noRestockRefunded: 1, refunded: 1, currentQuantity: 1, remaining: 0, nonFulfillableQuantity: 1, refundableQuantity: 1,
    });

    const gqlAfterReopen = (await readAdminGqlLine(order.legacyId)).lineItems.nodes[0];
    assert.deepEqual(
      [gqlAfterReopen.currentQuantity, gqlAfterReopen.unfulfilledQuantity, gqlAfterReopen.nonFulfillableQuantity, gqlAfterReopen.refundableQuantity],
      [1, 0, 1, 1],
    );
    const custAfterReopen = await readCustomerLine(email, order.legacyId);
    assert.equal(custAfterReopen.refundableQuantity, 1);
    const restAfterReopen = (await w.ok("GET", `/orders/${order.number}`, undefined)).lines[0];
    assert.deepEqual([restAfterReopen.refundedQuantity, restAfterReopen.currentQuantity, restAfterReopen.refundableQuantity], [1, 1, 1]);
    assert.deepEqual(await w.violations(), []);
  });
});
