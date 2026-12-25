// Pre-orders and try-before-you-buy (db/0895): selling plans whose checkout charges a deposit and whose remaining balance is collected later, off
// session with the card the checkout saved, or by a hosted payment link when the card needs the buyer or is declined.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { deliver, sessionObject, stripeEvent } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { fulfillmentHolds, fulfillmentOrders, orderPaymentSchedules, orders, outbox, paymentTransactions } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { ADMIN_TOKEN, GROUP_BODY, planCart, startCheckout, world } from "./test-support.ts";
import type { Json, World } from "./test-support.ts";

const RELEASE = "2027-03-01T00:00:00.000Z";

describe("pre-orders and try-before-you-buy", () => {
  let w: World;
  let restoreLog: () => void;
  let preorder: Json;
  let trial: Json;
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("preorder-deposits");
  });
  after(async () => {
    restoreLog();
    await w.t.drop();
  });

  const gql = async (query: string, variables: Json = {}) => {
    const res = await w.app.request("/admin/api/2026-10/graphql.json", {
      method: "POST", headers: { "content-type": "application/json", "x-shopify-access-token": ADMIN_TOKEN }, body: JSON.stringify({ query, variables }),
    });
    const body = (await res.json()) as { data?: any; errors?: unknown[] };
    assert.equal(body.errors, undefined, JSON.stringify(body.errors));
    return body.data;
  };
  const invariantsHold = async () => {
    const violations = await checkInvariants(w.t.pool);
    assert.deepEqual(violations, [], formatViolations(violations));
  };

  describe("plans", () => {
    test("REST creates a PRE_ORDER plan with a 25% deposit and an exact release date", async () => {
      const res = await w.admin("/selling-plan-groups", {
        name: "Pre-order", options: ["Release"], productIds: [w.product.id],
        plans: [{
          name: "Ships in March", category: "PRE_ORDER", options: ["March"],
          billing: { checkoutCharge: { type: "PERCENTAGE", value: 2500 }, remainingBalanceChargeTrigger: "EXACT_TIME", remainingBalanceChargeExactTime: RELEASE },
          delivery: { fulfillmentTrigger: "EXACT_TIME", fulfillmentExactTime: RELEASE },
        }],
      });
      assert.equal(res.status, 201, await res.clone().text());
      preorder = await res.json() as Json;
      const [plan] = preorder.plans;
      assert.equal(plan.category, "PRE_ORDER");
      assert.deepEqual(plan.billing, { checkoutCharge: { type: "PERCENTAGE", value: 2500 }, remainingBalanceChargeTrigger: "EXACT_TIME", remainingBalanceChargeExactTime: RELEASE, remainingBalanceChargeAfterDays: null });
      assert.deepEqual(plan.delivery, { fulfillmentTrigger: "EXACT_TIME", fulfillmentExactTime: RELEASE });
      assert.equal(plan.trialDays, 0);
    });

    test("REST refuses terms that do not fit together", async () => {
      const bad = (billing: Json, delivery: Json = { fulfillmentTrigger: "ASAP" }) => w.admin("/selling-plan-groups", {
        name: "Bad", options: ["x"], plans: [{ name: "x", category: "PRE_ORDER", options: ["x"], billing, delivery }],
      });
      assert.equal((await bad({ checkoutCharge: { type: "PERCENTAGE", value: 2500 }, remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE" })).status, 400);
      assert.equal((await bad({ checkoutCharge: { type: "PERCENTAGE", value: 10001 }, remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE" })).status, 400);
      assert.equal((await bad({ checkoutCharge: { type: "PRICE", value: 0 }, remainingBalanceChargeTrigger: "EXACT_TIME" })).status, 400);
      assert.equal((await bad({ checkoutCharge: { type: "PRICE", value: 0 }, remainingBalanceChargeTrigger: "TIME_AFTER_CHECKOUT", remainingBalanceChargeAfterDays: 0 })).status, 400);
      assert.equal((await bad({ checkoutCharge: { type: "PERCENTAGE", value: 2500 }, remainingBalanceChargeTrigger: "TIME_AFTER_CHECKOUT", remainingBalanceChargeAfterDays: 7 }, { fulfillmentTrigger: "EXACT_TIME" })).status, 400);
      const trialDays = await w.admin("/selling-plan-groups", { name: "Bad", options: ["x"], plans: [{ name: "x", category: "TRY_BEFORE_YOU_BUY", options: ["x"], trialDays: 7,
        billing: { checkoutCharge: { type: "PRICE", value: 0 }, remainingBalanceChargeTrigger: "TIME_AFTER_CHECKOUT", remainingBalanceChargeAfterDays: 14 }, delivery: { fulfillmentTrigger: "ASAP" } }] });
      assert.equal(trialDays.status, 400);
    });

    test("Admin GraphQL creates a TRY_BEFORE_YOU_BUY plan: no deposit, the balance 14 days after checkout", async () => {
      const data = await gql(`mutation($input: SellingPlanGroupInput!, $resources: SellingPlanGroupResourceInput) {
        sellingPlanGroupCreate(input: $input, resources: $resources) { userErrors { field message code }
          sellingPlanGroup { id sellingPlans(first: 5) { nodes { id name category
            billingPolicy { __typename ... on SellingPlanFixedBillingPolicy { remainingBalanceChargeTrigger remainingBalanceChargeExactTime remainingBalanceChargeTimeAfterCheckout
              checkoutCharge { type value { __typename ... on MoneyV2 { amount currencyCode } ... on SellingPlanCheckoutChargePercentageValue { percentage } } } } }
            deliveryPolicy { __typename ... on SellingPlanFixedDeliveryPolicy { fulfillmentTrigger fulfillmentExactTime intent preAnchorBehavior cutoff anchors { day } } } } } } } }`, {
        input: { name: "Try it first", options: ["Trial"], sellingPlansToCreate: [{
          name: "Try for 14 days", category: "TRY_BEFORE_YOU_BUY", options: ["14 days"],
          billingPolicy: { fixed: { checkoutCharge: { type: "PRICE", value: { fixedValue: "0" } }, remainingBalanceChargeTrigger: "TIME_AFTER_CHECKOUT", remainingBalanceChargeTimeAfterCheckout: "P14D" } },
          deliveryPolicy: { fixed: { fulfillmentTrigger: "ASAP" } },
        }] },
        resources: { productVariantIds: [w.shop.B.gid] },
      });
      const made = data.sellingPlanGroupCreate;
      assert.deepEqual(made.userErrors, []);
      const [plan] = made.sellingPlanGroup.sellingPlans.nodes;
      assert.equal(plan.category, "TRY_BEFORE_YOU_BUY");
      assert.deepEqual(plan.billingPolicy, {
        __typename: "SellingPlanFixedBillingPolicy", remainingBalanceChargeTrigger: "TIME_AFTER_CHECKOUT", remainingBalanceChargeExactTime: null,
        remainingBalanceChargeTimeAfterCheckout: "P14D", checkoutCharge: { type: "PRICE", value: { __typename: "MoneyV2", amount: "0.0", currencyCode: "CAD" } },
      });
      assert.deepEqual(plan.deliveryPolicy, { __typename: "SellingPlanFixedDeliveryPolicy", fulfillmentTrigger: "ASAP", fulfillmentExactTime: null, intent: "FULFILLMENT_BEGIN", preAnchorBehavior: "ASAP", cutoff: null, anchors: [] });
      const listed = await (await w.admin("/selling-plan-groups", {}, "GET")).json() as Json;
      trial = listed.groups.find((g: Json) => g.name === "Try it first");
      assert.deepEqual(trial.plans[0].billing, { checkoutCharge: { type: "PRICE", value: 0 }, remainingBalanceChargeTrigger: "TIME_AFTER_CHECKOUT", remainingBalanceChargeExactTime: null, remainingBalanceChargeAfterDays: 14 });
    });

    test("Admin GraphQL reads the REST pre-order with its percentage deposit", async () => {
      const data = await gql(`query($id: ID!) { sellingPlanGroup(id: $id) { sellingPlans(first: 5) { nodes { category
        billingPolicy { ... on SellingPlanFixedBillingPolicy { remainingBalanceChargeTrigger remainingBalanceChargeExactTime checkoutCharge { type value { ... on SellingPlanCheckoutChargePercentageValue { percentage } } } } }
        deliveryPolicy { ... on SellingPlanFixedDeliveryPolicy { fulfillmentTrigger fulfillmentExactTime } } } } } }`, { id: preorder.gid });
      const [plan] = data.sellingPlanGroup.sellingPlans.nodes;
      assert.deepEqual(plan, {
        category: "PRE_ORDER",
        billingPolicy: { remainingBalanceChargeTrigger: "EXACT_TIME", remainingBalanceChargeExactTime: "2027-03-01T00:00:00Z", checkoutCharge: { type: "PERCENTAGE", value: { percentage: 25 } } },
        deliveryPolicy: { fulfillmentTrigger: "EXACT_TIME", fulfillmentExactTime: "2027-03-01T00:00:00Z" },
      });
    });

    test("the Storefront API quotes what checkout charges and what is left", async () => {
      const { json } = await w.storefront(`{ product(handle: "tee") { variants(first: 5) { nodes { title sellingPlanAllocations(first: 5) { nodes {
        sellingPlan { name recurringDeliveries billingPolicy { __typename } deliveryPolicy { __typename }
          checkoutCharge { type value { __typename ... on SellingPlanCheckoutChargePercentageValue { percentage } ... on MoneyV2 { amount } } } }
        checkoutChargeAmount { amount } remainingBalanceChargeAmount { amount } } } } } } }`);
      assert.equal(json.errors, undefined, JSON.stringify(json.errors));
      const byTitle = Object.fromEntries(json.data.product.variants.nodes.map((v: Json) => [v.title, v.sellingPlanAllocations.nodes]));
      // Small costs 20.00: the pre-order charges 5.00 now and 15.00 at release.
      const [small] = byTitle.Small;
      assert.deepEqual(small, {
        sellingPlan: { name: "Ships in March", recurringDeliveries: false, billingPolicy: null, deliveryPolicy: null,
          checkoutCharge: { type: "PERCENTAGE", value: { __typename: "SellingPlanCheckoutChargePercentageValue", percentage: 25 } } },
        checkoutChargeAmount: { amount: "5.0" }, remainingBalanceChargeAmount: { amount: "15.0" },
      });
      // Large costs 10.00 and is also on the trial: nothing now, all of it after the trial.
      const large = byTitle.Large.find((a: Json) => a.sellingPlan.name === "Try for 14 days");
      assert.deepEqual([large.sellingPlan.checkoutCharge, large.checkoutChargeAmount.amount, large.remainingBalanceChargeAmount.amount],
        [{ type: "PRICE", value: { __typename: "MoneyV2", amount: "0.0" } }, "0.0", "10.0"]);
    });
  });

  describe("checkout", () => {
    const planGid = (group: Json) => group.plans[0].gid as string;
    let orderId: string;

    test("a cart with a subscription and a pre-order is refused: they are bought separately", async () => {
      const sub = await (await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).json() as Json;
      const cart = await planCart(w.shop, [{ variant: w.shop.A, quantity: 1, plan: planGid(preorder) }, { variant: w.shop.B, quantity: 1, plan: sub.plans[0].gid }]);
      const res = await withOrg(w.shop.orgId, () => w.app.request(`/checkout/${cart.token}?key=${cart.key}`));
      assert.equal(res.status, 409);
      assert.match(await res.text(), /bought separately/);
    });

    test("checkout charges the deposit only, saves the card, and the order waits for its balance", async () => {
      // Two Small at 20.00 on the pre-order: 10.00 now (25%), 30.00 at release; shipping (5.00) is charged now.
      const cart = await planCart(w.shop, [{ variant: w.shop.A, quantity: 2, plan: planGid(preorder) }]);
      const page = await withOrg(w.shop.orgId, () => w.app.request(`/checkout/${cart.token}?key=${cart.key}`));
      const html = await page.text();
      assert.equal(page.status, 200, html.slice(0, 300));
      assert.match(html, /Due today/);
      assert.match(html, /Remaining balance/);
      const started = await startCheckout(w, cart);
      assert.equal(started.checkout.mode, "payment");
      assert.equal(started.checkout.totalMinor, 4500n);
      const params = started.session.params;
      assert.equal(params.mode, "payment");
      assert.equal(params.customer_creation, "always");
      assert.equal(params.payment_intent_data?.setup_future_usage, "off_session");
      assert.deepEqual(params.line_items?.map((l) => [l.quantity, l.price_data?.unit_amount]), [[1, 1000]]);
      w.stripe.savedPaymentMethods.set("pi_test_deposit", { customer: "cus_test_deposit", payment_method: "pm_test_deposit" });
      const res = await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
        ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: 1500, paymentIntent: "pi_test_deposit", shipping: { amount: 500 } }),
        customer: "cus_test_deposit",
      }));
      assert.equal(res.status, 200, await res.text());
      const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, started.checkout.id)));
      orderId = order.id;
      assert.deepEqual([order.financialStatus, order.totalMinor, order.holdReason], ["partially_paid", 4500n, null]);
      const schedules = await w.t.db.select().from(orderPaymentSchedules).where(eq(orderPaymentSchedules.orderId, order.id));
      assert.deepEqual(schedules.map((s) => [s.amountMinor, s.status, s.dueAt?.toISOString(), s.nextAttemptAt?.toISOString(), s.stripeCustomerId, s.currency]),
        [[3000n, "pending", RELEASE, RELEASE, "cus_test_deposit", "CAD"]]);
      const fos = await w.t.db.select().from(fulfillmentOrders).where(eq(fulfillmentOrders.orderId, order.id));
      assert.deepEqual(fos.map((f) => [f.status, f.fulfillAt?.toISOString()]), [["scheduled", RELEASE]]);
      const topics = (await w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId))).filter((e) => (e.payload as Json)?.id === Number(order.legacyId) || (e.payload as Json)?.admin_graphql_api_id?.endsWith(`/${order.legacyId}`)).map((e) => e.topic);
      assert.ok(topics.includes("orders/create"), topics.join());
      assert.ok(!topics.includes("orders/paid"), topics.join());
      const sales = await w.t.db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, order.id));
      assert.deepEqual(sales.map((t) => [t.kind, t.amountMinor]), [["sale", 1500n]]);
      await invariantsHold();
    });

    test("try before you buy: nothing for the item now (shipping only), the price 14 days after the order, shipped at once", async () => {
      const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 1, plan: trial.plans[0].gid }], "trial@example.com");
      const started = await startCheckout(w, cart);
      assert.deepEqual(started.session.params.line_items?.map((l) => [l.quantity, l.price_data?.unit_amount]), [[1, 0]]);
      w.stripe.savedPaymentMethods.set("pi_test_trial", { customer: "cus_test_trial", payment_method: "pm_test_trial" });
      const res = await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
        ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: 500, paymentIntent: "pi_test_trial", shipping: { amount: 500 }, email: "trial@example.com" }),
        customer: "cus_test_trial",
      }));
      assert.equal(res.status, 200, await res.text());
      const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, started.checkout.id)));
      assert.deepEqual([order!.financialStatus, order!.capturedMinor, order!.totalMinor], ["partially_paid", 500n, 1500n]);
      const [schedule] = await w.t.db.select().from(orderPaymentSchedules).where(eq(orderPaymentSchedules.orderId, order!.id));
      assert.deepEqual([schedule!.amountMinor, schedule!.dueAt?.getTime()], [1000n, order!.createdAt.getTime() + 14 * 86_400_000]);
      const fos = await w.t.db.select().from(fulfillmentOrders).where(eq(fulfillmentOrders.orderId, order!.id));
      assert.deepEqual(fos.map((f) => [f.status, f.fulfillAt]), [["open", null]]);
      assert.deepEqual(await w.t.db.select().from(fulfillmentHolds).where(eq(fulfillmentHolds.orderId, order!.id)), []);
      await invariantsHold();
    });
  });

  describe("the remaining balance", () => {
    const deps = () => ({ stripe: w.stripe, pay: { storefrontUrl: "http://store.test", tag: { env: "test", host: "127.0.0.1" } } });
    const scheduleOf = async (id: string) => (await w.t.db.select().from(orderPaymentSchedules).where(eq(orderPaymentSchedules.orderId, id)))[0]!;
    const orderOf = async (id: string) => (await w.t.db.select().from(orders).where(eq(orders.id, id)))[0]!;
    const salesOf = async (id: string) => (await w.t.db.select().from(paymentTransactions).where(eq(paymentTransactions.orderId, id))).map((t) => [t.kind, t.status, t.amountMinor]);
    const chargesOf = (scheduleId: string) => w.stripe.exchangePaymentIntentCalls.filter((c) => (c.params.metadata as Json)?.order_payment_schedule_id === scheduleId);
    const collect = (id: string, key: string, body: Json = {}) => withOrg(w.shop.orgId, () => w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${id}/collect-balance`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body),
    }));
    let placed = 0;
    /** A checkout of two Small on the pre-order, paid: 10.00 deposit and 5.00 shipping now, 30.00 later. */
    const placePreorder = async () => {
      placed += 1;
      const cart = await planCart(w.shop, [{ variant: w.shop.A, quantity: 2, plan: preorder.plans[0].gid }], `pre${placed}@example.com`);
      const started = await startCheckout(w, cart);
      const pi = `pi_test_deposit_${placed}`;
      w.stripe.savedPaymentMethods.set(pi, { customer: `cus_test_${placed}`, payment_method: `pm_test_${placed}` });
      const res = await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
        ...sessionObject({ checkoutId: started.checkout.id, orgId: w.shop.orgId, sessionId: started.sessionId, amountTotal: 1500, paymentIntent: pi, shipping: { amount: 500 }, email: `pre${placed}@example.com` }),
        customer: `cus_test_${placed}`,
      }));
      assert.equal(res.status, 200, await res.text());
      const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.checkoutId, started.checkout.id)));
      assert.equal(order!.financialStatus, "partially_paid");
      return order!;
    };

    test("the due sweep charges the balance once with the saved card: the order is paid and orders/paid is queued", async () => {
      const { runDuePaymentSchedules } = await import("../orders/deferred-balance.ts");
      const [order] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.providerPaymentId, "pi_test_deposit")));
      const schedule = await scheduleOf(order!.id);
      // Not due yet: nothing is charged.
      assert.deepEqual(await runDuePaymentSchedules(w.t.db, deps(), w.shop.orgId, new Date("2027-02-28T00:00:00Z")), { attempted: 0, failed: 0 });
      const due = new Date("2027-03-02T00:00:00Z");
      // Due: the pre-order (at its release) and the trial (14 days after its order) are each charged.
      assert.deepEqual(await runDuePaymentSchedules(w.t.db, deps(), w.shop.orgId, due), { attempted: 2, failed: 0 });
      assert.deepEqual(await runDuePaymentSchedules(w.t.db, deps(), w.shop.orgId, due), { attempted: 0, failed: 0 });
      const charges = chargesOf(schedule.id);
      assert.equal(charges.length, 1);
      assert.equal(charges[0]!.key, `bal:${w.shop.orgId}:${schedule.id}:1`);
      assert.deepEqual([charges[0]!.params.amount, charges[0]!.params.customer, charges[0]!.params.payment_method, charges[0]!.params.off_session, charges[0]!.params.confirm],
        [3000, "cus_test_deposit", "pm_test_deposit", true, true]);
      const after = await orderOf(order!.id);
      assert.deepEqual([after.financialStatus, after.capturedMinor], ["paid", 4500n]);
      const paid = await scheduleOf(order!.id);
      assert.deepEqual([paid.status, paid.attemptCount, paid.stripePaymentMethodId, paid.paymentIntentId], ["paid", 0, "pm_test_deposit", charges[0]!.id]);
      assert.deepEqual(await salesOf(order!.id), [["sale", "succeeded", 1500n], ["sale", "succeeded", 3000n]]);
      const topics = (await w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId))).filter((e) => String((e.payload as Json).admin_graphql_api_id ?? "").endsWith(`/${after.legacyId}`)).map((e) => e.topic);
      assert.equal(topics.filter((t) => t === "orders/paid").length, 1, topics.join());
      assert.ok(topics.includes("orders/updated"), topics.join());
      await invariantsHold();
    });

    test("a person collects the balance through the governed route; the same Idempotency-Key replays it and charges once", async () => {
      const order = await placePreorder();
      const schedules = await (await withOrg(w.shop.orgId, () => w.admin(`/orders/${order.id}/payment-schedules`, {}, "GET"))).json() as Json;
      assert.deepEqual([schedules.remainingBalanceMinor, schedules.schedules.length, schedules.schedules[0].status], ["3000", 1, "pending"]);
      const first = await collect(order.id, "collect-balance-1");
      const body = await first.json() as Json;
      assert.equal(first.status, 200, JSON.stringify(body));
      assert.deepEqual([body.outcome, body.order.financialStatus, body.schedule.status, body.paymentUrl], ["paid", "paid", "paid", null]);
      const again = await collect(order.id, "collect-balance-1");
      assert.equal(again.status, 200);
      assert.deepEqual((await again.json() as Json).outcome, "paid");
      assert.equal(chargesOf(schedules.schedules[0].id).length, 1);
      assert.equal((await collect(order.id, "collect-balance-2")).status, 409);
      assert.deepEqual(await salesOf(order.id), [["sale", "succeeded", 1500n], ["sale", "succeeded", 3000n]]);
      await invariantsHold();
    });

    test("a card that needs the buyer, or is declined, leaves a payment link and charges nothing; the link's payment pays the order", async () => {
      const order = await placePreorder();
      const scheduleId = (await scheduleOf(order.id)).id;
      w.stripe.failPaymentIntent = true;
      const sca = await (await collect(order.id, "collect-sca")).json() as Json;
      w.stripe.failPaymentIntent = false;
      assert.equal(sca.outcome, "requires_action");
      assert.match(sca.paymentUrl, /^https:\/\/checkout\.stripe\.test\//);
      let row = await scheduleOf(order.id);
      assert.deepEqual([row.status, row.attemptCount, row.paymentUrl], ["pending", 1, sca.paymentUrl]);
      assert.match(row.lastError ?? "", /authentication/);
      w.stripe.declinePaymentIntent = "insufficient_funds";
      const declined = await (await collect(order.id, "collect-declined")).json() as Json;
      w.stripe.declinePaymentIntent = null;
      assert.equal(declined.outcome, "declined");
      row = await scheduleOf(order.id);
      assert.deepEqual([row.status, row.attemptCount], ["pending", 2]);
      assert.equal(chargesOf(scheduleId).length, 0);
      assert.deepEqual(await salesOf(order.id), [["sale", "succeeded", 1500n]]);
      assert.equal((await orderOf(order.id)).financialStatus, "partially_paid");
      await invariantsHold();
      // The buyer pays on the link.
      const [linkId, link] = [...w.stripe.sessions].find(([id]) => id === row.paymentSessionId)!;
      assert.equal(link.params.mode, "payment");
      assert.equal(link.params.line_items?.[0]?.price_data?.unit_amount, 3000);
      const paid = await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
        ...sessionObject({ checkoutId: "", orgId: w.shop.orgId, sessionId: linkId, amountTotal: 3000, paymentIntent: "pi_test_balance_link" }),
        client_reference_id: null, metadata: link.params.metadata,
      }));
      assert.equal(paid.status, 200, await paid.text());
      const after = await orderOf(order.id);
      assert.deepEqual([after.financialStatus, after.capturedMinor], ["paid", 4500n]);
      assert.deepEqual([(await scheduleOf(order.id)).status, (await scheduleOf(order.id)).paymentIntentId], ["paid", "pi_test_balance_link"]);
      assert.deepEqual(await salesOf(order.id), [["sale", "succeeded", 1500n], ["sale", "succeeded", 3000n]]);
      await invariantsHold();
    });

    // ---- cross-seat review (claude-com): cancel, refund, stale links, a lost answer ----------------------------------------------------------

    const due = new Date("2027-03-02T00:00:00Z");
    const sessionStatus = (id: string | null) => (id ? w.stripe.sessions.get(id)?.status : undefined);

    test("cancelling a pre-order closes its balance: the sweep never charges it, the collect route refuses, and its payment link is expired", async () => {
      const { runDuePaymentSchedules } = await import("../orders/deferred-balance.ts");
      const linked = await placePreorder();
      w.stripe.failPaymentIntent = true;
      const sca = await (await collect(linked.id, "cancel-sca")).json() as Json;
      w.stripe.failPaymentIntent = false;
      assert.equal(sca.outcome, "requires_action");
      const link = (await scheduleOf(linked.id)).paymentSessionId;
      assert.equal(sessionStatus(link), "open");
      const plain = await placePreorder();
      for (const o of [linked, plain]) {
        const res = await w.admin(`/orders/${o.id}/cancel`, { reason: "customer", restock: true });
        assert.equal(res.status, 200, await res.clone().text());
      }
      for (const o of [linked, plain]) {
        const s = await scheduleOf(o.id);
        assert.deepEqual([s.status, s.nextAttemptAt], ["cancelled", null]);
        // What was captured (the deposit and shipping) stays paid until it is refunded; nothing is owed any more.
        assert.equal((await orderOf(o.id)).financialStatus, "paid");
      }
      assert.equal(sessionStatus(link), "expired");
      assert.deepEqual(await runDuePaymentSchedules(w.t.db, deps(), w.shop.orgId, due), { attempted: 0, failed: 0 });
      assert.equal((await collect(plain.id, "cancel-collect")).status, 409);
      assert.equal(chargesOf((await scheduleOf(plain.id)).id).length, 0);
      assert.equal(chargesOf((await scheduleOf(linked.id)).id).length, 0);
      await invariantsHold();
    });

    test("a fully refunded pre-order is never charged its balance, and the sweep stops asking", async () => {
      const { runDuePaymentSchedules, collectOrderBalance } = await import("../orders/deferred-balance.ts");
      const order = await placePreorder();
      const scheduleId = (await scheduleOf(order.id)).id;
      // The deposit is refunded but the order is left open (no cancel): the schedule is still pending and due.
      await w.t.db.update(orders).set({ financialStatus: "refunded", refundedMinor: 1500n }).where(eq(orders.id, order.id));
      await assert.rejects(collectOrderBalance(w.t.db, deps(), w.shop.orgId, order.id, undefined, due), (e: Error & { status?: number }) => e.status === 409);
      const first = await runDuePaymentSchedules(w.t.db, deps(), w.shop.orgId, due);
      assert.equal(chargesOf(scheduleId).length, 0);
      assert.equal((await scheduleOf(order.id)).nextAttemptAt, null, JSON.stringify(first));
      assert.deepEqual(await runDuePaymentSchedules(w.t.db, deps(), w.shop.orgId, due), { attempted: 0, failed: 0 });
      await w.t.db.update(orders).set({ financialStatus: "partially_paid", refundedMinor: 0n }).where(eq(orders.id, order.id));
      await w.admin(`/orders/${order.id}/cancel`, { reason: "customer", restock: true });
    });

    test("a retry expires the payment link the last attempt left, so the buyer cannot pay twice", async () => {
      const order = await placePreorder();
      w.stripe.failPaymentIntent = true;
      await collect(order.id, "stale-sca");
      w.stripe.failPaymentIntent = false;
      const first = (await scheduleOf(order.id)).paymentSessionId;
      w.stripe.declinePaymentIntent = "insufficient_funds";
      await collect(order.id, "stale-declined");
      w.stripe.declinePaymentIntent = null;
      const second = (await scheduleOf(order.id)).paymentSessionId;
      assert.notEqual(first, second);
      assert.deepEqual([sessionStatus(first), sessionStatus(second)], ["expired", "open"]);
      const paid = await (await collect(order.id, "stale-paid")).json() as Json;
      assert.equal(paid.outcome, "paid");
      assert.equal(sessionStatus(second), "expired");
      await invariantsHold();
    });

    test("a payment link the buyer already paid is not charged again off session", async () => {
      const order = await placePreorder();
      w.stripe.failPaymentIntent = true;
      await collect(order.id, "paid-link-sca");
      w.stripe.failPaymentIntent = false;
      const s = await scheduleOf(order.id);
      w.stripe.complete(s.paymentSessionId!);
      // The link's checkout.session.completed has not arrived yet.
      const res = await collect(order.id, "paid-link-retry");
      assert.equal(res.status, 409, await res.clone().text());
      assert.equal(chargesOf(s.id).length, 0);
      assert.equal((await scheduleOf(order.id)).status, "pending");
    });

    test("payment_intent.succeeded books an off-session balance charge whose answer was lost, once", async () => {
      const order = await placePreorder();
      const scheduleId = (await scheduleOf(order.id)).id;
      w.stripe.paymentIntentFault = "timeout_after";
      const lost = await collect(order.id, "lost-answer");
      assert.equal(lost.status, 502, await lost.clone().text());
      const [charge] = chargesOf(scheduleId);
      assert.ok(charge);
      assert.equal((await scheduleOf(order.id)).status, "pending");
      const intent = { id: charge.id, object: "payment_intent", status: "succeeded", amount: 3000, amount_received: 3000, amount_capturable: 0, currency: "cad",
        metadata: charge.params.metadata, latest_charge: null, customer: charge.params.customer, payment_method: charge.params.payment_method };
      for (let i = 0; i < 2; i++) {
        const res = await deliver(w.app, w.shop.orgId, stripeEvent("payment_intent.succeeded", intent));
        assert.equal(res.status, 200, await res.text());
      }
      const after = await orderOf(order.id);
      assert.deepEqual([after.financialStatus, after.capturedMinor], ["paid", 4500n]);
      assert.deepEqual([(await scheduleOf(order.id)).status, (await scheduleOf(order.id)).paymentIntentId], ["paid", charge.id]);
      assert.deepEqual(await salesOf(order.id), [["sale", "succeeded", 1500n], ["sale", "succeeded", 3000n]]);
      assert.equal(chargesOf(scheduleId).length, 1);
      await invariantsHold();
    });

    test("a processing off-session charge makes no payment link, pins the attempt, and settles on payment_intent.succeeded", async () => {
      const order = await placePreorder();
      const scheduleId = (await scheduleOf(order.id)).id;
      const sessionsBefore = w.stripe.sessions.size;
      w.stripe.paymentIntentStatus = "processing";
      try {
        const first = await collect(order.id, "proc-first");
        assert.equal(first.status, 200, await first.clone().text());
        const body = await first.json() as Json;
        assert.deepEqual([body.outcome, body.paymentUrl], ["processing", null]);
        const s = await scheduleOf(order.id);
        assert.deepEqual([s.status, s.attemptCount, s.nextAttemptAt, s.paymentSessionId, s.paymentUrl], ["pending", 0, null, null, null]);
        assert.ok(s.paymentIntentId);
        assert.equal(w.stripe.sessions.size, sessionsBefore, "no hosted payment link is created while the intent is processing");
        // A retry while processing reuses the same attempt key and creates neither a second intent nor a payment link.
        const second = await collect(order.id, "proc-retry");
        assert.equal(second.status, 200, await second.clone().text());
        assert.equal(chargesOf(scheduleId).length, 1);
        assert.equal(w.stripe.sessions.size, sessionsBefore);
        const [charge] = chargesOf(scheduleId);
        const intent = { id: charge.id, object: "payment_intent", status: "succeeded", amount: 3000, amount_received: 3000, amount_capturable: 0, currency: "cad",
          metadata: charge.params.metadata, latest_charge: null, customer: charge.params.customer, payment_method: charge.params.payment_method };
        assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("payment_intent.succeeded", intent))).status, 200);
        assert.deepEqual([(await orderOf(order.id)).financialStatus, (await orderOf(order.id)).capturedMinor], ["paid", 4500n]);
        assert.equal((await scheduleOf(order.id)).status, "paid");
        await invariantsHold();
      } finally {
        w.stripe.paymentIntentStatus = "succeeded";
      }
    });

    test("payment_intent.payment_failed unblocks a processing balance charge so a fresh retry can collect it", async () => {
      const order = await placePreorder();
      const scheduleId = (await scheduleOf(order.id)).id;
      w.stripe.paymentIntentStatus = "processing";
      try {
        assert.equal((await collect(order.id, "proc-fail-1")).status, 200);
      } finally {
        w.stripe.paymentIntentStatus = "succeeded";
      }
      const [charge] = chargesOf(scheduleId);
      assert.equal((await scheduleOf(order.id)).attemptCount, 0);
      const failed = { id: charge.id, object: "payment_intent", status: "requires_payment_method", amount: 3000, currency: "cad",
        metadata: charge.params.metadata, last_payment_error: { message: "Bank debit returned insufficient funds" } };
      assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("payment_intent.payment_failed", failed))).status, 200);
      const afterFail = await scheduleOf(order.id);
      assert.deepEqual([afterFail.status, afterFail.attemptCount, afterFail.paymentIntentId, afterFail.lastError],
        ["pending", 1, null, "Bank debit returned insufficient funds"]);
      // Now a fresh collect uses attempt 2 and succeeds.
      const retry = await collect(order.id, "proc-fail-2");
      assert.equal(retry.status, 200, await retry.clone().text());
      assert.equal(((await retry.json()) as Json).outcome, "paid");
      assert.equal(chargesOf(scheduleId).length, 2);
      assert.equal((await orderOf(order.id)).financialStatus, "paid");
      await invariantsHold();
    });

    test("recollecting after Stripe prunes its idempotency key reconciles the recorded payment intent without charging twice", async () => {
      const order = await placePreorder();
      const scheduleId = (await scheduleOf(order.id)).id;
      const sessionsBefore = w.stripe.sessions.size;
      w.stripe.paymentIntentStatus = "processing";
      try {
        assert.equal(((await (await collect(order.id, "pruned-1")).json()) as Json).outcome, "processing");
      } finally {
        w.stripe.paymentIntentStatus = "succeeded";
      }
      const [pi1] = chargesOf(scheduleId);
      assert.ok(pi1);
      // Simulate Stripe pruning idempotency keys after 24h while the first intent is still processing.
      w.stripe.expirePaymentIntentKeys(`bal:${w.shop.orgId}:${scheduleId}:`);
      w.stripe.declinePaymentIntent = "insufficient_funds";
      try {
        const whileProcessing = await collect(order.id, "pruned-2");
        assert.equal(whileProcessing.status, 200, await whileProcessing.clone().text());
        assert.deepEqual(((await whileProcessing.json()) as Json).outcome, "processing");
        assert.equal(chargesOf(scheduleId).length, 1, "must not create a second PaymentIntent");
        assert.equal(w.stripe.sessions.size, sessionsBefore, "must not mint a payment link while processing");
      } finally {
        w.stripe.declinePaymentIntent = null;
      }

      // If Stripe is unreachable during reconciliation, report unknown (502) and create nothing.
      w.stripe.failRetrievePaymentIntent = true;
      try {
        assert.equal((await collect(order.id, "pruned-err")).status, 502);
        assert.equal(chargesOf(scheduleId).length, 1);
      } finally {
        w.stripe.failRetrievePaymentIntent = false;
      }

      // If the recorded intent has since succeeded (missed webhook), reconcile books it without charging again.
      w.stripe.intentStatuses.set(pi1.id, "succeeded");
      const settled = await collect(order.id, "pruned-paid");
      assert.equal(settled.status, 200, await settled.clone().text());
      assert.equal(((await settled.json()) as Json).outcome, "paid");
      assert.equal(chargesOf(scheduleId).length, 1);
      assert.deepEqual([(await orderOf(order.id)).financialStatus, (await orderOf(order.id)).capturedMinor], ["paid", 4500n]);
      assert.deepEqual(await salesOf(order.id), [["sale", "succeeded", 1500n], ["sale", "succeeded", 3000n]]);
      await invariantsHold();
    });

    test("recollecting when a recorded processing intent has since failed clears it, bumps attemptCount, and retries on a fresh key", async () => {
      const order = await placePreorder();
      const scheduleId = (await scheduleOf(order.id)).id;
      w.stripe.paymentIntentStatus = "processing";
      try {
        assert.equal(((await (await collect(order.id, "reconcile-fail-1")).json()) as Json).outcome, "processing");
      } finally {
        w.stripe.paymentIntentStatus = "succeeded";
      }
      const [pi1] = chargesOf(scheduleId);
      assert.ok(pi1);
      w.stripe.expirePaymentIntentKeys(`bal:${w.shop.orgId}:${scheduleId}:`);
      w.stripe.intentStatuses.set(pi1.id, "requires_payment_method");
      w.stripe.paymentErrors.set(pi1.id, { code: "card_declined", decline_code: "insufficient_funds", message: "Insufficient funds" });
      const retry = await collect(order.id, "reconcile-fail-2");
      assert.equal(retry.status, 200, await retry.clone().text());
      assert.equal(((await retry.json()) as Json).outcome, "paid");
      const allCharges = chargesOf(scheduleId);
      assert.equal(allCharges.length, 2);
      assert.equal(allCharges[1]!.key, `bal:${w.shop.orgId}:${scheduleId}:2`);
      assert.equal((await orderOf(order.id)).financialStatus, "paid");
      await invariantsHold();
    });

    test("a processing intent that fails before the row is written is not stuck as processing", async () => {
      const order = await placePreorder();
      const scheduleId = (await scheduleOf(order.id)).id;
      w.stripe.paymentIntentStatus = "processing";
      w.stripe.duringPaymentIntent = async () => {
        w.stripe.duringPaymentIntent = null;
        const [pi1] = chargesOf(scheduleId);
        w.stripe.intentStatuses.set(pi1!.id, "requires_payment_method");
        w.stripe.paymentErrors.set(pi1!.id, { code: "card_declined", decline_code: "generic_decline", message: "Declined async" });
        await deliver(w.app, w.shop.orgId, stripeEvent("payment_intent.payment_failed", {
          id: pi1!.id, object: "payment_intent", status: "requires_payment_method", amount: 3000, currency: "cad",
          metadata: pi1!.params.metadata, last_payment_error: { message: "Declined async" },
        }));
      };
      try {
        const res = await collect(order.id, "race-fail-1");
        assert.equal(res.status, 200, await res.clone().text());
        const body = await res.json() as Json;
        assert.equal(body.outcome, "declined");
        assert.ok(body.paymentUrl, "a hosted payment link is offered instead of stranding the schedule as processing");
        const s = await scheduleOf(order.id);
        assert.deepEqual([s.attemptCount, s.paymentIntentId, s.lastError], [1, null, "Declined async"]);
      } finally {
        w.stripe.paymentIntentStatus = "succeeded";
        w.stripe.duringPaymentIntent = null;
      }
      await invariantsHold();
    });
  });
});
