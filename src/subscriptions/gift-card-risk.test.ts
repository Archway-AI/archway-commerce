// A subscription checkout that also buys a gift card product. The paid session issues the card. The first invoice's charge carries no shop
// metadata: when it arrives before invoice.paid links its payment intent to the order, it is stored as not ours and Stripe does not send it
// again, so invoice.paid recovers Stripe's risk answer, whatever the shop's auto-fulfilment, when the order bought a gift card. Every order of
// the three events, with the shop fulfilling by hand or by itself: a normal payment ends with exactly one working card; a high-risk one ends
// held, with no card that pays and no code on the thank-you page; redelivering every event changes nothing.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { STRIPE_CREATED, stripeEvent } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { redactCustomer } from "../customer/privacy.ts";
import { giftCards, orderGiftCards, orders, products, providerEvents, sellingPlans, variants } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionSessionEvent, world } from "./test-support.ts";
import type { World } from "./test-support.ts";

type Step = "session" | "charge" | "invoice";
const ORDERS: Step[][] = [
  ["charge", "session", "invoice"], ["charge", "invoice", "session"], ["session", "charge", "invoice"],
  ["session", "invoice", "charge"], ["invoice", "charge", "session"], ["invoice", "session", "charge"],
];

/** The first invoice's `charge.succeeded`: no shop metadata, as Stripe sends a subscription's charge. */
const chargeObject = (paymentIntent: string, amount: number, risky: boolean) => ({
  id: `ch_${paymentIntent}`, object: "charge", status: "succeeded", livemode: false, paid: true, amount, amount_refunded: 0, currency: "cad",
  payment_intent: paymentIntent, created: STRIPE_CREATED, metadata: {},
  outcome: risky ? { risk_level: "highest", risk_score: 99, type: "authorized" } : { risk_level: "normal", risk_score: 10, type: "authorized" },
  payment_method_details: { card: { checks: risky ? { cvc_check: "fail", address_postal_code_check: "fail", address_line1_check: "fail" } : { cvc_check: "pass", address_postal_code_check: "pass", address_line1_check: "pass" }, fingerprint: `fp_${paymentIntent}`, country: "CA" } },
  billing_details: { address: { country: "CA" } },
});

