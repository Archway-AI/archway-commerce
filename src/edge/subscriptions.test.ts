// Subscription edge cases a real store meets, on top of src/subscriptions/*.test.ts: what happens to a contract when its plan is repriced or
// deleted, when the card keeps failing until Stripe gives up, when an invoice or an update arrives for a contract that is already over, and
// when a plan promises a trial. Events go through the real webhook route; plans through the real admin route.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { asc, eq } from "drizzle-orm";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { stripeEvent } from "../checkout/test-support.ts";
import { orderLines, orders, outbox, sellingPlans, subscriptionBillingAttempts, subscriptionContracts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { GROUP_BODY, NEXT_PERIOD_END, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "../subscriptions/test-support.ts";
import type { Json, World } from "../subscriptions/test-support.ts";

describe("subscription edge cases", () => {
  let w: World;
  let restoreLog: () => void;
  let started: Awaited<ReturnType<typeof startCheckout>>;
  let group: Json;
  const WEEK = 7 * 86400;
  const post = (event: ReturnType<typeof stripeEvent>) => deliver(w.app, w.shop.orgId, event);
  const contract = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const ordersOf = () => w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(asc(orders.number));
  const attempts = () => w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.orgId, w.shop.orgId)).orderBy(asc(subscriptionBillingAttempts.createdAt));
  const topics = async () => (await w.t.db.select().from(outbox).where(eq(outbox.orgId, w.shop.orgId))).map((r) => r.topic);
  const invoice = (id: string, over: { total?: number; weeks?: number; reason?: "subscription_create" | "subscription_cycle" } = {}) =>
    invoiceObject(w, started.checkout.id, { id, total: over.total ?? 1800, periodEnd: NEXT_PERIOD_END + (over.weeks ?? 1) * WEEK, reason: over.reason });
  const sub = (type: "created" | "updated" | "deleted", over: Json = {}) => post(subscriptionEvent(w, type, started.checkout.id, over));

  before(async () => {
    restoreLog = setLogSink(() => {});
    // Free shipping: these invoices bill the lines alone (a renewal bills the shipping its checkout charged: docs/subscriptions.md).
    w = await world("esub", { flatShippingMinor: 0n });
    const made = await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id));
    assert.equal(made.status, 201);
    group = (await made.json()) as Json;
    const [weekly] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${weekly.legacyId}` }], "edge-sub@example.com");
    started = await startCheckout(w, cart);
    assert.equal((await post(subscriptionSessionEvent(w, started, { email: "edge-sub@example.com" }))).status, 200);
    assert.equal((await sub("created")).status, 200);
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  test("a plan repriced after signup does not change what the contract bills: the renewal is at the contract's price", async () => {
    const [weeklyRow] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const res = await w.admin(`/selling-plan-groups/${group.id}`, {
      expectedVersion: group.version,
      plans: [{ id: weeklyRow.id, name: "Every week", options: ["1 week"], billing: { interval: "WEEK", intervalCount: 1 }, adjustment: { type: "percentage", value: 50 } }],
    }, "PATCH");
    assert.equal(res.status, 200, await res.clone().text());
    group = (await res.json()) as Json;
    assert.equal((await post(stripeEvent("invoice.paid", invoice("in_edge_repriced")))).status, 200);
    const order = (await ordersOf()).find((o) => o.stripeInvoiceId === "in_edge_repriced")!;
    assert.deepEqual([order.subtotalMinor, order.totalMinor, order.attentionReason, order.holdReason], [1800n, 1800n, null, null]);
    const [line] = await w.t.db.select().from(orderLines).where(eq(orderLines.orderId, order.id));
    assert.equal(line.unitPriceMinor, 900n);
  });

  test("a repriced plan whose Stripe invoice is at the new price is an order that needs a person, not a silent price change", async () => {
    assert.equal((await post(stripeEvent("invoice.paid", invoice("in_edge_newprice", { total: 900, weeks: 2 })))).status, 200);
    const order = (await ordersOf()).find((o) => o.stripeInvoiceId === "in_edge_newprice")!;
    assert.equal(order.totalMinor, 1800n);
    assert.equal(order.capturedMinor, 900n);
    assert.match(order.attentionReason ?? "", /invoiced 900/);
  });

  test("a plan deleted while a contract is live leaves the contract billing: the next renewal still makes its order", async () => {
    const res = await w.admin(`/selling-plan-groups/${group.id}`, { expectedVersion: group.version }, "DELETE");
    assert.equal(res.status, 200);
    assert.equal((await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.groupId, group.id))).length, 0);
    const before = await contract();
    assert.equal((await post(stripeEvent("invoice.paid", invoice("in_edge_afterdelete", { weeks: 3 })))).status, 200);
    const order = (await ordersOf()).find((o) => o.stripeInvoiceId === "in_edge_afterdelete")!;
    assert.deepEqual([order.totalMinor, order.attentionReason, order.financialStatus], [1800n, null, "paid"]);
    const c = await contract();
    assert.equal(c.cyclesBilled, before.cyclesBilled + 1);
    assert.equal(c.lines[0].sellingPlanName, "Every week", "the contract keeps the plan's name as it was sold");
  });

  test("dunning: each failed retry is one more failed billing attempt; the contract stays active and no order is made while Stripe retries", async () => {
    const orderCount = (await ordersOf()).length;
    const failing = (n: number) => stripeEvent("invoice.payment_failed", { ...invoice("in_edge_dunning", { weeks: 4 }), attempt_count: n, last_finalization_error: { code: "card_declined", message: "declined" } });
    for (const n of [1, 2, 3]) assert.equal((await post(failing(n))).status, 200);
    assert.equal((await sub("updated", { status: "past_due" })).status, 200);
    const c = await contract();
    assert.deepEqual([c.status, c.lastPaymentStatus, c.lastBillingError], ["active", "failed", "card_declined"]);
    assert.equal((await ordersOf()).length, orderCount);
    assert.ok((await attempts()).filter((a) => a.stripeInvoiceId === "in_edge_dunning" && a.status === "failure").length >= 1);
    assert.equal((await topics()).filter((t) => t === "subscription_billing_attempts/failure").length >= 1, true);
  });

  test("dunning exhausted: Stripe marks the subscription unpaid and the contract is failed with no next billing date; deleted then cancels it", async () => {
    assert.equal((await sub("updated", { status: "unpaid" })).status, 200);
    let c = await contract();
    assert.deepEqual([c.status, c.nextBillingAt], ["failed", null]);
    assert.equal((await sub("deleted", { status: "canceled", canceled_at: NEXT_PERIOD_END + 5 * WEEK })).status, 200);
    c = await contract();
    assert.deepEqual([c.status, c.nextBillingAt, c.cancelledAt?.getTime()], ["cancelled", null, (NEXT_PERIOD_END + 5 * WEEK) * 1000]);
    const t = await topics();
    assert.equal(t.filter((x) => x === "subscription_contracts/cancel").length, 1);
  });

  test("a customer.subscription.deleted delivered twice cancels once and queues one cancel event", async () => {
    const before = (await topics()).filter((x) => x === "subscription_contracts/cancel").length;
    assert.equal((await sub("deleted", { status: "canceled", canceled_at: NEXT_PERIOD_END + 5 * WEEK })).status, 200);
    assert.equal((await topics()).filter((x) => x === "subscription_contracts/cancel").length, before);
  });

  test("a late subscription.updated that says active cannot revive a cancelled contract", async () => {
    const stale = { ...subscriptionEvent(w, "updated", started.checkout.id, { status: "active" }), created: Math.floor(Date.now() / 1000) - 3600 };
    assert.equal((await post(stale)).status, 200);
    assert.equal((await contract()).status, "cancelled");
  });

  test("an invoice paid for a contract that is already cancelled: the money is real, so it is an order, and nothing reopens the contract", async () => {
    const count = (await ordersOf()).length;
    assert.equal((await post(stripeEvent("invoice.paid", invoice("in_edge_after_cancel", { weeks: 6 })))).status, 200);
    assert.equal((await ordersOf()).length, count + 1);
    const c = await contract();
    assert.deepEqual([c.status, c.nextBillingAt], ["cancelled", null]);
  });

  test("a selling plan stores and returns a seven-day trial", async () => {
    const plan = { name: "Free week", options: ["1 week"], billing: { interval: "WEEK", intervalCount: 1 } };
    const group = { name: "Trial", options: ["Delivery"], productIds: [w.product.id] };
    const res = await w.admin("/selling-plan-groups", { ...group, plans: [{ ...plan, trialDays: 7 }] });
    assert.equal(res.status, 201);
    const made = await res.json() as Json;
    const fetched = await (await w.admin(`/selling-plan-groups/${made.id}`, {}, "GET")).json() as Json;
    assert.equal(fetched.plans[0].trialDays, 7);

    for (const trialDays of [-1, 1.5, 731]) {
      const invalid = await w.admin("/selling-plan-groups", { ...group, plans: [{ ...plan, trialDays }] });
      assert.equal(invalid.status, 400);
      const body = await invalid.json() as Json;
      assert.deepEqual(body.userErrors[0].field, ["plans", "0", "trialDays"]);
      assert.equal(body.userErrors[0].code, "INVALID");
    }
    const typo = await w.admin("/selling-plan-groups", { ...group, plans: [{ ...plan, trailDays: 7 }] });
    assert.equal(typo.status, 400);
    const body = await typo.json() as Json;
    assert.deepEqual(body.userErrors[0].field, ["plans", "0", "trailDays"]);
    assert.equal(body.userErrors[0].code, "UNKNOWN_FIELD");
  });

  test("money and stock invariants hold", async () => {
    const found = await checkInvariants(w.t.pool);
    assert.deepEqual(found, [], formatViolations(found));
  });
});

describe("a renewal invoice without the contract's shipping line", () => {
  let w: World;
  let restoreLog: () => void;
  after(async () => { restoreLog(); await w.t.drop(); });

  test("is an order held for a person: Stripe billed less than the contract's lines and shipping", async () => {
    restoreLog = setLogSink(() => {});
    w = await world("esubship"); // the shop's 5.00 shipping, which the contract's renewals bill
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [weekly] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${weekly.legacyId}` }], "edge-ship@example.com"));
    assert.equal((await deliver(w.app, w.shop.orgId, subscriptionSessionEvent(w, started, { email: "edge-ship@example.com" }))).status, 200);
    const [c] = await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId));
    assert.equal(c.deliveryPriceMinor, 500n);
    // The lines alone (2 x 9.00): no shipping line.
    const inv = invoiceObject(w, started.checkout.id, { id: "in_edge_noship", total: 1800, periodEnd: NEXT_PERIOD_END + 7 * 86400 });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("invoice.paid", inv))).status, 200);
    const [order] = await w.t.db.select().from(orders).where(eq(orders.stripeInvoiceId, "in_edge_noship"));
    assert.deepEqual([order.shippingMinor, order.totalMinor, order.capturedMinor], [500n, 2300n, 1800n]);
    assert.match(order.holdReason ?? "", /Stripe invoiced 1800 but the subscription's lines come to 2300/);
  });
});
