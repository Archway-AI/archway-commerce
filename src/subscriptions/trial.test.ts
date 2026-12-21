// SUBRENEW1 (2): a selling plan's trial (Stripe's `trial_period_days`). The trial starts with no charge and no money event, its first invoice is dated at
// the trial's end, cancelling during it charges nothing, and the trial that ends charges once, however often the cycle's invoice is replayed.
// Real routes, the real webhook path, Postgres and the fake Stripe; the clock is each Stripe event's `created`.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq, inArray, like } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { fakeDeps, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { checkouts, discountCodes, inventoryAdjustments, inventoryLevels, orderDiscounts, orderLines, orders, outbox, paymentTransactions, products, sellingPlans, scheduledPrices, shops, subscriptionBillingAttempts, subscriptionContracts, variants } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { setLogSink } from "../ops/log.ts";
import { cartGid, writeCart } from "../cart/cart.ts";
import { deliver, invoiceObject, planCart, startCheckout, subscriptionObject, world } from "./test-support.ts";
import type { World } from "./test-support.ts";

const DAY = 86_400;
const TRIAL_DAYS = 14;
/** Signup, as Stripe's clock has it. */
const T0 = 1_900_000_000;
const TRIAL_END = T0 + TRIAL_DAYS * DAY;

describe("a selling plan with a trial", () => {
  let w: World;
  let restoreLog: () => void;
  let trialPlan: string;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subtrial");
    const res = await w.admin("/selling-plan-groups", {
      name: "Try it", options: ["Delivery every"], productIds: [w.product.id],
      plans: [{ name: "Weekly, two weeks free", options: ["1 week"], billing: { interval: "WEEK", intervalCount: 1 }, trialDays: TRIAL_DAYS }],
    });
    assert.equal(res.status, 201, await res.text());
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Weekly, two weeks free"));
    trialPlan = `gid://shopify/SellingPlan/${plan.legacyId}`;
  });
  after(async () => { restoreLog(); await settleBackgroundEmails(); await w.t.drop(); });

  const at = <E extends { created: number }>(event: E, seconds: number): E => ({ ...event, created: seconds });
  const post = (event: ReturnType<typeof stripeEvent>) => deliver(w.app, w.shop.orgId, event);
  const contractOf = async (subscription: string) => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.stripeSubscriptionId, subscription)))[0];
  const ordersOf = async (contractId: string) => w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.subscriptionContractId, contractId))).orderBy(orders.number);
  const paymentsOf = async (orderIds: string[]) => orderIds.length ? w.t.db.select().from(paymentTransactions).where(inArray(paymentTransactions.orderId, orderIds)) : [];
  const attemptsOf = async (contractId: string) => w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.contractId, contractId));
  const attemptEvents = async () => w.t.db.select().from(outbox).where(and(eq(outbox.orgId, w.shop.orgId), like(outbox.topic, "subscription_billing_attempts/%")));
  const invariantsHold = async () => {
    const found = await checkInvariants(w.t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  };

  /** One B (10.00) on the trial plan, shipped at the shop's 5.00, signed up at T0: Stripe takes nothing (`no_payment_required`, amount 0). */
  const signUp = async (subscription: string, email: string) => {
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: trialPlan }], email));
    const session = { ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: 0, paymentStatus: "no_payment_required", email, paymentIntent: null }),
      mode: "subscription", subscription, customer: `cus_${subscription}`, invoice: `in_first_${subscription}`, metadata: { ...started.session.params.metadata } };
    assert.equal((await post(at(stripeEvent("checkout.session.completed", session), T0))).status, 200);
    // From the session alone, before Stripe's customer.subscription.created: the first charge is at the trial's end, not a billing interval away.
    assert.equal((await contractOf(subscription)).nextBillingAt?.getTime(), TRIAL_END * 1000);
    const trialing = subscriptionObject(w, started.checkout.id, { id: subscription, customer: `cus_${subscription}`, status: "trialing", current_period_end: TRIAL_END, trial_end: TRIAL_END });
    assert.equal((await post(at(stripeEvent("customer.subscription.created", trialing), T0))).status, 200);
    // The trial's own first invoice: Stripe makes it at signup, for nothing.
    const first = invoiceObject(w, started.checkout.id, { id: `in_first_${subscription}`, subscription, reason: "subscription_create", total: 0, intent: null, periodEnd: TRIAL_END });
    const paid = at(stripeEvent("invoice.paid", first), T0);
    for (const event of [paid, paid, at(stripeEvent("invoice.paid", first), T0 + 1)]) assert.equal((await post(event)).status, 200);
    return started;
  };

  test("the checkout asks Stripe for the plan's trial", async () => {
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: trialPlan }], "params@example.com"));
    assert.equal(started.session.params.mode, "subscription");
    assert.equal(started.session.params.subscription_data?.trial_period_days, TRIAL_DAYS);
  });

  test("plans with different trials cannot share one subscription (one Stripe subscription has one trial)", async () => {
    const res = await w.admin("/selling-plan-groups", { name: "No trial", options: ["Delivery every"], productIds: [w.product.id],
      plans: [{ name: "Weekly, no trial", options: ["1 week"], billing: { interval: "WEEK", intervalCount: 1 } }] });
    assert.equal(res.status, 201, await res.text());
    const [plain] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Weekly, no trial"));
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: trialPlan }, { variant: w.shop.A, quantity: 1, plan: `gid://shopify/SellingPlan/${plain.legacyId}` }], "two@example.com");
    const refused = await w.app.request(`/checkout/${cart.token}?key=${cart.key}`);
    assert.notEqual(refused.status, 200);
    assert.match(await refused.text(), /different schedules/);
  });

  test("the trial starts with no charge and no money event, and its first invoice is dated at the trial's end", async () => {
    await signUp("sub_trial_start", "start@example.com");
    const contract = await contractOf("sub_trial_start");
    assert.equal(contract.nextBillingAt?.getTime(), TRIAL_END * 1000, "the first charge is at the trial's end");
    assert.deepEqual([contract.status, contract.cyclesBilled, contract.lastPaymentStatus], ["active", 0, null]);
    const [order, ...more] = await ordersOf(contract.id);
    assert.deepEqual(more, [], "replaying the zero invoice makes no second order");
    assert.deepEqual([order.subtotalMinor, order.discountMinor, order.shippingMinor, order.totalMinor, order.capturedMinor], [1000n, 1000n, 0n, 0n, 0n]);
    assert.equal(order.holdReason, null, "nothing to reconcile: Stripe took nothing, and nothing is owed");
    const discounts = await w.t.db.select().from(orderDiscounts).where(eq(orderDiscounts.orderId, order.id));
    assert.deepEqual(discounts.map((d) => [d.code, d.amountMinor]), [["Free trial", 1000n]]);
    assert.deepEqual(await paymentsOf([order.id]), [], "no payment row");
    assert.deepEqual(await attemptsOf(contract.id), [], "the trial's invoice for nothing is no billing attempt");
    assert.deepEqual(await attemptEvents(), []);
    await invariantsHold();
  });

  for (const mixed of [false, true]) {
    test(`Stripe Tax excludes the free trial's 130 from signup${mixed ? " and keeps 260 on the one-time line" : ""}`, async () => {
      const subscription = mixed ? "sub_tax_mixed" : "sub_tax_free";
      const email = `${subscription}@example.com`;
      const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: trialPlan }, ...(mixed ? [{ variant: w.shop.A, quantity: 1 }] : [])], email);
      await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
      const started = await startCheckout(w, cart).finally(() => w.t.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, w.shop.orgId)));
      assert.deepEqual(started.session.params.automatic_tax, { enabled: true });
      const items = paidReceipt(started.session.params.line_items!, () => 0);
      for (const [i, item] of items.entries()) {
        if (item.metadata.cart_line_id) item.amount_tax = started.session.params.line_items![i].price_data?.recurring ? 130 : 260;
      }
      w.stripe.sessionLineItems.set(started.sessionId, items);
      const session = {
        ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: mixed ? 2260 : 0,
          paymentStatus: mixed ? "paid" : "no_payment_required", email, paymentIntent: mixed ? "pi_tax_mixed" : null }),
        mode: "subscription", subscription, customer: `cus_${subscription}`, invoice: `in_first_${subscription}`, metadata: { ...started.session.params.metadata },
        automatic_tax: { enabled: true, status: "complete" }, total_details: { amount_tax: mixed ? 260 : 0, amount_discount: 0, amount_shipping: 0 },
      };
      const event = at(stripeEvent("checkout.session.completed", session), T0);
      for (const replay of [event, event, at(stripeEvent("checkout.session.completed", session), T0 + 1)]) {
        const response = await post(replay);
        assert.equal(response.status, 200, await response.text());
      }
      const [order, ...more] = await ordersOf((await contractOf(subscription)).id);
      assert.deepEqual(more, []);
      assert.deepEqual([order.taxMinor, order.shippingTaxMinor, order.totalMinor, order.capturedMinor, order.holdReason],
        [mixed ? 260n : 0n, 0n, mixed ? 2260n : 0n, mixed ? 2260n : 0n, null]);
      const rows = await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id)).orderBy(orderLines.unitPriceMinor);
      assert.deepEqual(rows.map((l) => [l.unitPriceMinor, l.taxMinor]), mixed ? [[1000n, 0n], [2000n, 260n]] : [[1000n, 0n]]);
      assert.deepEqual((await paymentsOf([order.id])).map((p) => p.amountMinor), mixed ? [2260n] : []);
      await invariantsHold();
    });
  }

  test("cancelling during the trial charges nothing", async () => {
    await signUp("sub_trial_cancel", "cancel@example.com");
    const contract = await contractOf("sub_trial_cancel");
    const res = await w.admin(`/subscription-contracts/${contract.id}/cancel`, { by: "support" });
    assert.equal(res.status, 200, await res.text());
    assert.equal(w.stripe.subscriptionCalls.at(-1)?.kind, "cancel");
    assert.equal(w.stripe.subscriptionCalls.at(-1)?.params, undefined, "a plain cancel: no invoice now, no proration");
    const after = await contractOf("sub_trial_cancel");
    assert.deepEqual([after.status, after.nextBillingAt, after.cyclesBilled], ["cancelled", null, 0]);
    const made = await ordersOf(contract.id);
    assert.equal(made.length, 1, "the signup's order only");
    assert.deepEqual(await paymentsOf(made.map((o) => o.id)), []);
    assert.deepEqual(await attemptsOf(contract.id), []);
    await invariantsHold();
  });

  test("the trial that ends charges once, with its shipping, however often the cycle's invoice arrives", async () => {
    await signUp("sub_trial_end", "end@example.com");
    const contract = await contractOf("sub_trial_end");
    // Until the trial's end there is no payment.
    assert.deepEqual(await paymentsOf((await ordersOf(contract.id)).map((o) => o.id)), []);

    const firstCharge = invoiceObject(w, contract.checkoutId, { id: "in_trial_end", subscription: "sub_trial_end", reason: "subscription_cycle", total: 1500, intent: "pi_trial_end", periodEnd: TRIAL_END + 7 * DAY });
    const event = at(stripeEvent("invoice.paid", firstCharge), TRIAL_END);
    for (const e of [event, event, at(stripeEvent("invoice.paid", firstCharge), TRIAL_END + 60)]) assert.equal((await post(e)).status, 200);

    const [, charged, ...more] = await ordersOf(contract.id);
    assert.deepEqual(more, [], "one order for the trial's end");
    assert.deepEqual([charged.subtotalMinor, charged.shippingMinor, charged.totalMinor, charged.capturedMinor, charged.financialStatus, charged.holdReason], [1000n, 500n, 1500n, 1500n, "paid", null]);
    assert.equal(charged.placedAt.getTime(), TRIAL_END * 1000);
    const sales = await paymentsOf([charged.id]);
    assert.deepEqual(sales.map((s) => [s.kind, s.status, s.amountMinor]), [["sale", "succeeded", 1500n]]);
    assert.deepEqual((await attemptsOf(contract.id)).map((a) => [a.status, a.amountMinor]), [["success", 1500n]]);
    const after = await contractOf("sub_trial_end");
    assert.deepEqual([after.cyclesBilled, after.lastPaymentStatus, after.nextBillingAt?.getTime()], [1, "succeeded", (TRIAL_END + 7 * DAY) * 1000]);

    // Codex SUBREV1 P2 4: the free signup invoice again, under a new event id, after the paid cycle: still one attempt and one success event.
    const signupInvoice = invoiceObject(w, contract.checkoutId, { id: "in_first_sub_trial_end", subscription: "sub_trial_end", reason: "subscription_create", total: 0, intent: null, periodEnd: TRIAL_END });
    assert.equal((await post(at(stripeEvent("invoice.paid", signupInvoice), TRIAL_END + 120))).status, 200);
    assert.deepEqual((await attemptsOf(contract.id)).map((a) => [a.status, a.amountMinor]), [["success", 1500n]]);
    const successes = (await attemptEvents()).filter((e) => e.topic === "subscription_billing_attempts/success" && (e.payload as { subscription_contract_id: number }).subscription_contract_id === Number(contract.legacyId));
    assert.deepEqual(successes.map((e) => (e.payload as { amount_minor: string }).amount_minor), ["1500"]);
    await invariantsHold();
  });

  // Codex SUBREV1 P2 3: a CAD 10.00 trial line, a CAD 20.00 one-time line, CAD 5.00 shipping that recurs, and a code. Stripe's first invoice applies the
  // session's one coupon to what is payable at signup, the one-time line: the signup order must record the same discount and total.
  for (const [code, coupon, paid] of [["SAVE10", 300, 1700], ["FIVEOFF", 500, 1500], [null, 0, 2000]] as const) {
    test(`a mixed trial cart with ${code ?? "no code"}: the signup order is what Stripe charged, ${paid}, with no hold`, async () => {
      const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: trialPlan }, { variant: w.shop.A, quantity: 1 }], `mixed-${code}@example.com`);
      if (code) assert.deepEqual((await writeCart(w.shop.ctx, { kind: "discount", discountCodes: [code] }, cartGid({ token: cart.token, key: cart.key }))).userErrors, []);
      const started = await startCheckout(w, cart);
      const sent = w.stripe.coupons.at(-1);
      assert.equal(code ? sent?.amount_off : 0, coupon, "the coupon Checkout sends");
      // Stripe's first invoice: the one-time line less the coupon; the trial line and its recurring shipping are free.
      const subscription = `sub_mixed_${code}`;
      const session = { ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: 2000 - coupon, email: `mixed-${code}@example.com`, paymentIntent: `pi_mixed_${code}` }),
        mode: "subscription", subscription, customer: `cus_${subscription}`, invoice: `in_first_${subscription}`, metadata: { ...started.session.params.metadata } };
      assert.equal((await post(at(stripeEvent("checkout.session.completed", session), T0))).status, 200);
      const [order] = await ordersOf((await contractOf(subscription)).id);
      assert.deepEqual([order.totalMinor, order.discountMinor - 1000n, order.holdReason], [BigInt(paid), BigInt(coupon), null]);
      await invariantsHold();
    });
  }

  // Codex SUBREV1 P2 5: a CAD 10.00 line on a 14-day trial, with CAD 5.00 shipping that recurs, charges nothing at checkout. The storefront's quote, the
  // plan's checkout charge and the Elements page's first paint say so; a one-time line beside it is what is due now.
  test("a free trial quotes nothing due at checkout: the cart, the plan and the payment page", async () => {
    const QUOTE = `query($id: ID!) { cart(id: $id) { cost { checkoutChargeAmount { amount } } lines(first: 5) { nodes {
      sellingPlanAllocation { checkoutChargeAmount { amount } remainingBalanceChargeAmount { amount } sellingPlan { checkoutCharge { value { ... on SellingPlanCheckoutChargePercentageValue { percentage } } } } } } } } }`;
    const trialOnly = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: trialPlan }], "quote@example.com");
    const { json } = await w.storefront(QUOTE, { id: cartGid(trialOnly) });
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    assert.equal(json.data.cart.cost.checkoutChargeAmount.amount, "0.0");
    const [line] = json.data.cart.lines.nodes;
    assert.deepEqual([line.sellingPlanAllocation.checkoutChargeAmount.amount, line.sellingPlanAllocation.remainingBalanceChargeAmount.amount, line.sellingPlanAllocation.sellingPlan.checkoutCharge.value.percentage], ["0.0", "10.0", 0]);
    const due = async (cart: { token: string; key: string }) => {
      const page = await (await w.app.request(`/checkout/${cart.token}?key=${cart.key}`)).text();
      return page.match(/data-total>([^<]*)</)?.[1];
    };
    assert.match(await due(trialOnly) ?? "", /^\D*0\.00\D*$/, "Pay now: nothing");
    const mixed = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: trialPlan }, { variant: w.shop.A, quantity: 1 }], "quote-mixed@example.com");
    assert.equal((await w.storefront(QUOTE, { id: cartGid(mixed) })).json.data.cart.cost.checkoutChargeAmount.amount, "20.0");
    assert.match(await due(mixed) ?? "", /^\D*20\.00\D*$/, "Pay now: the one-time line");
  });

  const paidReceipt = (items: NonNullable<Awaited<ReturnType<typeof startCheckout>>["session"]["params"]["line_items"]>, receipt: (item: { recurring: boolean; unitAmount: number }) => number) =>
    items.map((item, i) => ({ id: `li_${i}`, metadata: Object.fromEntries(Object.entries(item.metadata ?? {}).map(([k, v]) => [k, String(v)])), amount_tax: 0,
      amount_discount: receipt({ recurring: Boolean(item.price_data?.recurring), unitAmount: Number(item.price_data?.unit_amount ?? 0) }) }));
  /** A trial checkout of `lines` with `code`, completed as Stripe completes it: it charged `paid`. Returns the signup order and its lines. */
  const signUpWith = async (subscription: string, lines: { variant: { gid: string }; quantity: number; plan?: string; label?: string }[], code: string | null, paid: number,
    /** Stripe's own receipt: the discount it put on a session line item, by its recurring flag and unit amount. */
    receipt?: (item: { recurring: boolean; unitAmount: number }) => number) => {
    const { cart } = await writeCart(w.shop.ctx, { kind: "create", input: { buyerIdentity: { email: `${subscription}@example.com` }, discountCodes: code ? [code] : [],
      lines: lines.map((l) => ({ merchandiseId: l.variant.gid, quantity: l.quantity, ...(l.plan ? { sellingPlanId: l.plan } : {}), ...(l.label ? { attributes: [{ key: "label", value: l.label }] } : {}) })) } });
    const started = await startCheckout(w, { token: cart!.credentials.token, key: cart!.credentials.key, id: cart!.cart.id });
    const session = { ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: paid, email: `${subscription}@example.com`,
      paymentIntent: paid ? `pi_${subscription}` : null, ...(paid ? {} : { paymentStatus: "no_payment_required" as const }) }),
      mode: "subscription", subscription, customer: `cus_${subscription}`, invoice: `in_first_${subscription}`, metadata: { ...started.session.params.metadata },
      ...(receipt ? { total_details: { amount_discount: paidReceipt(started.session.params.line_items ?? [], receipt).reduce((a, i) => a + i.amount_discount, 0), amount_shipping: 0, amount_tax: 0 } } : {}) };
    if (receipt) w.stripe.sessionLineItems.set(started.sessionId, paidReceipt(started.session.params.line_items ?? [], receipt));
    assert.equal((await post(at(stripeEvent("checkout.session.completed", session), T0))).status, 200);
    const [order] = await ordersOf((await contractOf(subscription)).id);
    const orderLineRows = await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
    const codes = await w.t.db.select().from(orderDiscounts).where(eq(orderDiscounts.orderId, order.id));
    return { started, order, lines: orderLineRows, codes: Object.fromEntries(codes.map((c) => [c.code, c.amountMinor])) };
  };

  // Codex SUBREV2 P2 4: one 10.00 trial line and two 10.00 one-time lines with SAVE10. Stripe takes the 3.00 coupon off the payable lines pro rata,
  // 1.50 each, so each was paid 8.50: the order's lines say so, and a full refund of either line is 8.50, not 9.00.
  test("a code on a trial cart is spread over the payable lines as Stripe spreads its coupon, and each refunds what it was paid", async () => {
    const { order, lines, codes } = await signUpWith("sub_prorata", [{ variant: w.shop.B, quantity: 1, plan: trialPlan }, { variant: w.shop.B, quantity: 1, label: "one" }, { variant: w.shop.B, quantity: 1, label: "two" }], "SAVE10", 1700);
    assert.equal(w.stripe.coupons.at(-1)?.amount_off, 300, "the coupon Checkout sends");
    assert.deepEqual([order.totalMinor, order.holdReason], [1700n, null]);
    const oneTime = lines.filter((l) => l.discountMinor !== 1000n);
    assert.deepEqual(oneTime.map((l) => l.discountMinor), [150n, 150n]);
    assert.equal(codes.SAVE10, 300n, "the code is what the coupon took");
    for (const line of oneTime) {
      const suggested = await (await w.admin(`/orders/${order.id}/refunds/suggest`, { refundLineItems: [{ lineItemId: line.id, quantity: 1 }] })).json();
      assert.equal(suggested.suggestedRefund.amountMinor, "850", JSON.stringify(suggested.suggestedRefund));
    }
    const refund = await w.admin(`/orders/${order.id}/refunds`, { refundLineItems: [{ lineItemId: oneTime[0].id, quantity: 1, restockType: "NO_RESTOCK" }] });
    assert.equal(refund.status, 201, await refund.clone().text());
    assert.equal(((await refund.json()) as { refund: { amountMinor: number } }).refund.amountMinor, 850);
    await invariantsHold();
  });

  // Codex SUBREV2 P2 5: a 10.00 trial line and a 1.00 one-time line with a 5.00 code. The coupon is capped at 1.00 (all that is payable), so the code
  // took 1.00 and the trial 10.00: the order's discounts say so, and its total is what Stripe charged, 0.
  test("a capped code is credited with what its coupon took, and the trial with the whole trial line", async () => {
    const tiny = randomUUIDv7();
    await w.t.db.insert(variants).values({ orgId: w.shop.orgId, id: tiny, legacyId: 9901n, productId: w.product.id, title: "Tiny", position: 99, priceMinor: 100n, currency: "CAD" });
    await w.t.db.insert(inventoryLevels).values({ orgId: w.shop.orgId, variantId: tiny, locationId: w.shop.locationId, onHand: 10 });
    await w.t.db.insert(inventoryAdjustments).values({ orgId: w.shop.orgId, id: randomUUIDv7(), variantId: tiny, locationId: w.shop.locationId, onHandDelta: 10, reason: "seed" });
    await w.t.db.insert(discountCodes).values({ orgId: w.shop.orgId, id: randomUUIDv7(), code: "TAKEFIVE", kind: "fixed_amount", percentOff: null, amountOffMinor: 500n, currency: "CAD" });
    const { order, codes } = await signUpWith("sub_capped", [{ variant: w.shop.B, quantity: 1, plan: trialPlan }, { variant: { gid: "gid://shopify/ProductVariant/9901" }, quantity: 1 }], "TAKEFIVE", 0);
    assert.equal(w.stripe.coupons.at(-1)?.amount_off, 100, "the coupon Checkout sends");
    assert.deepEqual([order.totalMinor, order.discountMinor, order.holdReason], [0n, 1100n, null]);
    assert.deepEqual([codes.TAKEFIVE, codes["Free trial"]], [100n, 1000n]);
    await invariantsHold();
  });

  // Codex SUBREV2 P2 1: 20 lines on a trial fill Stripe's 20 recurring items, so the shipping cannot recur, and nothing else is payable at signup.
  // Stripe Checkout cannot put a one-time line on the invoice at the trial's end, so the shipping is not charged: the signup is 0.00 like the 19-line
  // control, and a cancel during the trial leaves no sale. (Renewals of a 20-line plan cart bill no shipping either: docs/subscriptions.md.)
  for (const [count, recurs] of [[19, true], [20, false]] as const) {
    test(`${count} lines all on a trial: nothing is charged at signup${recurs ? ", and the shipping recurs" : ", and the shipping that cannot recur is not charged"}`, async () => {
      const subscription = `sub_trial_lines${count}`;
      const { cart } = await writeCart(w.shop.ctx, { kind: "create", input: { buyerIdentity: { email: `${subscription}@example.com` },
        lines: Array.from({ length: count }, (_, i) => ({ merchandiseId: w.shop.B.gid, quantity: 1, sellingPlanId: trialPlan, attributes: [{ key: "label", value: `Box ${i + 1}` }] })) } });
      const credentials = { token: cart!.credentials.token, key: cart!.credentials.key };
      const page = await (await w.app.request(`/checkout/${credentials.token}?key=${credentials.key}`)).text();
      assert.match(page.match(/data-total>([^<]*)</)?.[1] ?? "", /^\D*0\.00\D*$/, "Pay now: nothing");
      const [checkout] = await w.t.db.select().from(checkouts).where(and(eq(checkouts.cartId, cart!.cart.id), eq(checkouts.status, "open")));
      const params = w.stripe.sessions.get(checkout.stripeSessionId!)!.params;
      const shipping = (params.line_items ?? []).filter((i) => !i.price_data?.product_data?.metadata);
      assert.deepEqual(shipping.map((i) => Boolean(i.price_data?.recurring)), recurs ? [true] : [], "the session's shipping line");
      const session = { ...sessionObject({ checkoutId: checkout.id, orgId: w.shop.orgId, sessionId: checkout.stripeSessionId!, amountTotal: 0, paymentStatus: "no_payment_required", email: `${subscription}@example.com`, paymentIntent: null }),
        mode: "subscription", subscription, customer: `cus_${subscription}`, invoice: `in_first_${subscription}`, metadata: { ...params.metadata } };
      assert.equal((await post(at(stripeEvent("checkout.session.completed", session), T0))).status, 200);
      const contract = await contractOf(subscription);
      assert.equal(contract.deliveryPriceMinor, recurs ? 500n : 0n);
      const [order] = await ordersOf(contract.id);
      assert.deepEqual([order.shippingMinor, order.totalMinor, order.holdReason], [0n, 0n, null]);
      assert.equal((await w.admin(`/subscription-contracts/${contract.id}/cancel`, { by: "support" })).status, 200);
      assert.deepEqual(await paymentsOf([order.id]), []);
      assert.deepEqual(await attemptsOf(contract.id), []);
      await invariantsHold();
    });
  }

  // Codex SUBREV2 P2 6: a 10.00 variant on a 3.50 sale, on a free trial. Nothing is due now, and what is due later is the price the checkout charges,
  // 3.50, not the list price. (The full-price control is "a free trial quotes nothing due at checkout": 10.0.)
  test("a line on sale quotes its sale price as the payment the trial defers", async () => {
    const onSale = randomUUIDv7();
    await w.t.db.insert(variants).values({ orgId: w.shop.orgId, id: onSale, legacyId: 9902n, productId: w.product.id, title: "On sale", position: 98, priceMinor: 1000n, currency: "CAD" });
    await w.t.db.insert(inventoryLevels).values({ orgId: w.shop.orgId, variantId: onSale, locationId: w.shop.locationId, onHand: 10 });
    await w.t.db.insert(inventoryAdjustments).values({ orgId: w.shop.orgId, id: randomUUIDv7(), variantId: onSale, locationId: w.shop.locationId, onHandDelta: 10, reason: "seed" });
    await w.t.db.insert(scheduledPrices).values({ orgId: w.shop.orgId, id: randomUUIDv7(), variantId: onSale, priceMinor: 350n, startsAt: new Date(Date.now() - 86_400_000), endsAt: null });
    const cart = await planCart(w.shop, [{ variant: { gid: "gid://shopify/ProductVariant/9902" }, quantity: 1, plan: trialPlan }], "sale@example.com");
    const QUOTE = `query($id: ID!) { cart(id: $id) { cost { checkoutChargeAmount { amount } } lines(first: 5) { nodes { cost { amountPerQuantity { amount } }
      sellingPlanAllocation { checkoutChargeAmount { amount } remainingBalanceChargeAmount { amount } priceAdjustments { price { amount } perDeliveryPrice { amount } } } } } } }`;
    const { json } = await w.storefront(QUOTE, { id: cartGid(cart) });
    assert.equal(json.errors, undefined, JSON.stringify(json.errors));
    const [line] = json.data.cart.lines.nodes;
    assert.deepEqual([json.data.cart.cost.checkoutChargeAmount.amount, line.cost.amountPerQuantity.amount], ["0.0", "3.5"]);
    const a = line.sellingPlanAllocation;
    assert.deepEqual([a.checkoutChargeAmount.amount, a.remainingBalanceChargeAmount.amount, a.priceAdjustments[0].price.amount, a.priceAdjustments[0].perDeliveryPrice.amount], ["0.0", "3.5", "3.5", "3.5"]);
  });

  /** The subscription Stripe holds, as GET /v1/subscriptions/:id answers. */
  const providerSubscription = (id: string, checkoutId: string, o: { status: string; periodEnd: number; canceledAt?: number }) => ({
    id, object: "subscription", status: o.status, customer: `cus_${id}`, metadata: { org_id: w.shop.orgId, checkout_id: checkoutId },
    trial_end: o.periodEnd, current_period_end: o.periodEnd, items: { data: [{ current_period_end: o.periodEnd }] },
    ...(o.canceledAt ? { canceled_at: o.canceledAt, ended_at: o.canceledAt } : {}),
  });

  // Codex SUBREV2 P2 7: the completion of a free-trial checkout never arrives. Stripe has the session complete, with nothing due. Recovery makes the
  // signup order and the contract through the webhook's own path, with no sale; the trial's first paid invoice then books its renewal.
  test("recovery recreates a free-trial signup whose completion never arrived, and its first paid invoice is booked", async () => {
    const subscription = "sub_trial_recover";
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: trialPlan }], "recover@example.com"));
    w.stripe.listedSessions.push({ ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: 0, paymentStatus: "no_payment_required", email: "recover@example.com", paymentIntent: null }),
      livemode: false, mode: "subscription", subscription, customer: `cus_${subscription}`, invoice: `in_first_${subscription}`, metadata: { ...started.session.params.metadata } } as never);
    w.stripe.subscriptionObjects.set(subscription, providerSubscription(subscription, started.checkout.id, { status: "trialing", periodEnd: TRIAL_END }));
    const res = await w.admin(`/checkouts/${started.checkout.id}/recover`, {});
    assert.equal(res.status, 201, await res.clone().text());
    const contract = await contractOf(subscription);
    assert.ok(contract, "the contract");
    const [order] = await ordersOf(contract.id);
    assert.deepEqual([order.totalMinor, order.financialStatus], [0n, "paid"]);
    assert.deepEqual(await paymentsOf([order.id]), []);
    assert.deepEqual(await attemptsOf(contract.id), []);
    const firstCharge = invoiceObject(w, contract.checkoutId, { id: "in_trial_recover", subscription, reason: "subscription_cycle", total: 1500, intent: "pi_trial_recover", periodEnd: TRIAL_END + 7 * DAY });
    assert.equal((await post(at(stripeEvent("invoice.paid", firstCharge), TRIAL_END))).status, 200);
    const [, renewal] = await ordersOf(contract.id);
    assert.deepEqual([renewal?.totalMinor, renewal?.capturedMinor, renewal?.holdReason], [1500n, 1500n, null]);
    await invariantsHold();
  });

  // Codex SUBREV3 P2 4: a trial signed up three days ago is recovered today. Its dates are the provider's (the trial ends when Stripe says, eleven days
  // from now), not fourteen days from the recovery. And a trial Stripe cancelled while the order was missing is recovered cancelled, with no next date;
  // the cancellation Stripe sends again afterwards is answered and changes nothing.
  for (const cancelled of [false, true]) {
    test(`a late recovery takes the trial's ${cancelled ? "cancellation" : "end"} from the provider's subscription`, async () => {
      const subscription = `sub_late_${cancelled ? "cancelled" : "live"}`;
      const now = Math.floor(Date.now() / 1000);
      const trialEnd = now + 11 * DAY;
      const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: trialPlan }], `${subscription}@example.com`));
      w.stripe.listedSessions.push({ ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: 0, paymentStatus: "no_payment_required", email: `${subscription}@example.com`, paymentIntent: null }),
        livemode: false, mode: "subscription", subscription, customer: `cus_${subscription}`, invoice: `in_first_${subscription}`, metadata: { ...started.session.params.metadata } } as never);
      const sub = providerSubscription(subscription, started.checkout.id, cancelled ? { status: "canceled", periodEnd: trialEnd, canceledAt: now - 2 * DAY } : { status: "trialing", periodEnd: trialEnd });
      w.stripe.subscriptionObjects.set(subscription, sub);
      const res = await w.admin(`/checkouts/${started.checkout.id}/recover`, {});
      assert.equal(res.status, 201, await res.clone().text());
      const contract = await contractOf(subscription);
      assert.deepEqual([contract.status, contract.nextBillingAt?.getTime() ?? null], cancelled ? ["cancelled", null] : ["active", trialEnd * 1000]);
      if (cancelled) {
        assert.equal((await post(at(stripeEvent("customer.subscription.deleted", sub), now - 2 * DAY))).status, 200);
        const after = await contractOf(subscription);
        assert.deepEqual([after.status, after.nextBillingAt], ["cancelled", null]);
      }
      const [order] = await ordersOf(contract.id);
      assert.deepEqual([order.totalMinor, order.financialStatus], [0n, "paid"]);
      await invariantsHold();
    });
  }

  // Codex SUBREV4 P2 5: a trial signed up three days ago and cancelled since; its completion never arrived. Each case must end with the contract
  // cancelled and no next billing date.
  /** A trial signup whose completion is lost: Stripe lists its session, and holds its subscription as `sub` says. */
  const lostSignup = async (subscription: string) => {
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: trialPlan }], `${subscription}@example.com`));
    const session = { ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: 0, paymentStatus: "no_payment_required", email: `${subscription}@example.com`, paymentIntent: null }),
      livemode: false, mode: "subscription", subscription, customer: `cus_${subscription}`, invoice: `in_first_${subscription}`, metadata: { ...started.session.params.metadata } };
    w.stripe.listedSessions.push(session as never);
    return { started, session };
  };
  const recover = (checkoutId: string) => w.admin(`/checkouts/${checkoutId}/recover`, {});
  const endsCancelled = async (subscription: string) => {
    const contract = await contractOf(subscription);
    assert.deepEqual([contract?.status, contract?.nextBillingAt ?? null], ["cancelled", null]);
    await invariantsHold();
  };

  // A database failure inside the recovery: nothing is kept (no order, no active contract), and the next recovery makes both, the contract cancelled.
  test("a recovery that fails part way keeps nothing, and the next one makes the signup with its cancellation", async () => {
    const subscription = "sub_recover_fail_once";
    const now = Math.floor(Date.now() / 1000);
    const { started } = await lostSignup(subscription);
    w.stripe.subscriptionObjects.set(subscription, providerSubscription(subscription, started.checkout.id, { status: "canceled", periodEnd: now + 11 * DAY, canceledAt: now - DAY }));
    // Fails the first update of a contract to cancelled, once, as a dropped connection at that moment would. A sequence counts the tries: a rollback
    // does not undo it.
    await w.t.pool.query(`create sequence if not exists base.test_fail_once;
      create or replace function base.test_fail_once() returns trigger language plpgsql as $$
      begin if new.status = 'cancelled' and nextval('base.test_fail_once') = 1 then raise exception 'injected failure'; end if; return new; end $$;
      drop trigger if exists test_fail_once on base.cm__subscription_contracts;
      create trigger test_fail_once before update on base.cm__subscription_contracts for each row execute function base.test_fail_once();`);
    try {
      const first = await recover(started.checkout.id);
      assert.ok(first.status >= 500, `the failed recovery answered ${first.status}`);
      assert.equal(await contractOf(subscription), undefined, "no contract kept");
      assert.deepEqual(await w.t.db.select({ id: orders.id }).from(orders).where(eq(orders.checkoutId, started.checkout.id)), [], "no order kept");
      const second = await recover(started.checkout.id);
      assert.equal(second.status, 201, await second.clone().text());
    } finally { await w.t.pool.query("drop trigger if exists test_fail_once on base.cm__subscription_contracts"); }
    await endsCancelled(subscription);
  });

  // The order was made (by the webhook) and Stripe's cancellation was lost: a recovery of the checkout finds its order and still applies Stripe's state.
  test("a recovery of a signup that has its order applies the subscription's cancellation", async () => {
    const subscription = "sub_recover_repair";
    const now = Math.floor(Date.now() / 1000);
    const { started, session } = await lostSignup(subscription);
    assert.equal((await post(at(stripeEvent("checkout.session.completed", session), now - 3 * DAY))).status, 200);
    assert.equal((await contractOf(subscription)).status, "active");
    w.stripe.subscriptionObjects.set(subscription, providerSubscription(subscription, started.checkout.id, { status: "canceled", periodEnd: now + 11 * DAY, canceledAt: now - DAY }));
    const res = await recover(started.checkout.id);
    assert.ok(res.status < 300, await res.clone().text());
    await endsCancelled(subscription);
  });

  // The race: the cancellation arrives before the contract exists (500, kept by Stripe), the recovery reads a trialing snapshot (Stripe's answer was
  // older), then the cancellation comes again. Older than the contract's last change, it still cancels: Stripe never reopens a cancelled subscription.
  test("a cancellation older than a recovered contract still cancels it", async () => {
    const subscription = "sub_recover_race";
    const now = Math.floor(Date.now() / 1000);
    const { started } = await lostSignup(subscription);
    const cancelled = providerSubscription(subscription, started.checkout.id, { status: "canceled", periodEnd: now + 11 * DAY, canceledAt: now - DAY });
    const cancellation = at(stripeEvent("customer.subscription.deleted", cancelled), now - DAY);
    assert.ok((await post(cancellation)).status >= 500, "no contract yet");
    w.stripe.subscriptionObjects.set(subscription, providerSubscription(subscription, started.checkout.id, { status: "trialing", periodEnd: now + 11 * DAY }));
    assert.equal((await recover(started.checkout.id)).status, 201);
    assert.equal((await contractOf(subscription)).status, "active");
    assert.equal((await post(cancellation)).status, 200);
    await endsCancelled(subscription);
  });

  // Gemini SUBREV5B P2 2: a weekly subscription (a 9.00 Tee, no trial) paid by a delayed method. Its completion arrived unpaid: a pending order and an
  // active contract. Stripe then took the payment and the subscription was cancelled, and both events were lost. One recovery pays the order and
  // ends the contract; a second one changes nothing.
  test("a recovery that settles a pending subscription order applies the subscription's cancellation with it", async () => {
    const subscription = "sub_recover_pending";
    const now = Math.floor(Date.now() / 1000);
    const tee = await addVariant(9930, "Tee", 900n, { ownProduct: true });
    const group = await w.admin("/selling-plan-groups", { name: "Weekly Tee", options: ["Delivery every"], productIds: [tee.productId],
      plans: [{ name: "Tee every week", options: ["1 week"], billing: { interval: "WEEK", intervalCount: 1 } }] });
    assert.equal(group.status, 201, await group.clone().text());
    const [plan] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Tee every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: tee, quantity: 1, plan: `gid://shopify/SellingPlan/${plan.legacyId}` }], `${subscription}@example.com`));
    const total = Number(started.checkout.totalMinor);
    const session = (paymentStatus: "paid" | "unpaid") => ({ ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: total,
      paymentStatus, email: `${subscription}@example.com`, paymentIntent: `pi_${subscription}` }),
      livemode: false, mode: "subscription", subscription, customer: `cus_${subscription}`, invoice: `in_first_${subscription}`, metadata: { ...started.session.params.metadata } });
    assert.equal((await post(at(stripeEvent("checkout.session.completed", session("unpaid")), now - 3 * DAY))).status, 200);
    assert.deepEqual([(await ordersOf((await contractOf(subscription)).id))[0].financialStatus, (await contractOf(subscription)).status], ["pending", "active"]);
    w.stripe.listedSessions.push(session("paid") as never);
    w.stripe.subscriptionObjects.set(subscription, providerSubscription(subscription, started.checkout.id, { status: "canceled", periodEnd: now + 4 * DAY, canceledAt: now - DAY }));
    const first = await recover(started.checkout.id);
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal(((await first.json()) as { outcome: string }).outcome, "settled");
    assert.equal((await ordersOf((await contractOf(subscription)).id))[0].financialStatus, "paid");
    await endsCancelled(subscription);
    const again = await recover(started.checkout.id);
    assert.equal(again.status, 200, await again.clone().text());
    assert.equal(((await again.json()) as { outcome: string }).outcome, "already_ordered");
    await endsCancelled(subscription);
  });

  // Opus R5 gate P3 3: a contract cancelled here (Stripe was told first) and a recovery whose read of the subscription is stale (trialing). The
  // recovery does not reopen it, as a stale webhook event does not.
  test("a recovery does not reopen a contract cancelled here on a stale read of the subscription", async () => {
    const subscription = "sub_recover_local_cancel";
    const now = Math.floor(Date.now() / 1000);
    const { started, session } = await lostSignup(subscription);
    assert.equal((await post(at(stripeEvent("checkout.session.completed", session), now - 3 * DAY))).status, 200);
    const cancel = await w.admin(`/subscription-contracts/${(await contractOf(subscription)).id}/cancel`, {});
    assert.ok(cancel.status < 300, await cancel.clone().text());
    w.stripe.subscriptionObjects.set(subscription, providerSubscription(subscription, started.checkout.id, { status: "trialing", periodEnd: now + 11 * DAY }));
    const res = await recover(started.checkout.id);
    assert.ok(res.status < 300, await res.clone().text());
    await endsCancelled(subscription);
  });

  /** A variant made for one test: on the trial's product (the plan's), or on a product of its own; shipped unless `digital`. */
  const addVariant = async (legacyId: number, title: string, priceMinor: bigint, opts: { ownProduct?: boolean; digital?: boolean } = {}) => {
    let productId = w.product.id;
    if (opts.ownProduct) {
      productId = randomUUIDv7();
      await w.t.db.insert(products).values({ orgId: w.shop.orgId, id: productId, legacyId: BigInt(legacyId), handle: `p-${legacyId}`, title });
    }
    const id = randomUUIDv7();
    await w.t.db.insert(variants).values({ orgId: w.shop.orgId, id, legacyId: BigInt(legacyId), productId, title, position: legacyId, priceMinor, currency: "CAD", requiresShipping: !opts.digital });
    await w.t.db.insert(inventoryLevels).values({ orgId: w.shop.orgId, variantId: id, locationId: w.shop.locationId, onHand: 10 });
    await w.t.db.insert(inventoryAdjustments).values({ orgId: w.shop.orgId, id: randomUUIDv7(), variantId: id, locationId: w.shop.locationId, onHandDelta: 10, reason: "seed" });
    return { gid: `gid://shopify/ProductVariant/${legacyId}`, productId };
  };
  const addCode = (code: string, values: Partial<typeof discountCodes.$inferInsert>) =>
    w.t.db.insert(discountCodes).values({ orgId: w.shop.orgId, id: randomUUIDv7(), code, kind: "percentage", percentOff: "10.00", ...values });
  const refundOf = async (orderId: string, body: object) => {
    const res = await w.admin(`/orders/${orderId}/refunds`, body);
    assert.equal(res.status, 201, await res.clone().text());
    return ((await res.json()) as { refund: { amountMinor: number } }).refund.amountMinor;
  };

  // Codex SUBREV3 P2 1: a 10.00 trial Tee, a 20.00 one-time Book and TEEONLY, 100% off the Tee's product only. The trial already makes the Tee free,
  // and the code does not apply to the Book: no coupon is sent, the Book is charged 20.00, and the code is credited nothing.
  test("a code restricted to the trial's product takes nothing off a one-time item of another product", async () => {
    const book = await addVariant(9911, "Book", 2000n, { ownProduct: true });
    await addCode("TEEONLY", { percentOff: "100.00", appliesTo: "products", productIds: [w.product.id] });
    const coupons = w.stripe.coupons.length;
    const { started, order, lines, codes } = await signUpWith("sub_teeonly", [{ variant: w.shop.B, quantity: 1, plan: trialPlan }, { variant: book, quantity: 1 }], "TEEONLY", 2000);
    assert.equal(w.stripe.coupons.length, coupons, "no coupon is sent");
    assert.equal(started.session.params.discounts, undefined);
    assert.deepEqual([order.totalMinor, order.holdReason], [2000n, null]);
    assert.deepEqual(lines.map((l) => [l.unitPriceMinor, l.discountMinor]).sort(), [[1000n, 1000n], [2000n, 0n]]);
    assert.deepEqual([codes.TEEONLY, codes["Free trial"]], [undefined, 1000n]);
    await invariantsHold();
  });

  // The same rule, when the code applies to one payable item and not to another: one Checkout coupon (amount_off) is spread by Stripe over every payable
  // line, so it cannot keep to the items the code covers. The checkout is refused before Stripe, with a message, rather than charge another item.
  test("a code that covers some of the payable items and not others is refused before Stripe", async () => {
    const book = await addVariant(9912, "Book two", 2000n, { ownProduct: true });
    await addCode("TEETEN", { appliesTo: "products", productIds: [w.product.id] });
    const { cart } = await writeCart(w.shop.ctx, { kind: "create", input: { buyerIdentity: { email: "teeten@example.com" }, discountCodes: ["TEETEN"],
      lines: [{ merchandiseId: w.shop.B.gid, quantity: 1, sellingPlanId: trialPlan }, { merchandiseId: w.shop.A.gid, quantity: 1 }, { merchandiseId: book.gid, quantity: 1 }] } });
    const sessions = w.stripe.sessions.size;
    const page = await w.app.request(`/checkout/${cart!.credentials.token}?key=${cart!.credentials.key}`);
    assert.equal(page.status, 409);
    assert.match(await page.text(), /TEETEN applies to some of the items/);
    assert.equal(w.stripe.sessions.size, sessions, "no session");
  });

  // Codex SUBREV4 P2 2: Stripe's receipt of the coupon (2.50 off the 20.00 item, 0.50 off the 5.00 shipping) cannot be read when the event arrives. A
  // fresh event is not consumed: no order, no 2xx, and Stripe sends it again; once the read works the order holds Stripe's split. An event that keeps
  // failing past the retry window (a day) makes the order on the documented split (2.40 and 0.60), held for a person to check.
  // Gemini SUBREV5B P2 1: a shop whose Stripe key is absent cannot read the receipt either, and is held to the same rule.
  for (const [late, keyless] of [[false, false], [true, false], [false, true], [true, true]] as const) {
    test(`a failed read of Stripe's coupon receipt${keyless ? " (no Stripe client)" : ""} ${late ? "past the retry window makes the order on the documented split, held" : "is retried, and the order holds Stripe's split"}`, async () => {
      const subscription = `sub_receipt_${late ? "late" : "retry"}${keyless ? "_keyless" : ""}`;
      const digital = await addVariant((late ? 9921 : 9920) + (keyless ? 2 : 0), `Digital ${subscription}`, 1000n, { digital: true });
      await addCode(subscription.toUpperCase(), {});
      const { cart } = await writeCart(w.shop.ctx, { kind: "create", input: { buyerIdentity: { email: `${subscription}@example.com` }, discountCodes: [subscription.toUpperCase()],
        lines: [{ merchandiseId: digital.gid, quantity: 1, sellingPlanId: trialPlan }, { merchandiseId: w.shop.A.gid, quantity: 1 }] } });
      const started = await startCheckout(w, { token: cart!.credentials.token, key: cart!.credentials.key, id: cart!.cart.id });
      const receipt = paidReceipt(started.session.params.line_items ?? [], (item) => (item.recurring ? 0 : item.unitAmount === 2000 ? 250 : item.unitAmount === 500 ? 50 : 0));
      const session = { ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: 2200, email: `${subscription}@example.com`, paymentIntent: `pi_${subscription}` }),
        mode: "subscription", subscription, customer: `cus_${subscription}`, invoice: `in_first_${subscription}`, metadata: { ...started.session.params.metadata },
        total_details: { amount_discount: 300, amount_shipping: 0, amount_tax: 0 } };
      const event = at(stripeEvent("checkout.session.completed", session), late ? Math.floor(Date.now() / 1000) - 2 * DAY : T0);
      w.stripe.failLineItems = !keyless;
      try {
        const first = keyless
          ? await deliver(await createApp(w.t.db, fakeDeps(w.stripe, { stripe: undefined }), { admin: {}, outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}) }), w.shop.orgId, event)
          : await post(event);
        if (!late) {
          assert.ok(first.status >= 300, `a fresh event whose receipt could not be read answered ${first.status}`);
          assert.equal(await contractOf(subscription), undefined, "no order, no contract");
          w.stripe.failLineItems = false;
          w.stripe.sessionLineItems.set(started.sessionId, receipt);
          assert.equal((await post(event)).status, 200);
        } else assert.equal(first.status, 200);
      } finally { w.stripe.failLineItems = false; }
      const [order] = await ordersOf((await contractOf(subscription)).id);
      const item = (await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id))).find((l) => l.unitPriceMinor === 2000n)!;
      assert.deepEqual([order.totalMinor, item.discountMinor, order.shippingMinor], late ? [2200n, 240n, 440n] : [2200n, 250n, 450n]);
      if (late) assert.match(order.holdReason ?? "", /receipt of the coupon could not be read/);
      else assert.equal(order.holdReason, null);
      await invariantsHold();
    });
  }

  // Codex SUBREV4 P2 1: CENT, 0.01 off and for every product, on a 10.00 digital trial, a 10.00 Card and a 20.00 Book (all digital: no shipping). The cart
  // puts the cent on one line, the trial's or the Book's by line order, but the code applies to every line: the checkout sends a 0.01 coupon and the
  // shopper pays 29.99, in either order. A code for the Book alone (BOOKCENT) is still refused: it does not apply to the Card.
  test("a one-cent code that applies to every line is sent whichever line the cart put the cent on", async () => {
    const trial = await addVariant(9917, "Digital trial", 1000n, { digital: true });
    const card = await addVariant(9918, "Card", 1000n, { ownProduct: true, digital: true });
    const book = await addVariant(9919, "Book four", 2000n, { ownProduct: true, digital: true });
    await addCode("CENT", { kind: "fixed_amount", percentOff: null, amountOffMinor: 1n, currency: "CAD" });
    for (const [n, lines] of [[1, [{ variant: trial, quantity: 1, plan: trialPlan }, { variant: card, quantity: 1 }, { variant: book, quantity: 1 }]],
      [2, [{ variant: book, quantity: 1 }, { variant: card, quantity: 1 }, { variant: trial, quantity: 1, plan: trialPlan }]]] as const) {
      const { order } = await signUpWith(`sub_cent_${n}`, [...lines], "CENT", 2999);
      assert.equal(w.stripe.coupons.at(-1)?.amount_off, 1, `order ${n}: the coupon Checkout sends`);
      assert.deepEqual([order.totalMinor, order.holdReason], [2999n, null], `order ${n}`);
    }
    const [bookRow] = await w.t.db.select().from(variants).where(eq(variants.legacyId, 9919n));
    await addCode("BOOKCENT", { kind: "fixed_amount", percentOff: null, amountOffMinor: 1n, currency: "CAD", appliesTo: "products", productIds: [bookRow.productId] });
    const { cart } = await writeCart(w.shop.ctx, { kind: "create", input: { buyerIdentity: { email: "bookcent@example.com" }, discountCodes: ["BOOKCENT"],
      lines: [{ merchandiseId: trial.gid, quantity: 1, sellingPlanId: trialPlan }, { merchandiseId: card.gid, quantity: 1 }, { merchandiseId: book.gid, quantity: 1 }] } });
    const page = await w.app.request(`/checkout/${cart!.credentials.token}?key=${cart!.credentials.key}`);
    assert.equal(page.status, 409);
    assert.match(await page.text(), /BOOKCENT applies to some of the items/);
    await invariantsHold();
  });

  // An AUTOMATIC discount on some payable lines (10% on the Book, beside a Pen and a trial Tee). The shopper cannot
  // remove it, so it is not refused: the 2.00 coupon goes to Stripe, which spreads it over the payable lines. The shopper pays what the cart quoted
  // (28.00), the order holds Stripe's split (here the documented one, 1.34 and 0.66), and the discount is credited its 2.00.
  test("an automatic discount on some of the payable items is spread over them, and the shopper pays what the cart quoted", async () => {
    const book = await addVariant(9914, "Book three", 2000n, { ownProduct: true });
    const pen = await addVariant(9915, "Pen", 1000n, { ownProduct: true });
    const [bookVariant] = await w.t.db.select().from(variants).where(eq(variants.legacyId, 9914n));
    await w.t.db.insert(discountCodes).values({ orgId: w.shop.orgId, id: randomUUIDv7(), code: null, method: "automatic", title: "Books ten", kind: "percentage", percentOff: "10.00",
      appliesTo: "products", productIds: [bookVariant.productId] });
    const { order, lines, codes } = await signUpWith("sub_auto_books", [{ variant: w.shop.B, quantity: 1, plan: trialPlan }, { variant: book, quantity: 1 }, { variant: pen, quantity: 1 }], null, 2800);
    assert.equal(w.stripe.coupons.at(-1)?.amount_off, 200, "the coupon Checkout sends");
    assert.deepEqual([order.totalMinor, order.holdReason], [2800n, null]);
    assert.deepEqual([lines.find((l) => l.unitPriceMinor === 2000n)!.discountMinor, lines.find((l) => l.unitPriceMinor === 1000n && l.discountMinor !== 1000n)!.discountMinor], [134n, 66n]);
    assert.equal(codes["Books ten"], 200n);
    await invariantsHold();
  });

  // Codex SUBREV3 P2 2: a 10.00 digital trial line, a 20.00 shipped Book and 5.00 shipping charged once, with SAVE10 (a 3.00 coupon). Stripe spreads the
  // coupon over every payable line of the first invoice, shipping included: 2.40 off the Book, 0.60 off the shipping. Each refunds what it was paid.
  test("a coupon is spread over the one-time shipping too, and the shipping refund is what the shipping was paid", async () => {
    const digital = await addVariant(9913, "Digital", 1000n, { digital: true });
    await addCode("TENSHIP", {});
    const { started, order, lines, codes } = await signUpWith("sub_shipcoupon", [{ variant: digital, quantity: 1, plan: trialPlan }, { variant: w.shop.A, quantity: 1 }], "TENSHIP", 2200);
    assert.equal(w.stripe.coupons.at(-1)?.amount_off, 300, "the coupon Checkout sends");
    assert.equal((started.session.params.line_items ?? []).filter((i) => !i.price_data?.product_data?.metadata).length, 1, "shipping is a one-time line");
    assert.deepEqual([order.totalMinor, order.shippingMinor, order.holdReason], [2200n, 440n, null]);
    const bookLine = lines.find((l) => l.unitPriceMinor === 2000n)!;
    assert.equal(bookLine.discountMinor, 240n);
    // What came off the shipping is in the shipping (440), as a shipping discount is: the code's row holds what it took off the items.
    assert.equal(codes.TENSHIP, 240n);
    const suggested = await (await w.admin(`/orders/${order.id}/refunds/suggest`, { refundLineItems: [{ lineItemId: bookLine.id, quantity: 1 }] })).json();
    assert.equal(suggested.suggestedRefund.amountMinor, "1760", JSON.stringify(suggested.suggestedRefund));
    assert.equal(await refundOf(order.id, { shipping: { fullRefund: true } }), 440);
    await invariantsHold();
  });

  // A receipt that does not add up to the coupon (4.00 of a 5.00 coupon) is not Stripe's split of it: the order falls back
  // to the documented split, 1.66 and 3.34.
  test("a receipt that does not add up to the coupon is not used: the order takes the documented split", async () => {
    await addCode("FIVEBAD", { kind: "fixed_amount", percentOff: null, amountOffMinor: 500n, currency: "CAD" });
    const { order, lines } = await signUpWith("sub_receipt_bad", [{ variant: w.shop.B, quantity: 1, plan: trialPlan }, { variant: w.shop.B, quantity: 1, label: "one" }, { variant: w.shop.A, quantity: 1 }],
      "FIVEBAD", 2500, (item) => (item.recurring ? 0 : item.unitAmount === 1000 ? 100 : 300));
    const ten = lines.find((l) => l.unitPriceMinor === 1000n && l.discountMinor !== 1000n)!;
    const twenty = lines.find((l) => l.unitPriceMinor === 2000n)!;
    assert.deepEqual([order.totalMinor, ten.discountMinor, twenty.discountMinor], [2500n, 166n, 334n]);
    await invariantsHold();
  });

  // The shipping's part of Stripe's receipt is the shipping's: 2.50 off the 20.00 item and 0.50 off the 5.00 shipping (the model would give 2.40 and 0.60).
  test("the shipping keeps the part of the coupon Stripe's receipt put on it", async () => {
    const digital = await addVariant(9916, "Digital two", 1000n, { digital: true });
    await addCode("TENSHIPR", {});
    const { order, lines, codes } = await signUpWith("sub_shipreceipt", [{ variant: digital, quantity: 1, plan: trialPlan }, { variant: w.shop.A, quantity: 1 }], "TENSHIPR", 2200,
      (item) => (item.recurring ? 0 : item.unitAmount === 2000 ? 250 : item.unitAmount === 500 ? 50 : 0));
    assert.deepEqual([order.totalMinor, order.shippingMinor, lines.find((l) => l.unitPriceMinor === 2000n)!.discountMinor, codes.TENSHIPR], [2200n, 450n, 250n, 250n]);
    assert.equal(await refundOf(order.id, { shipping: { fullRefund: true } }), 450);
    await invariantsHold();
  });

  // A recovery that cannot read the session's subscription from Stripe makes nothing: 502, no order, no contract.
  test("a recovery that cannot read the provider's subscription makes nothing", async () => {
    const subscription = "sub_late_unreadable";
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: trialPlan }], `${subscription}@example.com`));
    w.stripe.listedSessions.push({ ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: 0, paymentStatus: "no_payment_required", email: `${subscription}@example.com`, paymentIntent: null }),
      livemode: false, mode: "subscription", subscription, customer: `cus_${subscription}`, invoice: `in_first_${subscription}`, metadata: { ...started.session.params.metadata } } as never);
    const res = await w.admin(`/checkouts/${started.checkout.id}/recover`, {});
    assert.equal(res.status, 502, await res.clone().text());
    assert.equal(await contractOf(subscription), undefined);
    assert.deepEqual(await w.t.db.select({ id: orders.id }).from(orders).where(eq(orders.checkoutId, started.checkout.id)), []);
  });

  // Codex SUBREV3 P2 3: a 10.00 trial line and 10.00 and 20.00 one-time lines with a 5.00 code. Stripe's receipt splits the coupon 1.66 and 3.34 (its own
  // documented 10/20 example); the order keeps the amounts Stripe put on its line items, so the 20.00 line refunds 16.66.
  for (const [name, receipt] of [["Stripe's documented split", [0, 166, 334]], ["a split the order could not compute itself", [0, 167, 333]]] as const) {
    test(`an order takes each payable line's coupon from Stripe's receipt: ${name}`, async () => {
      const subscription = `sub_receipt_${receipt[1]}`;
      await addCode(`FIVE${receipt[1]}`, { kind: "fixed_amount", percentOff: null, amountOffMinor: 500n, currency: "CAD" });
      const { order, lines } = await signUpWith(subscription, [{ variant: w.shop.B, quantity: 1, plan: trialPlan }, { variant: w.shop.B, quantity: 1, label: "one" }, { variant: w.shop.A, quantity: 1 }],
        `FIVE${receipt[1]}`, 2500, (item) => (item.recurring ? 0 : item.unitAmount === 1000 ? receipt[1] : receipt[2]));
      assert.equal(w.stripe.coupons.at(-1)?.amount_off, 500);
      assert.deepEqual([order.totalMinor, order.holdReason], [2500n, null]);
      const ten = lines.find((l) => l.unitPriceMinor === 1000n && l.discountMinor !== 1000n)!;
      const twenty = lines.find((l) => l.unitPriceMinor === 2000n)!;
      assert.deepEqual([ten.discountMinor, twenty.discountMinor], [BigInt(receipt[1]), BigInt(receipt[2])]);
      assert.equal(await refundOf(order.id, { refundLineItems: [{ lineItemId: twenty.id, quantity: 1, restockType: "NO_RESTOCK" }] }), 2000 - receipt[2]);
      await invariantsHold();
    });
  }
});
