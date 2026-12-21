import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { chargeObject, deliver, stripeEvent } from "../checkout/test-support.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { insertRequest } from "../governance/ledger.ts";
import { orderWorld, type OrderWorld, type Json } from "./test-support.ts";

describe("edits after a refund or return", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("retedit", { stockA: 50 });
    await w.t.pool.query("update base.cm__shops set tax_mode='stripe_tax', flat_shipping_minor=0 where org_id=$1", [w.shop.orgId]);
    w.stripe.taxRateBps = 1300;
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  async function place() {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { tax: 390, shippingTax: 0 });
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    return { order, lineId: line.id as string };
  }

  async function receive(orderId: string, lineId: string) {
    const { return: ret } = await w.ok("POST", `/orders/${orderId}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity: 1 }] }, 201);
    const { return: approved } = await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    return ret.id as string;
  }

  async function bookRefund(paymentIntent: string, refundId: string, amount: number) {
    const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent, orgId: w.shop.orgId, amountRefunded: amount,
      refunds: [{ id: refundId, amount, reason: "requested_by_customer", created: 1_800_000_500, metadata: w.stripe.refundCalls.at(-1)!.params.metadata as Record<string, string> }] }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
  }

  test("a standalone refund of a settled order does not increase the next payment", async () => {
    const { order } = await place();
    const { refund } = await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 1130, reason: "Service credit" }, 201);
    await bookRefund(order.stripePaymentIntentId!, refund.id, 1130);
    const session = (await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201)).calculatedOrder;
    assert.equal(session.balance.kind, "settled");
    const addition = await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    assert.deepEqual(addition.calculatedOrder.balance, { kind: "owed", amountMinor: "2260" });
  });

  test("a pending refund settles only the corresponding edit credit and a failed refund releases it", async () => {
    const { order, lineId } = await place();
    const session = (await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201)).calculatedOrder;
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${lineId}/quantity`, { quantity: 1 });
    const removed = await w.ok("POST", `/edit-sessions/${session.id}/commit`, {}, 201);
    assert.equal(removed.refundOffer.amountMinor, "2260");
    w.stripe.refundStatus = "pending";
    try {
      const { refund } = await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 1130, reason: "First half" }, 201);
      const next = (await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201)).calculatedOrder;
      assert.deepEqual(next.balance, { kind: "refundable", amountMinor: "1130" });
      const failed = stripeEvent("refund.failed", {
        object: "refund", id: refund.id, payment_intent: order.stripePaymentIntentId, status: "failed", currency: "cad", amount: 1130,
        metadata: w.stripe.refundCalls.at(-1)!.params.metadata,
      });
      assert.equal((await deliver(w.app, w.shop.orgId, failed)).status, 200);
      const { calculatedOrder } = await w.ok("GET", `/edit-sessions/${next.id}`, undefined);
      assert.deepEqual(calculatedOrder.balance, { kind: "refundable", amountMinor: "2260" });
    } finally {
      w.stripe.refundStatus = "succeeded";
    }
  });

  test("a 1130 return refund leaves only the 2260 addition on the payment link", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses an edit on an order with a live return; PR #39 expects the edit to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const { order, lineId } = await place();
    const returnId = await receive(order.id, lineId);
    const { refund } = await w.ok("POST", `/returns/${returnId}/refund`, {}, 201);
    assert.equal(refund.amountMinor, 1130);
    await bookRefund(order.stripePaymentIntentId!, refund.id, 1130);
    const { calculatedOrder: session } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const committed = await w.ok("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link" }, 201);
    const link = [...w.stripe.sessions.values()].find(s => s.params.metadata?.order_edit_id === committed.orderEdit.id)!;
    assert.deepEqual([committed.balance.amountMinor, (link.params.line_items as Json[])[0].price_data.unit_amount], ["2260", 2260]);
    assert.equal((await w.ok("GET", `/orders/${order.id}`, undefined)).order.amountOwedMinor, "2260");
  });

  test("a Base refund reserved but not paid counts once: the link asks exactly what is owed, before and after Stripe books it", async () => {
    const { order, lineId } = await place();
    const orgId = w.shop.orgId;
    const removal = (await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201)).calculatedOrder;
    await w.ok("PUT", `/edit-sessions/${removal.id}/line-items/${lineId}/quantity`, { quantity: 1 });
    assert.equal((await w.ok("POST", `/edit-sessions/${removal.id}/commit`, {}, 201)).refundOffer.amountMinor, "2260");
    // Base decided and ran a refund of half the edit credit. Stripe has not reported it, so only the reservation knows of it.
    const baseRequestId = `breq_${crypto.randomUUID()}`;
    await insertRequest(w.t.db, "base", {
      orgId, action: "cm.payment.refund", params: { idOrNumber: order.id, amountMinor: 1130 }, paramsSha256: crypto.randomUUID(),
      movesMoney: true, level: 1, requester: { kind: "person", role: "owner", display: "Owner", orgId, id: crypto.randomUUID() },
      idempotencyKey: crypto.randomUUID(), status: "executed", executor: "base", approval: "policy", baseRequestId, reason: "Edit credit", now: new Date(),
    });
    const { calculatedOrder: session } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    assert.deepEqual(session.balance, { kind: "refundable", amountMinor: "1130" }, "the reserved half cannot be refunded again");
    const addition = await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    assert.deepEqual(addition.calculatedOrder.balance, { kind: "owed", amountMinor: "1130" }, "only the unreserved half pays for the addition");
    const committed = await w.ok("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link" }, 201);
    const link = [...w.stripe.sessions.values()].find(s => s.params.metadata?.order_edit_id === committed.orderEdit.id)!;
    assert.deepEqual([committed.balance.amountMinor, (link.params.line_items as Json[])[0].price_data.unit_amount], ["1130", 1130]);

    // Stripe reports Base's refund after the edit. The refund is the one already reserved, so what is owed does not move.
    const booked = stripeEvent("charge.refunded", chargeObject({ paymentIntent: order.stripePaymentIntentId!, orgId, amountRefunded: 1130, currency: order.currency.toLowerCase(),
      refunds: [{ id: `re_${crypto.randomUUID()}`, amount: 1130, status: "succeeded", created: 1_900_000_000, metadata: { governance_request_id: baseRequestId } }] }));
    assert.equal((await deliver(w.app, orgId, booked)).status, 200);
    const after = (await w.ok("GET", `/orders/${order.id}`, undefined)).order;
    assert.deepEqual([after.totals.refundedMinor, after.amountOwedMinor], ["1130", "1130"]);
  });

  test("a Base refund that Stripe books and then reports failed releases its reservation: the credit pays for an added item in full", async () => {
    const { order, lineId } = await place();
    const orgId = w.shop.orgId;
    const removal = (await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201)).calculatedOrder;
    await w.ok("PUT", `/edit-sessions/${removal.id}/line-items/${lineId}/quantity`, { quantity: 1 });
    assert.equal((await w.ok("POST", `/edit-sessions/${removal.id}/commit`, {}, 201)).refundOffer.amountMinor, "2260");
    const baseRequestId = `breq_${crypto.randomUUID()}`;
    await insertRequest(w.t.db, "base", {
      orgId, action: "cm.payment.refund", params: { idOrNumber: order.id, amountMinor: 1130 }, paramsSha256: crypto.randomUUID(),
      movesMoney: true, level: 1, requester: { kind: "person", role: "owner", display: "Owner", orgId, id: crypto.randomUUID() },
      idempotencyKey: crypto.randomUUID(), status: "executed", executor: "base", approval: "policy", baseRequestId, reason: "Edit credit", now: new Date(),
    });
    const refundId = `re_${crypto.randomUUID()}`;
    const metadata = { governance_request_id: baseRequestId };
    assert.equal((await deliver(w.app, orgId, stripeEvent("charge.refunded", chargeObject({ paymentIntent: order.stripePaymentIntentId!, orgId, amountRefunded: 1130,
      currency: order.currency.toLowerCase(), refunds: [{ id: refundId, amount: 1130, status: "succeeded", created: 1_900_000_000, metadata }] })))).status, 200);
    assert.equal((await deliver(w.app, orgId, stripeEvent("refund.failed", { id: refundId, object: "refund", amount: 1130, currency: order.currency.toLowerCase(),
      status: "failed", payment_intent: order.stripePaymentIntentId, metadata }))).status, 200);
    assert.equal((await w.ok("GET", `/orders/${order.id}`, undefined)).order.totals.refundedMinor, "0");

    const { calculatedOrder: session } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    assert.deepEqual(session.balance, { kind: "refundable", amountMinor: "2260" }, "no money went back, so the whole credit is refundable");
    const addition = await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    assert.equal(addition.calculatedOrder.balance.kind, "settled");
    const committed = await w.ok("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link" }, 201);
    assert.equal(committed.balance.kind, "settled");
    assert.equal((await w.ok("GET", `/orders/${order.id}`, undefined)).order.amountOwedMinor, "0");
  });

  test("a Base refund of a return spends the return's credit, not an edit's, before and after Stripe books it", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses an edit on an order with a live return; PR #39 expects the edit to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const { order, lineId } = await place();
    const orgId = w.shop.orgId;
    const returnId = await receive(order.id, lineId);
    const removal = (await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201)).calculatedOrder;
    await w.ok("PUT", `/edit-sessions/${removal.id}/line-items/${lineId}/quantity`, { quantity: 1 });
    assert.equal((await w.ok("POST", `/edit-sessions/${removal.id}/commit`, {}, 201)).refundOffer.amountMinor, "2260");
    const baseRequestId = `breq_${crypto.randomUUID()}`;
    await insertRequest(w.t.db, "base", {
      orgId, action: "cm.payment.refund", params: { idOrNumber: order.id, amountMinor: 1130, returnId }, paramsSha256: crypto.randomUUID(),
      movesMoney: true, level: 1, requester: { kind: "person", role: "owner", display: "Owner", orgId, id: crypto.randomUUID() },
      idempotencyKey: crypto.randomUUID(), status: "executed", executor: "base", approval: "policy", baseRequestId, reason: "Return", now: new Date(),
    });
    const { calculatedOrder: session } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    assert.deepEqual(session.balance, { kind: "refundable", amountMinor: "2260" });
    const booked = stripeEvent("charge.refunded", chargeObject({ paymentIntent: order.stripePaymentIntentId!, orgId, amountRefunded: 1130, currency: order.currency.toLowerCase(),
      refunds: [{ id: `re_${crypto.randomUUID()}`, amount: 1130, status: "succeeded", created: 1_900_000_000, metadata: { governance_request_id: baseRequestId } }] }));
    assert.equal((await deliver(w.app, orgId, booked)).status, 200);
    const { calculatedOrder: reread } = await w.ok("GET", `/edit-sessions/${session.id}`, undefined);
    assert.deepEqual(reread.balance, { kind: "refundable", amountMinor: "2260" }, "the booked refund keeps its return");
  });

  test("a received unit keeps its 1130 credit when another edit removes the remaining two", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses an edit on an order with a live return; PR #39 expects the edit to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const { order, lineId } = await place();
    const session = (await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201)).calculatedOrder;
    const quantity = `/edit-sessions/${session.id}/line-items/${lineId}/quantity`;
    await w.ok("PUT", quantity, { quantity: 0 });
    const returnId = await receive(order.id, lineId);
    const stale = await w.admin("POST", `/edit-sessions/${session.id}/commit`, {});
    assert.equal(stale.status, 409);
    assert.equal((await w.admin("PUT", quantity, { quantity: 0 })).status, 409);
    assert.equal((await w.admin("POST", `/orders/${order.id}/edits`, { by: "staff", changes: [{ op: "remove", lineId }] })).status, 409);
    await w.ok("PUT", quantity, { quantity: 1 });
    const done = await w.ok("POST", `/edit-sessions/${session.id}/commit`, {}, 201);
    assert.equal(done.refundOffer.amountMinor, "2260");
    assert.equal((await w.ok("GET", `/returns/${returnId}`, undefined)).refund.refundableMinor, "1130");

    const next = (await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201)).calculatedOrder;
    await w.ok("POST", `/edit-sessions/${next.id}/line-items/${lineId}/discounts`, {
      discount: { description: "Write-off", percentValue: 100 },
    }, 201);
    const discount = await w.admin("POST", `/edit-sessions/${next.id}/commit`, {});
    assert.equal(discount.status, 409);
    assert.equal(discount.json.userErrors[0].code, "RETURN_CREDIT_RESERVED");
    assert.equal((await w.ok("GET", `/returns/${returnId}`, undefined)).refund.refundableMinor, "1130");
  });
});
