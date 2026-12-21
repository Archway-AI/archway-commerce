// F3 (L4): on API version 2026-11-18.endive an `invoice.paid` names no payment intent; Stripe lists it under GET /v1/invoice_payments. A subscription's
// orders must still carry their payment intent, so the admin refund route can refund them as it refunds a checkout's order. Real routes, Postgres and
// the fake Stripe, whose invoice payments list has Stripe's shape.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { stripeEvent, STRIPE_CREATED } from "../checkout/test-support.ts";
import { orders, paymentTransactions, providerEvents, refunds, sellingPlans } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

describe("a subscription invoice that names no payment intent (F3)", () => {
  let w: World;
  let restoreLog: () => void;
  let checkoutId: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subinvpay");
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }]);
    const started = await startCheckout(w, cart);
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started))).status, 200);
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  const post = (event: ReturnType<typeof stripeEvent>) => deliver(w.app, w.shop.orgId, event);
  const orderOf = async (invoice: string) => w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, invoice)));
  const invariantsHold = async () => {
    const found = await checkInvariants(w.t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  };

  test("the first invoice's payment intent comes from its payments list and lands on the checkout's order", async () => {
    w.stripe.paidInvoice("in_test_1", "pi_endive_first", 1400, "ch_endive_first");
    const first = invoiceObject(w, checkoutId, { id: "in_test_1", reason: "subscription_create", total: 1400, intent: null });
    assert.equal("payment_intent" in first, false);
    assert.equal((await post(stripeEvent("invoice.paid", first))).status, 200);
    const [order] = await orderOf("in_test_1");
    assert.equal(order.stripePaymentIntentId, "pi_endive_first");
    // Stripe sends the first invoice's charge.succeeded before this order exists, with no shop metadata: the charge id comes from the intent here.
    assert.equal(order.stripeChargeId, "ch_endive_first");
    assert.deepEqual(w.stripe.invoicePaymentCalls, ["in_test_1"]);
  });

  test("a renewal's order is made with its payment intent, and its sale names it", async () => {
    w.stripe.paidInvoice("in_endive_renewal", "pi_endive_renewal", 1400, "ch_endive_renewal");
    const renewal = invoiceObject(w, checkoutId, { id: "in_endive_renewal", total: 1400, intent: null });
    assert.equal((await post(stripeEvent("invoice.paid", renewal))).status, 200);
    const [order] = await orderOf("in_endive_renewal");
    assert.deepEqual([order.stripePaymentIntentId, order.stripeChargeId, order.financialStatus, order.capturedMinor, order.totalMinor], ["pi_endive_renewal", "ch_endive_renewal", "paid", 1400n, 1400n]);
    const sales = await w.t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.kind, "sale")));
    assert.deepEqual(sales.map((s) => s.providerPaymentId), ["pi_endive_renewal"]);
    await invariantsHold();
  });

  test("the admin refund route refunds that renewal as it refunds a checkout's order", async () => {
    const [order] = await orderOf("in_endive_renewal");
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.id}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ reason: "F3", amountMinor: 300 }),
    });
    assert.equal(res.status, 201, await res.clone().text());
    assert.deepEqual(w.stripe.refundCalls.map((c) => [c.params.payment_intent, c.params.amount]), [["pi_endive_renewal", 300]]);
    const rows = await w.t.db.select().from(refunds).where(eq(refunds.orderId, order.id));
    assert.deepEqual(rows.map((r) => [r.amountMinor, r.status]), [[300n, "succeeded"]]);
    const refundTx = await w.t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orderId, order.id), eq(paymentTransactions.kind, "refund")));
    assert.deepEqual(refundTx.map((t) => [t.amountMinor, t.status]), [[300n, "succeeded"]]);
    const [after] = await w.t.db.select().from(orders).where(eq(orders.id, order.id));
    assert.deepEqual([after.capturedMinor, after.refundedMinor, after.financialStatus], [1400n, 300n, "partially_refunded"]);
    const view = await w.admin(`/orders/${order.number}`, {}, "GET");
    assert.equal(((await view.json()) as Json).order.amountOwedMinor, "0");
    await invariantsHold();
  });

  test("when the payments list cannot be read, the event is kept unprocessed, no order is made, and Stripe's retry makes it once", async () => {
    w.stripe.paidInvoice("in_endive_down", "pi_endive_down", 1400);
    const event = stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id: "in_endive_down", total: 1400, intent: null }));
    w.stripe.failInvoicePayments = true;
    try {
      assert.equal((await post(event)).status, 500);
    } finally {
      w.stripe.failInvoicePayments = false;
    }
    assert.deepEqual(await orderOf("in_endive_down"), []);
    const [kept] = await w.t.db.select().from(providerEvents).where(eq(providerEvents.eventId, event.id));
    assert.equal(kept.processedAt, null);
    assert.equal(kept.lastError, "settlement_failed");
    assert.equal((await post(event)).status, 200);
    const made = await orderOf("in_endive_down");
    assert.deepEqual(made.map((o) => o.stripePaymentIntentId), ["pi_endive_down"]);
    await invariantsHold();
  });

  test("when the payment intent cannot be read, whose it is is unknown: the event is kept, and the retry links the intent with its charge", async () => {
    w.stripe.paidInvoice("in_endive_nocharge", "pi_endive_nocharge", 1400, "ch_endive_nocharge");
    const event = stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id: "in_endive_nocharge", total: 1400, intent: null }));
    w.stripe.failRetrievePaymentIntent = true;
    try {
      assert.equal((await post(event)).status, 500);
    } finally {
      w.stripe.failRetrievePaymentIntent = false;
    }
    assert.ok(w.stripe.paymentIntentRetrieves.includes("pi_endive_nocharge"), "the retrieve was tried");
    assert.deepEqual(await orderOf("in_endive_nocharge"), []);
    const [kept] = await w.t.db.select().from(providerEvents).where(eq(providerEvents.eventId, event.id));
    assert.ok(!kept.processedAt && kept.lastError, "kept with its error");
    assert.equal((await post(event)).status, 200);
    assert.deepEqual((await orderOf("in_endive_nocharge")).map((o) => [o.stripePaymentIntentId, o.stripeChargeId, o.financialStatus]), [["pi_endive_nocharge", "ch_endive_nocharge", "paid"]]);
    await invariantsHold();
  });

  test("a paid invoice whose payments list holds no paid payment is kept for a retry too", async () => {
    const event = stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id: "in_endive_empty", total: 1400, intent: null }));
    assert.equal((await post(event)).status, 500);
    assert.deepEqual(await orderOf("in_endive_empty"), []);
    w.stripe.paidInvoice("in_endive_empty", "pi_endive_empty", 1400);
    assert.equal((await post(event)).status, 200);
    assert.deepEqual((await orderOf("in_endive_empty")).map((o) => o.stripePaymentIntentId), ["pi_endive_empty"]);
  });

  test("the same invoice again, under the same event id or another, is one order with one payment intent", async () => {
    const invoice = invoiceObject(w, checkoutId, { id: "in_endive_renewal", total: 1400, intent: null });
    const again = stripeEvent("invoice.paid", invoice);
    assert.equal((await post(again)).status, 200);
    assert.equal((await post(again)).status, 200);
    assert.equal((await post(stripeEvent("invoice.paid", invoice))).status, 200);
    const all = await orderOf("in_endive_renewal");
    assert.deepEqual(all.map((o) => [o.stripePaymentIntentId, o.stripeChargeId]), [["pi_endive_renewal", "ch_endive_renewal"]]);
    const sales = await w.t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orderId, all[0].id), eq(paymentTransactions.kind, "sale")));
    assert.equal(sales.length, 1);
    await invariantsHold();
  });

  test("an invoice in the older shape, which names its payment intent, is taken as it is, with no list call", async () => {
    const calls = w.stripe.invoicePaymentCalls.length;
    const old = invoiceObject(w, checkoutId, { id: "in_basil_renewal", total: 1400, intent: "pi_basil_renewal" });
    assert.equal((await post(stripeEvent("invoice.paid", old))).status, 200);
    assert.deepEqual((await orderOf("in_basil_renewal")).map((o) => o.stripePaymentIntentId), ["pi_basil_renewal"]);
    assert.equal(w.stripe.invoicePaymentCalls.length, calls);
    await invariantsHold();
  });

  test("the risk of a renewal's charge is recovered through the intent its payments list names", async () => {
    assert.equal((await w.admin("/checkout-settings", { autoFulfill: "ALL" }, "PATCH")).status, 200);
    w.stripe.paidInvoice("in_endive_risk", "pi_endive_risk", 1400);
    (w.stripe.listedCharges as Json[]).push({ id: "ch_endive_risk", object: "charge", status: "succeeded", livemode: false, paid: true, amount: 1400, amount_refunded: 0, currency: "cad",
      payment_intent: "pi_endive_risk", created: STRIPE_CREATED, metadata: {}, outcome: { risk_level: "normal", risk_score: 10, type: "authorized" } });
    const charges = w.stripe.listCalls.charges;
    assert.equal((await post(stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id: "in_endive_risk", total: 1400, intent: null })))).status, 200);
    assert.equal(w.stripe.listCalls.charges, charges + 1);
    const [risk] = await w.t.db.select().from(providerEvents).where(eq(providerEvents.eventId, "archway_risk:ch_endive_risk"));
    assert.ok(risk?.processedAt, "the recovered charge.succeeded was processed");
    await invariantsHold();
  });
});