let n = 0;
for (const autoFulfill of ["NONE", "ALL"] as const) {
  for (const risky of [false, true]) {
    for (const steps of ORDERS) {
      describe(`a subscription with a gift card, auto-fulfil ${autoFulfill}, ${risky ? "high-risk" : "normal"} charge, ${steps.join(" then ")}`, () => {
        let w: World;
        let restoreLog: () => void;
        before(async () => {
          restoreLog = setLogSink(() => {});
          w = await world(`subgiftrisk${++n}`);
          assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
          const productId = randomUUIDv7();
          await w.t.db.insert(products).values({ orgId: w.shop.orgId, id: productId, legacyId: 930n, handle: "gift-card", title: "Gift card", isGiftCard: true });
          await w.t.db.insert(variants).values({ orgId: w.shop.orgId, id: randomUUIDv7(), legacyId: 931n, productId, title: "$25", position: 1, priceMinor: 2500n, currency: "CAD", inventoryTracked: false, requiresShipping: false });
          if (autoFulfill === "ALL") assert.equal((await w.admin("/checkout-settings", { autoFulfill: "ALL" }, "PATCH")).status, 200);
        });
        after(async () => { restoreLog(); await w.t.drop(); });

        test(risky ? "the order is held with no card that pays, and the thank-you page shows no code" : "the order has exactly one working card, and the thank-you page shows it", async () => {
          const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
          const started = await startCheckout(w, await planCart(w.shop, [
            { variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` },
            { variant: { gid: "gid://shopify/ProductVariant/931" }, quantity: 1 },
          ]));
          const total = Number(started.checkout.totalMinor);
          const pi = `pi_subgiftrisk_${n}`;
          // The invoice is paid by this charge: Stripe lists it from then on.
          w.stripe.listedCharges.push(chargeObject(pi, total, risky));
          const events: Record<Step, ReturnType<typeof stripeEvent>> = {
            session: subscriptionSessionEvent(w, started),
            charge: stripeEvent("charge.succeeded", chargeObject(pi, total, risky)),
            invoice: stripeEvent("invoice.paid", invoiceObject(w, started.checkout.id, { id: "in_test_1", reason: "subscription_create", total, intent: pi })),
          };
          for (const step of steps) await deliver(w.app, w.shop.orgId, events[step]);
          // Stripe redelivers what failed; what succeeded comes back as a duplicate.
          for (const step of steps) assert.equal((await deliver(w.app, w.shop.orgId, events[step])).status, 200, `${step} redelivered`);

          const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
          assert.equal(order.financialStatus, "paid");
          assert.equal(order.stripePaymentIntentId, pi);
          const cards = await w.t.db.select({ code: orderGiftCards.code, status: giftCards.status }).from(orderGiftCards)
            .innerJoin(giftCards, and(eq(giftCards.orgId, orderGiftCards.orgId), eq(giftCards.id, orderGiftCards.giftCardId)))
            .where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, order.id)));
          const thanks = await (await w.app.request(`/orders/thanks?session_id=${encodeURIComponent(started.sessionId)}`)).text();
          if (risky) {
            assert.match(order.holdReason ?? "", /Order risk is high/);
            assert.ok(cards.length <= 1, "never a second card");
            assert.deepEqual(cards.filter((c) => c.status === "active"), [], "no card that pays");
            assert.doesNotMatch(thanks, /Gift cards you bought/);
          } else {
            assert.equal(order.holdReason, null);
            assert.equal(cards.length, 1, "a paid gift card line owes exactly one card");
            assert.equal(cards[0].status, "active");
            assert.match(thanks, new RegExp(cards[0].code));
          }
        });
      });
    }
  }
}

// With the shop fulfilling by hand, invoice.paid fetches the first invoice's charge from Stripe to recover its risk answer, and
// stores it as a synthetic event. That copy keeps only what risk and the order lookups read: never the buyer's name, email, phone or street, nor
// the card's fingerprint or last four. So a recovery after the buyer was erased brings none of it back, and the assessment is the same as before.
describe("a subscription's recovered charge keeps no personal or card data, erased buyer or not", () => {
  let w: World;
  let restoreLog: () => void;
  before(() => { restoreLog = setLogSink(() => {}); });
  after(() => restoreLog());

  const PERSONAL = ["Review Sample", "sub-privacy@example.com", "+15550123", "Review Street", "fp_review_privacy", "4242"];
  /** The charge Stripe holds, with everything a real one carries about the buyer and the card. */
  const personalCharge = (paymentIntent: string, amount: number) => {
    const base = chargeObject(paymentIntent, amount, true);
    return {
      ...base, receipt_email: "sub-privacy@example.com",
      payment_method_details: { type: "card", card: { ...base.payment_method_details.card, fingerprint: "fp_review_privacy", last4: "4242", brand: "visa", exp_month: 4, exp_year: 2031 } },
      billing_details: { name: "Review Sample", email: "sub-privacy@example.com", phone: "+15550123", address: { country: "CA", line1: "Review Street", city: "Toronto", postal_code: "M5V 1A1" } },
    };
  };
  const recovered = async (chargeId: string) => (await w.t.db.select({ payload: providerEvents.payload }).from(providerEvents)
    .where(and(eq(providerEvents.orgId, w.shop.orgId), eq(providerEvents.eventId, `archway_risk:${chargeId}`))))[0]?.payload;
  const run = async (tag: string, erase: boolean) => {
    w = await world(`subgiftprivacy${tag}`);
    try { await runIn(tag, erase); } finally { await w.t.drop(); }
  };
  const runIn = async (tag: string, erase: boolean) => {
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const productId = randomUUIDv7();
    await w.t.db.insert(products).values({ orgId: w.shop.orgId, id: productId, legacyId: 930n, handle: "gift-card", title: "Gift card", isGiftCard: true });
    await w.t.db.insert(variants).values({ orgId: w.shop.orgId, id: randomUUIDv7(), legacyId: 931n, productId, title: "$25", position: 1, priceMinor: 2500n, currency: "CAD", inventoryTracked: false, requiresShipping: false });
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [
      { variant: w.shop.B, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` },
      { variant: { gid: "gid://shopify/ProductVariant/931" }, quantity: 1 },
    ]));
    const total = Number(started.checkout.totalMinor);
    const pi = `pi_subgiftprivacy_${tag}`;
    const charge = personalCharge(pi, total);
    w.stripe.listedCharges.push(charge);
    // The charge first: no order has its payment intent yet, so it is stored as not ours, and only the invoice's recovery assesses it.
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("charge.succeeded", charge))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started))).status, 200);
    const [placed] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.stripeCheckoutSessionId, started.sessionId)));
    const eraseBuyer = () => withTx(w.t.db, (tx) => redactCustomer(tx, w.shop.orgId, placed.customerId!, { by: "test", reason: null }, true, new Date()));
    if (erase) await eraseBuyer();
    const invoice = stripeEvent("invoice.paid", invoiceObject(w, started.checkout.id, { id: "in_test_1", reason: "subscription_create", total, intent: pi }));
    assert.deepEqual((await Promise.all([1, 2].map(async () => (await deliver(w.app, w.shop.orgId, invoice)).status))), [200, 200]);

    const body = await recovered(charge.id);
    assert.ok(body, "the invoice recovered the charge");
    const text = JSON.stringify(body);
    for (const value of PERSONAL) assert.ok(!text.includes(value), `the recovered charge keeps no ${value}: ${text}`);
    const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, placed.id)));
    assert.match(order.holdReason ?? "", /Order risk is high/, "the risk answer still holds the order");
    assert.match(order.holdReason ?? "", /security code \(CVC\) did not match/, "the card checks still count");
    assert.match(order.holdReason ?? "", /billing postal code did not match/);
    const cards = await w.t.db.select({ status: giftCards.status }).from(orderGiftCards)
      .innerJoin(giftCards, and(eq(giftCards.orgId, orderGiftCards.orgId), eq(giftCards.id, orderGiftCards.giftCardId)))
      .where(and(eq(orderGiftCards.orgId, w.shop.orgId), eq(orderGiftCards.orderId, order.id)));
    assert.deepEqual(cards.filter((c) => c.status === "active"), [], "no card that pays");
    if (erase) {
      await eraseBuyer();
      const again = JSON.stringify(await recovered(charge.id));
      for (const value of PERSONAL) assert.ok(!again.includes(value), `a repeat erasure leaves it clean: ${again}`);
    }
  };

  test("erased before the invoice: the recovery stores none of the buyer's or card's details, and the order is still held", () => run("erased", true));
  test("not erased: the recovery stores the same minimal charge, and the risk answer is the same", () => run("kept", false));
});
