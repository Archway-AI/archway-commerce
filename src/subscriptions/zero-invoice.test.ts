// An invoice.paid that took no money (a trial's first invoice, a 100 percent coupon) names no payment intent and has nothing to fetch one for: it
// must not call GET /v1/invoice_payments and must not fail, and it is handled as m1/v1 cfed625c handled it. The fail-closed throw of F3 is only for
// an invoice that took money.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { stripeEvent } from "../checkout/test-support.ts";
import { orders, providerEvents, sellingPlans, subscriptionBillingAttempts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world } from "./test-support.ts";
import type { World } from "./test-support.ts";

describe("an invoice.paid that took no money", () => {
  let w: World;
  let restoreLog: () => void;
  let checkoutId: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subzero", { flatShippingMinor: 0n });
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }]));
    checkoutId = started.checkout.id;
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started))).status, 200);
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  const post = (event: ReturnType<typeof stripeEvent>) => deliver(w.app, w.shop.orgId, event);
  const orderOf = async (invoice: string) => w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeInvoiceId, invoice)));
  const attemptsOf = async (invoice: string) => (await w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.stripeInvoiceId, invoice)))
    .map((a) => [a.status, a.amountMinor]);
  const processed = async (eventId: string) => (await w.t.db.select().from(providerEvents).where(eq(providerEvents.eventId, eventId)))[0];

  test("a trial's first invoice (0 paid, no payment intent) is recorded on the checkout's order, with no list call and no failure", async () => {
    const event = stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id: "in_test_1", reason: "subscription_create", total: 0, intent: null }));
    assert.equal((await post(event)).status, 200);
    assert.deepEqual(w.stripe.invoicePaymentCalls, []);
    const row = await processed(event.id);
    assert.deepEqual([!!row.processedAt, row.lastError], [true, null]);
    const [order] = await orderOf("in_test_1");
    assert.deepEqual([order.stripePaymentIntentId, order.financialStatus], [null, "paid"]);
    assert.deepEqual(await attemptsOf("in_test_1"), [["success", 0n]]);
  });

  test("a renewal under a 100 percent coupon (0 paid, no payment intent) is an order held for a person, with no list call and no failure", async () => {
    const event = stripeEvent("invoice.paid", invoiceObject(w, checkoutId, { id: "in_zero_cycle", total: 0, intent: null }));
    assert.equal((await post(event)).status, 200);
    assert.deepEqual(w.stripe.invoicePaymentCalls, []);
    const row = await processed(event.id);
    assert.deepEqual([!!row.processedAt, row.lastError], [true, null]);
    const [order] = await orderOf("in_zero_cycle");
    assert.deepEqual([order.stripePaymentIntentId, order.totalMinor, order.capturedMinor, order.stripeAmountTotalMinor], [null, 900n, 0n, 0n]);
    assert.equal(order.holdReason, "Stripe invoiced 0 but the subscription's lines come to 900 (minor units)");
    assert.deepEqual(await attemptsOf("in_zero_cycle"), [["success", 0n]]);
  });
});
