// A subscription from cart to renewal: a Stripe subscription session from a cart with a selling plan, the contract and the first order from its
// events, one order for each paid invoice (however many times Stripe says so), failed payments, the contract following the subscription, and what
// the customer does to it through the Customer Account API (governed). Events go through the real webhook route, signed as Stripe signs them.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { levelOf, setTestOnHand, stripeEvent } from "../checkout/test-support.ts";
import {
  checkouts, customers, govRequests, orderLines, orders, outbox, paymentTransactions, providerEvents, sellingPlans, subscriptionBillingAttempts, subscriptionContracts, variants,
} from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { RENEWAL_TAX_UNMATCHED } from "../orders/line-tax-review.ts";
import { randomUUIDv7 } from "node:crypto";
import { withTx } from "../db/client.ts";
import { codeHash, issueGiftCard, normalizeCode } from "../giftcards/store.ts";
import { query } from "../customer/test-support.ts";
import { GROUP_BODY, IDS, NEXT_PERIOD_END, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionObject, subscriptionSessionEvent, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";
import type { StripePort } from "../checkout/stripe.ts";

/** What Stripe charges for a session's lines and shipping option (the first, which Stripe's page selects), before discounts. */
const sessionTotal = (p: Parameters<StripePort["createSession"]>[0]) =>
  (p.line_items ?? []).reduce((sum, i) => sum + i.price_data!.unit_amount! * i.quantity!, 0) + (p.shipping_options?.[0]?.shipping_rate_data?.fixed_amount?.amount ?? 0);

describe("a subscription, from cart to renewal", () => {
  let w: World;
  let restoreLog: () => void;
  let started: Awaited<ReturnType<typeof startCheckout>>;
  let weekly: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subs");
    const made = await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id));
    assert.equal(made.status, 201);
    const [row] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${row.legacyId}`;
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  const contract = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const ordersOf = () => w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(asc(orders.number));
  const topics = async () => (await w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId))).map((r) => r.topic);
  const attempts = () => w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.orgId, w.shop.orgId)).orderBy(asc(subscriptionBillingAttempts.createdAt));
  const post = (event: ReturnType<typeof stripeEvent>) => deliver(w.app, w.shop.orgId, event);
  const invariantsHold = async () => {
    const found = await checkInvariants(w.t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  };

  describe("checkout", () => {
    test("a cart with a plan line makes a Stripe session in subscription mode: the plan's price recurs, other lines are charged once", async () => {
      const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: weekly }, { variant: w.shop.A, quantity: 1 }]);
      started = await startCheckout(w, cart);
      const p = started.session.params;
      assert.ok(p.line_items);
      assert.equal(p.mode, "subscription");
      assert.equal(p.payment_intent_data, undefined, "Stripe takes no payment_intent_data in subscription mode");
      assert.deepEqual(p.subscription_data?.metadata, { org_id: w.shop.orgId, checkout_id: started.checkout.id, archway_env: "test", archway_host: "archway.test" });
      const items = p.line_items;
      const plan = items.find((i) => i.price_data?.product_data?.metadata?.variant_id === w.shop.B.id)!;
      const once = items.find((i) => i.price_data?.product_data?.metadata?.variant_id === w.shop.A.id)!;
      assert.deepEqual([plan.quantity, plan.price_data!.unit_amount, plan.price_data!.recurring], [2, 900, { interval: "week", interval_count: 1 }]);
      assert.deepEqual([once.quantity, once.price_data!.unit_amount, once.price_data!.recurring], [1, 2000, undefined]);
      assert.equal(started.checkout.mode, "subscription");
      const snapshot = started.checkout.lines as Json[];
      assert.equal(snapshot.filter((l) => l.sellingPlan).length, 1);
      assert.equal(snapshot.find((l) => l.sellingPlan)!.sellingPlan.name, "Every week");
      // 2 x 9.00 + 20.00 + the shop's flat 5.00 shipping.
      assert.equal(started.checkout.totalMinor, 4300n);
      // F1: Stripe takes shipping_options in payment mode only. The quoted shipping is a line of its own, and it recurs with the plan: each renewal ships.
      assert.equal(p.shipping_options, undefined);
      assert.deepEqual(p.shipping_address_collection, { allowed_countries: ["CA"] });
      const shipping = items.filter((i) => !i.price_data?.product_data?.metadata);
      assert.deepEqual(shipping.map((i) => [i.quantity, i.price_data!.unit_amount, i.price_data!.recurring, i.price_data!.product_data!.name]), [[1, 500, { interval: "week", interval_count: 1 }, "Standard shipping"]]);
      assert.equal(sessionTotal(p), 4300);
    });

    test("a plan line that is not shipped beside a one-time line that is: the shipping is charged once, on the first invoice", async () => {
      await w.t.db.update(variants).set({ requiresShipping: false }).where(eq(variants.id, w.shop.B.id));
      try {
        const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: weekly }, { variant: w.shop.A, quantity: 1 }], "mixed-ship@example.com");
        const p = (await startCheckout(w, cart)).session.params;
        const shipping = p.line_items!.filter((i) => !i.price_data?.product_data?.metadata);
        assert.deepEqual(shipping.map((i) => [i.price_data!.unit_amount, i.price_data!.recurring]), [[500, undefined]]);
      } finally {
        await w.t.db.update(variants).set({ requiresShipping: true }).where(eq(variants.id, w.shop.B.id));
      }
    });

    test("a subscription of a variant that is not shipped has no shipping line, no address and no shipping options", async () => {
      await w.t.db.update(variants).set({ requiresShipping: false }).where(eq(variants.id, w.shop.B.id));
      try {
        const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: weekly }], "digital@example.com");
        const digital = await startCheckout(w, cart);
        const p = digital.session.params;
        assert.equal(p.mode, "subscription");
        assert.deepEqual([p.shipping_options, p.shipping_address_collection], [undefined, undefined]);
        assert.deepEqual(p.line_items!.map((i) => [i.quantity, i.price_data!.unit_amount, i.price_data!.recurring]), [[1, 900, { interval: "week", interval_count: 1 }]]);
        assert.deepEqual([digital.checkout.shippingMinor, digital.checkout.totalMinor], [0n, 900n]);
        assert.equal(sessionTotal(p), 900);
      } finally {
        await w.t.db.update(variants).set({ requiresShipping: true }).where(eq(variants.id, w.shop.B.id));
      }
    });

    test("a cart with no plan is the one-time checkout it always was", async () => {
      const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1 }], "once@example.com");
      const one = await startCheckout(w, cart);
      assert.equal(one.session.params.mode, "payment");
      assert.ok(one.session.params.payment_intent_data);
      assert.equal(one.session.params.subscription_data, undefined);
      assert.equal(one.checkout.mode, "payment");
      // Shipping stays a Stripe shipping option the shopper can change on Stripe's page, not a line.
      assert.deepEqual(one.session.params.shipping_options?.map((o) => o.shipping_rate_data?.fixed_amount?.amount), [500]);
      assert.deepEqual(one.session.params.line_items?.map((i) => i.price_data?.unit_amount), [1000]);
    });

    test("plans on different billing schedules cannot share one subscription", async () => {
      const [monthly] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every month"));
      const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: weekly }, { variant: w.shop.A, quantity: 1, plan: `gid://shopify/SellingPlan/${monthly.legacyId}` }], "mixed@example.com");
      const res = await w.app.request(`/checkout/${cart.token}?key=${cart.key}`);
      assert.notEqual(res.status, 200);
      assert.match(await res.text(), /different schedules/);
      assert.deepEqual(await w.t.db.select().from(checkouts).where(and(eq(checkouts.cartId, cart.id))), [], "nothing was held or stored");
    });
    test("a gift card cannot pay for a subscription: the checkout is refused before anything is held", async () => {
      const code = "SUBSCRIPTION-CARD-01";
      await withTx(w.t.db, (tx) => issueGiftCard(tx, w.shop.orgId, { initialMinor: 1000, currency: "CAD", codeSha256: codeHash(normalizeCode(code)), lastCharacters: code.slice(-4),
        expiresAt: null, note: null }, "test", randomUUIDv7()));
      const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: weekly }], "gift@example.com");
      const applied = await w.storefront(`mutation($cartId: ID!, $codes: [String!]!) { cartGiftCardCodesUpdate(cartId: $cartId, giftCardCodes: $codes) { userErrors { code } } }`,
        { cartId: `gid://shopify/Cart/${cart.token}?key=${cart.key}`, codes: [code] });
      assert.deepEqual(applied.json.data.cartGiftCardCodesUpdate.userErrors, []);
      const res = await w.app.request(`/checkout/${cart.token}?key=${cart.key}`);
      assert.notEqual(res.status, 200);
      assert.match(await res.text(), /Gift cards cannot pay for a subscription/);
      assert.deepEqual(await w.t.db.select().from(checkouts).where(and(eq(checkouts.cartId, cart.id))), [], "nothing was held or stored");
    });
  });

  describe("the first payment", () => {
    test("checkout.session.completed makes the order and the contract together, once", async () => {
      const event = subscriptionSessionEvent(w, started);
      assert.equal((await post(event)).status, 200);
      const [order] = await ordersOf();
      assert.equal(order.financialStatus, "paid");
      assert.equal(order.totalMinor, 4300n);
      assert.deepEqual([order.subtotalMinor, order.discountMinor, order.shippingMinor, order.taxMinor], [3800n, 0n, 500n, 0n]);
      const c = await contract();
      assert.ok(order.providerAccountId && order.merchantAccountId);
      assert.deepEqual([c.paymentProvider, c.providerAccountId, c.merchantAccountId, c.providerSubscriptionId, c.providerCustomerId],
        ["stripe", order.providerAccountId, order.merchantAccountId, IDS.subscription, IDS.customer]);
      assert.deepEqual([c.status, c.customerId, c.originOrderId, c.stripeSubscriptionId, c.stripeCustomerId, c.currency], ["active", order.customerId, order.id, IDS.subscription, IDS.customer, "CAD"]);
      assert.deepEqual([c.billingInterval, c.billingIntervalCount], ["WEEK", 1]);
      assert.equal(c.lines.length, 1, "the contract keeps the recurring line only");
      assert.deepEqual([c.lines[0].variantId, c.lines[0].quantity, c.lines[0].unitMinor, c.lines[0].sellingPlanName], [w.shop.B.id, 2, "900", "Every week"]);
      assert.deepEqual([order.subscriptionContractId, order.stripeInvoiceId], [c.id, IDS.firstInvoice]);
      assert.deepEqual((await topics()).filter((t) => t.startsWith("subscription_contracts/")), ["subscription_contracts/create"]);
      // The same event again, and the same session under another event id, change nothing.
      assert.equal(await (await post(event)).json().then((j: Json) => j.receipt), "duplicate");
      assert.equal((await post(subscriptionSessionEvent(w, started))).status, 200);
      assert.equal((await ordersOf()).length, 1);
      assert.equal((await w.t.db.select().from(subscriptionContracts)).length, 1);
    });

    test("customer.subscription.created says when the next invoice is due", async () => {
      assert.equal((await post(subscriptionEvent(w, "created", started.checkout.id))).status, 200);
      assert.equal((await contract()).nextBillingAt?.getTime(), NEXT_PERIOD_END * 1000);
      assert.ok((await topics()).includes("subscription_contracts/update"));
    });

    test("the first invoice is the checkout's own order: it is recorded on it, and no second order is made", async () => {
      const first = invoiceObject(w, started.checkout.id, { id: IDS.firstInvoice, reason: "subscription_create", total: 4300, intent: "pi_first" });
      assert.equal((await post(stripeEvent("invoice.paid", first))).status, 200);
      assert.equal((await post(stripeEvent("invoice.paid", first))).status, 200);
      const all = await ordersOf();
      assert.equal(all.length, 1);
      assert.equal(all[0].stripePaymentIntentId, "pi_first");
      const sales = await w.t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orderId, all[0].id), eq(paymentTransactions.kind, "sale")));
      assert.deepEqual(sales.map(s => [s.stripeObjectId, s.providerPaymentId]), [[started.sessionId, "pi_first"]]);
      assert.deepEqual((await attempts()).map((a) => [a.status, a.stripeInvoiceId, a.orderId]), [["success", IDS.firstInvoice, all[0].id]]);
    });
  });

  describe("renewals: one order for each paid invoice", () => {
    const RENEWAL_END = NEXT_PERIOD_END + 7 * 86400;
    // Each cycle's invoice bills the contract's lines (2 x 9.00) and the shipping the checkout charged (5.00), which recurs with them.
    test("invoice.paid for a renewal makes an order at the contract's price, takes its stock, and records the billing attempt", async () => {
      const before = await levelOf(w.t.db, w.shop.orgId, w.shop.B.id);
      const renewal = invoiceObject(w, started.checkout.id, { id: "in_renewal_1", total: 2300, periodEnd: RENEWAL_END, intent: "pi_renewal_1" });
      assert.equal((await post(stripeEvent("invoice.paid", renewal))).status, 200);
      const [, order] = await ordersOf();
      const c = await contract();
      assert.deepEqual([order.subscriptionContractId, order.stripeInvoiceId, order.customerId], [c.id, "in_renewal_1", c.customerId]);
      assert.deepEqual([order.subtotalMinor, order.shippingMinor, order.totalMinor, order.capturedMinor, order.financialStatus, order.attentionReason, order.holdReason], [1800n, 500n, 2300n, 2300n, "paid", null, null]);
      assert.equal(order.stripePaymentIntentId, "pi_renewal_1");
      const lines = await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
      assert.deepEqual(lines.map((l) => [l.variantId, l.quantity, l.unitPriceMinor, l.productTitle]), [[w.shop.B.id, 2, 900n, "Tee"]]);
      const after = await levelOf(w.t.db, w.shop.orgId, w.shop.B.id);
      assert.equal(after.committed - before.committed, 2, "the renewal's stock is committed");
      assert.deepEqual([c.cyclesBilled, c.lastPaymentStatus, c.nextBillingAt?.getTime()], [2, "succeeded", RENEWAL_END * 1000]);
      assert.ok(order.checkoutId, "a renewal order has a bookkeeping checkout");
      const [bookkeeping] = await w.t.db.select().from(checkouts).where(eq(checkouts.id, order.checkoutId));
      assert.deepEqual([bookkeeping.mode, bookkeeping.status], ["recurring", "completed"]);
      const t = await topics();
      assert.equal(t.filter((x) => x === "orders/create").length, 2);
      assert.ok(t.includes("subscription_billing_attempts/success"));
      const [, attempt] = await attempts();
      assert.deepEqual([attempt.status, attempt.orderId, attempt.amountMinor], ["success", order.id, 2300n]);
    });

    test("the same invoice again, under the same event id or another, is not another order", async () => {
      const renewal = invoiceObject(w, started.checkout.id, { id: "in_renewal_1", total: 2300, periodEnd: RENEWAL_END, intent: "pi_renewal_1" });
      const event = stripeEvent("invoice.paid", renewal);
      assert.equal((await post(event)).status, 200);
      assert.equal((await post(event)).status, 200);
      assert.equal((await post(stripeEvent("invoice.paid", renewal))).status, 200);
      assert.equal((await ordersOf()).length, 2);
      assert.equal((await attempts()).filter((a) => a.status === "success").length, 2, "one success for the first invoice, one for the renewal");
      assert.equal((await contract()).cyclesBilled, 2);
      const rows = await w.t.db.select().from(orders).where(eq(orders.stripeInvoiceId, "in_renewal_1"));
      assert.equal(rows.length, 1);
    });

    test("a payment that fails is a billing attempt that failed; the invoice paid later is the renewal's order", async () => {
      const invoice = invoiceObject(w, started.checkout.id, { id: "in_renewal_2", total: 2300, periodEnd: RENEWAL_END + 7 * 86400 });
      const failed = stripeEvent("invoice.payment_failed", { ...invoice, last_finalization_error: { code: "card_declined", message: "Your card was declined." } });
      assert.equal((await post(failed)).status, 200);
      let c = await contract();
      assert.deepEqual([c.lastPaymentStatus, c.lastBillingError, c.status, c.cyclesBilled], ["failed", "card_declined", "active", 2]);
      assert.equal((await ordersOf()).length, 2, "a failed payment makes no order");
      const failure = (await attempts()).find((a) => a.status === "failure")!;
      assert.deepEqual([failure.stripeInvoiceId, failure.errorCode, failure.orderId], ["in_renewal_2", "card_declined", null]);
      assert.ok((await topics()).includes("subscription_billing_attempts/failure"));

      assert.equal((await post(stripeEvent("invoice.paid", invoice))).status, 200);
      c = await contract();
      assert.deepEqual([c.lastPaymentStatus, c.lastBillingError, c.cyclesBilled], ["succeeded", null, 3]);
      assert.equal((await ordersOf()).length, 3);
    });

    test("an invoice that is not the contract's lines at their price is an order that needs a person", async () => {
      const odd = invoiceObject(w, started.checkout.id, { id: "in_renewal_odd", total: 1500, periodEnd: RENEWAL_END + 14 * 86400 });
      assert.equal((await post(stripeEvent("invoice.paid", odd))).status, 200);
      const order = (await ordersOf()).at(-1)!;
      assert.equal(order.stripeAmountTotalMinor, 1500n);
      assert.equal(order.totalMinor, 2300n);
      assert.match(order.attentionReason ?? "", /invoiced 1500/);
      assert.match(order.holdReason ?? "", /invoiced 1500/);
      assert.equal(order.capturedMinor, 1500n, "what Stripe took is what was captured");
    });

    test("tax Stripe added to the invoice is the order's tax", async () => {
      const taxed = invoiceObject(w, started.checkout.id, { id: "in_renewal_tax", total: 2534, tax: 234, periodEnd: RENEWAL_END + 21 * 86400 });
      assert.equal((await post(stripeEvent("invoice.paid", taxed))).status, 200);
      const order = (await ordersOf()).at(-1)!;
      assert.deepEqual([order.subtotalMinor, order.shippingMinor, order.taxMinor, order.totalMinor, order.holdReason], [1800n, 500n, 234n, 2534n, null]);
      // The invoice gives the tax as a total only: how much of it is the shipping's cannot be told, so the lines' tax waits for a person.
      assert.equal(order.attentionReason, RENEWAL_TAX_UNMATCHED);
    });

    test("a renewal whose stock has run out is still an order (Stripe has the money), with a note for a person and no hold", async () => {
      const level = await levelOf(w.t.db, w.shop.orgId, w.shop.B.id);
      await setTestOnHand(w.t.db, w.shop.orgId, w.shop.B.id, w.shop.locationId, level.committed + level.reserved + 1);
      const late = invoiceObject(w, started.checkout.id, { id: "in_renewal_short", total: 2300, periodEnd: RENEWAL_END + 28 * 86400 });
      assert.equal((await post(stripeEvent("invoice.paid", late))).status, 200);
      const order = (await ordersOf()).at(-1)!;
      assert.match(order.attentionReason ?? "", /Stock ran short.*commit 1 of variant/);
      assert.equal(order.holdReason, null);
      assert.equal(order.financialStatus, "paid");
      const after = await levelOf(w.t.db, w.shop.orgId, w.shop.B.id);
      assert.equal(after.onHand - after.committed - after.reserved, 0, "what there was is committed, never more");
      await setTestOnHand(w.t.db, w.shop.orgId, w.shop.B.id, w.shop.locationId, 1000);
    });

    test("money and stock invariants hold", invariantsHold);
  });

  describe("the contract follows the Stripe subscription", () => {
    const sync = (over: Json) => post(subscriptionEvent(w, "updated", started.checkout.id, over));

    test("pause_collection pauses it; with a resume date it is a skip, and the next billing date moves one interval", async () => {
      assert.equal((await sync({ pause_collection: { behavior: "void" } })).status, 200);
      let c = await contract();
      assert.deepEqual([c.status, c.pausedAt !== null], ["paused", true]);
      assert.equal((await sync({})).status, 200);
      c = await contract();
      assert.deepEqual([c.status, c.pausedAt], ["active", null]);
      const end = c.nextBillingAt!;
      assert.equal((await sync({ pause_collection: { behavior: "void", resumes_at: NEXT_PERIOD_END + 3600 } })).status, 200);
      c = await contract();
      assert.equal(c.status, "active");
      assert.equal(c.nextBillingAt!.getTime(), NEXT_PERIOD_END * 1000 + 7 * 86400_000, `from ${end.toISOString()}`);
    });

    test("a subscription that is not this org's is ignored; one with no contract yet fails until its session is processed", async () => {
      const foreign = subscriptionEvent(w, "updated", started.checkout.id, { id: "sub_other", metadata: { org_id: "00000000-0000-4000-8000-0000000000aa" } });
      assert.equal((await post(foreign)).status, 200);
      const early = subscriptionEvent(w, "created", "00000000-0000-4000-8000-0000000000bb", { id: "sub_test_early" });
      const res = await post(early);
      assert.equal(res.status, 500);
      const [kept] = await w.t.db.select().from(providerEvents).where(eq(providerEvents.eventId, early.id));
      assert.equal(kept.processedAt, null, "kept for Stripe's retry");
      assert.equal(kept.lastError, "settlement_failed");
    });

    test("an invoice before its session is kept, and the retry after the session makes everything once", async () => {
      const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: weekly }], "early@example.com");
      const early = await startCheckout(w, cart);
      const subscription = "sub_test_2";
      const invoice = { ...invoiceObject(w, early.checkout.id, { id: "in_early_1", reason: "subscription_create", total: Number(early.checkout.totalMinor), intent: "pi_early" }) };
      invoice.parent.subscription_details.subscription = subscription;
      const paid = stripeEvent("invoice.paid", invoice);
      assert.equal((await post(paid)).status, 500);
      assert.equal((await post(subscriptionSessionEvent(w, early, { email: "early@example.com", subscription, invoice: "in_early_1" }))).status, 200);
      assert.equal((await post(paid)).status, 200, "the retried event now goes through");
      const mine = (await ordersOf()).filter((o) => o.email === "early@example.com");
      assert.equal(mine.length, 1);
      assert.deepEqual([mine[0].stripeInvoiceId, mine[0].stripePaymentIntentId], ["in_early_1", "pi_early"]);
    });

    test("customer.subscription.deleted cancels it, and no more is billed", async () => {
      assert.equal((await post(subscriptionEvent(w, "deleted", started.checkout.id, { status: "canceled", canceled_at: NEXT_PERIOD_END }))).status, 200);
      const c = await contract();
      assert.deepEqual([c.status, c.nextBillingAt, c.cancelledAt?.getTime()], ["cancelled", null, NEXT_PERIOD_END * 1000]);
    });

    test("money and stock invariants hold", invariantsHold);
  });
});

