// The review walks of the F3 change (VSUBFIX1, Codex on c42cb9b1): invoices that are not one full card payment. An intent is linked to an order only
// when the invoice's paid payments are exactly one payment intent for the whole amount paid, in the invoice's and the order's currency, and no other
// order holds that intent. Any other shape is handled as m1/v1 cfed625c handled it: the order is made with no intent, and the refund route refuses it.
// The event fails for Stripe's retry only when an order would be made or updated and the payments list could not be read or was empty.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { orders, providerEvents, sellingPlans, subscriptionBillingAttempts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world } from "./test-support.ts";
import type { World } from "./test-support.ts";

describe("subscription invoices that are not one full card payment", () => {
  let w: World;
  let restoreLog: () => void;
  let plan: string;
  /** The checkout of the contract every renewal below is for (subscription sub_test_1). */
  let renewalCheckout: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subshapes");
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [row] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    plan = `gid://shopify/SellingPlan/${row.legacyId}`;
    renewalCheckout = (await subscribe("renewals@example.com", "sub_test_1", "in_renewals_first")).checkout.id;
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  /** A paid subscription checkout of one B on the weekly plan, shipped: 900 + 500 = 1400 CAD. Its contract is `subscription`. */
  async function subscribe(email: string, subscription: string, invoice: string) {
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan }], email));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email, subscription, invoice }))).status, 200);
    return started;
  }
  const post = (event: ReturnType<typeof stripeEvent>) => deliver(w.app, w.shop.orgId, event);
  const orderOf = async (invoice: string) => w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, invoice)));
  const renewal = (id: string, o: { paid?: number; intent?: string | null; reason?: "subscription_cycle" | "subscription_update" } = {}) =>
    stripeEvent("invoice.paid", invoiceObject(w, renewalCheckout, { id, total: 900, paid: o.paid, intent: o.intent ?? null, reason: o.reason }));
  /** The admin refund route refuses the order before anything reaches Stripe, as it refuses an order with no Stripe payment. */
  async function refundRefused(order: { id: string; number: number }) {
    const calls = w.stripe.refundCalls.length;
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.id}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ reason: "walk", amountMinor: 100 }),
    });
    assert.equal(res.status, 409, await res.clone().text());
    assert.match(await res.text(), /has no Stripe payment to refund/);
    assert.equal(w.stripe.refundCalls.length, calls, "nothing was sent to Stripe");
  }

  test("a renewal paid 250 + 650 by two intents links neither: its order has no intent and cannot be refunded", async () => {
    w.stripe.invoicePayment("in_split", { payment: { type: "payment_intent", payment_intent: "pi_split_a" }, amount: 250 });
    w.stripe.invoicePayment("in_split", { payment: { type: "payment_intent", payment_intent: "pi_split_b" }, amount: 650 });
    assert.equal((await post(renewal("in_split"))).status, 200);
    const [order] = await orderOf("in_split");
    assert.deepEqual([order.stripePaymentIntentId, order.stripeChargeId, order.capturedMinor], [null, null, 900n]);
    await refundRefused(order);
  });

  test("a first invoice of 1400 whose card paid 900 (the rest from credit) links no intent: the refund cannot reach the card for 1400", async () => {
    const started = await subscribe("credit@example.com", "sub_credit", "in_credit");
    w.stripe.invoicePayment("in_credit", { payment: { type: "payment_intent", payment_intent: "pi_credit_card" }, amount: 900 });
    const first = invoiceObject(w, started.checkout.id, { id: "in_credit", reason: "subscription_create", total: 1400, intent: null, subscription: "sub_credit" });
    assert.equal((await post(stripeEvent("invoice.paid", first))).status, 200);
    const [order] = await orderOf("in_credit");
    assert.deepEqual([order.stripePaymentIntentId, order.stripeChargeId], [null, null]);
    await refundRefused(order);
  });

  test("one intent that paid two renewals is linked to the first order only; the second is made, with no intent", async () => {
    w.stripe.paidInvoice("in_shared_a", "pi_shared", 900, "ch_shared");
    w.stripe.paidInvoice("in_shared_b", "pi_shared", 900, "ch_shared");
    assert.equal((await post(renewal("in_shared_a"))).status, 200);
    assert.equal((await post(renewal("in_shared_b"))).status, 200);
    assert.deepEqual((await orderOf("in_shared_a")).map((o) => [o.stripePaymentIntentId, o.stripeChargeId]), [["pi_shared", "ch_shared"]]);
    const [second] = await orderOf("in_shared_b");
    assert.deepEqual([second.stripePaymentIntentId, second.stripeChargeId, second.capturedMinor], [null, null, 900n]);
  });

  test("a CAD order whose first invoice and payment are in USD links no intent", async () => {
    const started = await subscribe("fx@example.com", "sub_fx", "in_fx");
    w.stripe.invoicePayment("in_fx", { payment: { type: "payment_intent", payment_intent: "pi_fx" }, amount: 1400, currency: "usd" });
    const first = invoiceObject(w, started.checkout.id, { id: "in_fx", reason: "subscription_create", total: 1400, intent: null, currency: "usd", subscription: "sub_fx" });
    assert.equal((await post(stripeEvent("invoice.paid", first))).status, 200);
    const [order] = await orderOf("in_fx");
    assert.deepEqual([order.currency, order.stripePaymentIntentId], ["CAD", null]);
    await refundRefused(order);
  });

  test("a renewal paid only by a payment record makes its order with no intent, and does not fail", async () => {
    w.stripe.invoicePayment("in_record", { payment: { type: "payment_record", payment_record: "pr_test_1" }, amount: 900 });
    const event = renewal("in_record");
    assert.equal((await post(event)).status, 200);
    const [order] = await orderOf("in_record");
    assert.deepEqual([order.stripePaymentIntentId, order.capturedMinor], [null, 900n]);
    const [stored] = await w.t.db.select().from(providerEvents).where(eq(providerEvents.eventId, event.id));
    assert.deepEqual([!!stored.processedAt, stored.lastError], [true, null]);
  });

  test("a paid subscription_update makes no order and never enters the retry queue, whether its payments are a record or cannot be read", async () => {
    w.stripe.invoicePayment("in_update", { payment: { type: "payment_record", payment_record: "pr_test_2" }, amount: 900 });
    assert.equal((await post(renewal("in_update", { reason: "subscription_update" }))).status, 200);
    w.stripe.failInvoicePayments = true;
    try {
      assert.equal((await post(renewal("in_update_down", { reason: "subscription_update" }))).status, 200);
    } finally {
      w.stripe.failInvoicePayments = false;
    }
    assert.deepEqual([...await orderOf("in_update"), ...await orderOf("in_update_down")], []);
    const attempts = await w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.orgId, w.shop.orgId));
    assert.deepEqual(attempts.filter((a) => a.stripeInvoiceId === "in_update" || a.stripeInvoiceId === "in_update_down"), []);
  });

  test("a negative amount paid makes no list call, as on m1/v1", async () => {
    const calls = w.stripe.invoicePaymentCalls.length;
    const res = await post(renewal("in_negative", { paid: -1 }));
    assert.equal(w.stripe.invoicePaymentCalls.length, calls);
    // m1/v1 answers 500 here too: a negative sale breaks the payment transaction check.
    assert.equal(res.status, 500);
    assert.deepEqual(await orderOf("in_negative"), []);
  });

  test("a new event for a settled invoice whose order has its intent answers 200 during a list outage, with no list call", async () => {
    w.stripe.paidInvoice("in_settled", "pi_settled", 900, "ch_settled");
    assert.equal((await post(renewal("in_settled"))).status, 200);
    const calls = w.stripe.invoicePaymentCalls.length;
    w.stripe.failInvoicePayments = true;
    try {
      assert.equal((await post(renewal("in_settled"))).status, 200);
    } finally {
      w.stripe.failInvoicePayments = false;
    }
    assert.equal(w.stripe.invoicePaymentCalls.length, calls);
    assert.deepEqual((await orderOf("in_settled")).map((o) => [o.stripePaymentIntentId, o.stripeChargeId]), [["pi_settled", "ch_settled"]]);
  });

  test("one full card payment in the order's currency is still linked, with its charge", async () => {
    w.stripe.paidInvoice("in_card", "pi_card", 900, "ch_card");
    assert.equal((await post(renewal("in_card"))).status, 200);
    assert.deepEqual((await orderOf("in_card")).map((o) => [o.stripePaymentIntentId, o.stripeChargeId]), [["pi_card", "ch_card"]]);
  });
});