/** A date as the Customer Account API writes it: ISO without milliseconds. */
const zulu = (d: Date) => d.toISOString().replace(".000Z", "Z");

describe("what a customer does to their subscription", () => {
  let w: World;
  let restoreLog: () => void;
  let weekly: string;
  let token: string;
  let contractGid: string;
  const T0 = NEXT_PERIOD_END;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subcust", { flatShippingMinor: 0n });
    await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id));
    const [row] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    weekly = `gid://shopify/SellingPlan/${row.legacyId}`;
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: weekly }], "Mia@Example.com");
    const started = await startCheckout(w, cart);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "mia@example.com" }))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionEvent(w, "created", started.checkout.id))).status, 200);
    const renewal = invoiceObject(w, started.checkout.id, { id: "in_mia_2", total: 1800, periodEnd: T0 + 7 * 86400 });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", renewal))).status, 200);
    token = (await w.signIn("mia@example.com")).tokens.access_token;
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  const gql = (document: string, variables: Json = {}, access = token) => query(w.c, access, document, variables);
  const row = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const LIST = `{ customer { subscriptionContracts(first: 10) { nodes { id status createdAt currencyCode nextBillingDate lineCount note revisionId
    billingPolicy { interval intervalCount { count precision } minCycles maxCycles } deliveryPolicy { interval intervalCount { count } }
    deliveryPrice { amount currencyCode } lastPaymentStatus lastBillingAttemptErrorType
    lines(first: 5) { nodes { title name variantTitle quantity sku requiresShipping currentPrice { amount currencyCode } lineDiscountedPrice { amount } } }
    orders(first: 10) { nodes { number } } originOrder { number }
    upcomingBillingCycles(first: 3) { nodes { cycleIndex billingAttemptExpectedDate skipped status } } } } } }`;

  test("the customer's own contracts, in Shopify's shape; their orders are the contract's orders", async () => {
    const res = await gql(LIST);
    assert.equal(res.json.errors, undefined, JSON.stringify(res.json.errors));
    const [c] = res.json.data.customer.subscriptionContracts.nodes as Json[];
    contractGid = c.id;
    assert.match(c.id, /^gid:\/\/shopify\/SubscriptionContract\/\d+$/);
    assert.deepEqual([c.status, c.currencyCode, c.lineCount, c.lastPaymentStatus, c.lastBillingAttemptErrorType], ["ACTIVE", "CAD", 1, "SUCCEEDED", null]);
    assert.deepEqual(c.billingPolicy, { interval: "WEEK", intervalCount: { count: 1, precision: "EXACT" }, minCycles: null, maxCycles: null });
    assert.deepEqual(c.deliveryPrice, { amount: "0.0", currencyCode: "CAD" });
    assert.deepEqual(c.lines.nodes, [{ title: "Tee", name: "Tee - Large", variantTitle: "Large", quantity: 2, sku: null, requiresShipping: true, currentPrice: { amount: "9.0", currencyCode: "CAD" }, lineDiscountedPrice: { amount: "18.0" } }]);
    assert.equal(c.orders.nodes.length, 2);
    assert.equal(c.originOrder.number, Math.min(...c.orders.nodes.map((o: Json) => o.number)));
    assert.equal(c.nextBillingDate, zulu(new Date((T0 + 7 * 86400) * 1000)));
    assert.deepEqual(c.upcomingBillingCycles.nodes.map((n: Json) => [n.skipped, n.status]), [[false, "UNBILLED"], [false, "UNBILLED"], [false, "UNBILLED"]]);
    const one = await gql(`query($id: ID!) { customer { subscriptionContract(id: $id) { id status } } }`, { id: contractGid });
    assert.deepEqual(one.json.data.customer.subscriptionContract, { id: contractGid, status: "ACTIVE" });
    const byStatus = await gql(`{ customer { subscriptionContracts(first: 5, query: "status:cancelled") { nodes { id } } } }`);
    assert.deepEqual(byStatus.json.data.customer.subscriptionContracts.nodes, []);
  });

  test("another customer sees none of it, and cannot change it", async () => {
    const other = (await w.signIn("someone.else@example.com")).tokens.access_token;
    assert.deepEqual((await gql(LIST, {}, other)).json.data.customer.subscriptionContracts.nodes, []);
    const one = await gql(`query($id: ID!) { customer { subscriptionContract(id: $id) { id } } }`, { id: contractGid }, other);
    assert.equal(one.json.data.customer.subscriptionContract, null);
    const cancel = await gql(`mutation($id: ID!) { subscriptionContractCancel(subscriptionContractId: $id) { contract { id } userErrors { code message } } }`, { id: contractGid }, other);
    assert.equal(cancel.json.data.subscriptionContractCancel.contract, null);
    assert.equal(cancel.json.data.subscriptionContractCancel.userErrors[0].code, "SUBSCRIPTION_CONTRACT_DOES_NOT_EXIST");
    assert.equal((await row()).status, "active");
    assert.equal(w.stripe.subscriptionCalls.length, 0);
  });

  const STATUS = (name: string) => `mutation($id: ID!) { ${name}(subscriptionContractId: $id) { contract { id status nextBillingDate } userErrors { code field message } } }`;
  const governedRuns = async (action: string) => (await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.action, action))));

  test("pause: governed (level 2, run), Stripe is told, the contract and its outbox event follow", async () => {
    const res = await gql(STATUS("subscriptionContractPause"), { id: contractGid });
    assert.deepEqual(res.json.data.subscriptionContractPause.userErrors, []);
    assert.equal(res.json.data.subscriptionContractPause.contract.status, "PAUSED");
    assert.deepEqual(w.stripe.subscriptionCalls.map((c) => [c.kind, c.id, c.params]), [["update", IDS.subscription, { pause_collection: { behavior: "void" } }]]);
    const [request] = await governedRuns("cm.subscription.pause");
    assert.deepEqual([request.status, request.level, request.movesMoney, (request.requester as { kind: string }).kind, request.approval], ["executed", 2, false, "agent", "policy"]);
    assert.match((request.requester as { id: string }).id, /^customer:/);
    const updates = (await w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "subscription_contracts/update")))).map((r) => r.payload as Json);
    assert.equal(updates.at(-1)!.status, "PAUSED");
    assert.equal((await row()).status, "paused");
    assert.equal((await w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "subscription_contracts/pause")))).map((r) => r.topic).length, 1, "Shopify's own pause topic is queued beside update");
    // Pausing a paused contract is refused, and Stripe is not asked again.
    const again = await gql(STATUS("subscriptionContractPause"), { id: contractGid });
    assert.equal(again.json.data.subscriptionContractPause.userErrors[0].code, "INVALID");
    assert.equal(w.stripe.subscriptionCalls.length, 1);
  });

  test("activate (resume) takes the pause off", async () => {
    const res = await gql(STATUS("subscriptionContractActivate"), { id: contractGid });
    assert.deepEqual(res.json.data.subscriptionContractActivate.userErrors, []);
    assert.equal(res.json.data.subscriptionContractActivate.contract.status, "ACTIVE");
    assert.deepEqual(w.stripe.subscriptionCalls.at(-1)!.params, { pause_collection: "" });
    assert.equal((await row()).pausedAt, null);
    assert.equal((await w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), eq(outbox.topic, "subscription_contracts/activate")))).map((r) => r.topic).length, 1, "Shopify's own activate topic is queued beside update");
  });

  test("skip: only the next cycle, by index or by a date in it; the next billing date moves one interval and Stripe pauses until after it", async () => {
    const SKIP = `mutation($input: SubscriptionBillingCycleInput!) { subscriptionBillingCycleSkip(billingCycleInput: $input) { billingCycle { cycleIndex skipped billingAttemptExpectedDate } userErrors { code field message } } }`;
    const before = await row();
    const next = before.nextBillingAt!;
    const wrong = await gql(SKIP, { input: { contractId: contractGid, selector: { index: 99 } } });
    assert.equal(wrong.json.data.subscriptionBillingCycleSkip.userErrors[0].code, "INVALID");
    assert.equal((await row()).nextBillingAt!.getTime(), next.getTime());
    const res = await gql(SKIP, { input: { contractId: contractGid, selector: { date: new Date(next.getTime() + 3600_000).toISOString() } } });
    assert.deepEqual(res.json.data.subscriptionBillingCycleSkip.userErrors, []);
    assert.deepEqual([res.json.data.subscriptionBillingCycleSkip.billingCycle.skipped, res.json.data.subscriptionBillingCycleSkip.billingCycle.billingAttemptExpectedDate], [true, zulu(next)]);
    const after = await row();
    assert.equal(after.nextBillingAt!.getTime(), next.getTime() + 7 * 86400_000);
    assert.deepEqual(after.skippedDates.map((d) => d.getTime()), [next.getTime()]);
    assert.deepEqual(w.stripe.subscriptionCalls.at(-1)!.params, { pause_collection: { behavior: "void", resumes_at: Math.floor((next.getTime() + 12 * 3600_000) / 1000) } });
    const cycles = await gql(`{ customer { subscriptionContracts(first: 1) { nodes { upcomingBillingCycles(first: 3) { nodes { skipped billingAttemptExpectedDate } } } } } }`);
    const [first, second] = cycles.json.data.customer.subscriptionContracts.nodes[0].upcomingBillingCycles.nodes;
    assert.deepEqual([first.skipped, first.billingAttemptExpectedDate, second.skipped, second.billingAttemptExpectedDate], [true, zulu(next), false, zulu(after.nextBillingAt!)]);
  });

  test("when Stripe cannot be reached the customer is told, and nothing changed", async () => {
    w.stripe.failSubscriptionCalls = true;
    const before = await row();
    const res = await gql(STATUS("subscriptionContractPause"), { id: contractGid });
    assert.equal(res.json.errors, undefined);
    assert.equal(res.json.data.subscriptionContractPause.contract, null);
    assert.match(res.json.data.subscriptionContractPause.userErrors[0].message, /try again/);
    const after = await row();
    assert.deepEqual([after.status, after.version], [before.status, before.version]);
    const [failed] = (await governedRuns("cm.subscription.pause")).filter((r) => r.status === "failed");
    assert.ok(failed, "the failed request is on the ledger");
    w.stripe.failSubscriptionCalls = false;
  });

  test("cancel: Stripe is told once, a repeat is the same answer, and what is cancelled cannot be activated", async () => {
    const calls = w.stripe.subscriptionCalls.length;
    const res = await gql(STATUS("subscriptionContractCancel"), { id: contractGid });
    assert.deepEqual(res.json.data.subscriptionContractCancel.userErrors, []);
    assert.equal(res.json.data.subscriptionContractCancel.contract.status, "CANCELLED");
    assert.equal(res.json.data.subscriptionContractCancel.contract.nextBillingDate, null);
    assert.equal(w.stripe.subscriptionCalls.length, calls + 1);
    assert.deepEqual(w.stripe.subscriptionCalls.at(-1), { id: IDS.subscription, kind: "cancel", params: undefined, key: w.stripe.subscriptionCalls.at(-1)!.key });
    const again = await gql(STATUS("subscriptionContractCancel"), { id: contractGid });
    assert.deepEqual(again.json.data.subscriptionContractCancel.userErrors, []);
    assert.equal(w.stripe.subscriptionCalls.length, calls + 1, "cancelling a cancelled contract asks Stripe nothing");
    const activate = await gql(STATUS("subscriptionContractActivate"), { id: contractGid });
    assert.equal(activate.json.data.subscriptionContractActivate.userErrors[0].code, "CONTRACT_TERMINATED");
    const c = await row();
    assert.deepEqual([c.status, c.nextBillingAt], ["cancelled", null]);
    const found = (await w.t.db.select().from(customers).where(eq(customers.orgId, w.shop.orgId))).length;
    assert.ok(found >= 2);
  });

  test("a customer who is not signed in gets nothing", async () => {
    assert.equal((await gql(LIST, {}, "")).status, 401);
  });

  test("GET /subscription-contracts filters by originOrderRef (order number or UUID)", async () => {
    const c = await row();
    const [origin] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, c.originOrderId!)));
    assert.ok(origin, "origin order exists");
    const get = async (path: string) => {
      const res = await w.admin(path, {}, "GET");
      return { status: res.status, json: (await res.json()) as Json };
    };

    const byNumber = await get(`/subscription-contracts?originOrderRef=${origin.number}`);
    assert.equal(byNumber.status, 200);
    assert.deepEqual((byNumber.json.contracts as { id: string }[]).map((x) => x.id), [c.id]);

    const byUuid = await get(`/subscription-contracts?originOrderRef=${origin.id}`);
    assert.equal(byUuid.status, 200);
    assert.deepEqual((byUuid.json.contracts as { id: string }[]).map((x) => x.id), [c.id]);

    const byMissingNumber = await get("/subscription-contracts?originOrderRef=999999");
    assert.equal(byMissingNumber.status, 200);
    assert.deepEqual(byMissingNumber.json.contracts, []);

    const byBadRef = await get("/subscription-contracts?originOrderRef=not-an-order");
    assert.equal(byBadRef.status, 200);
    assert.deepEqual(byBadRef.json.contracts, []);

    const mismatched = await get(`/subscription-contracts?originOrderId=${randomUUIDv7()}&originOrderRef=${origin.number}`);
    assert.equal(mismatched.status, 200);
    assert.deepEqual(mismatched.json.contracts, []);

    assert.equal((await get("/subscription-contracts?originOrderId=not-a-uuid")).status, 400);
  });
});
