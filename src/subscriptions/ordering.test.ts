// M1 and M2: which invoices make an order and advance a cycle, and which events may change a contract. A real Postgres, events signed and
// posted through the webhook route like subscriptions.test.ts.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { asc, eq } from "drizzle-orm";
import { levelOf, stripeEvent, STRIPE_CREATED } from "../checkout/test-support.ts";
import { orders, outbox, sellingPlans, subscriptionBillingAttempts, subscriptionContracts } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { GROUP_BODY, deliver, invoiceObject, planCart, startCheckout, subscriptionEvent, subscriptionSessionEvent, world } from "./test-support.ts";
import type { World } from "./test-support.ts";
import { changeContract } from "./contracts.ts";

describe("subscription events: invoice reasons and event order", () => {
  let w: World;
  let restoreLog: () => void;
  let started: Awaited<ReturnType<typeof startCheckout>>;
  const post = (event: ReturnType<typeof stripeEvent>) => deliver(w.app, w.shop.orgId, event);
  const contract = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const ordersOf = () => w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId)).orderBy(asc(orders.number));
  const attempts = () => w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.orgId, w.shop.orgId));
  /** An event Stripe made `secondsAgo` seconds before now. */
  const at = (event: ReturnType<typeof stripeEvent>, created: number) => ({ ...event, created });

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subord");
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [row] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    const cart = await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${row.legacyId}` }]);
    started = await startCheckout(w, cart);
    assert.equal((await post(subscriptionSessionEvent(w, started))).status, 200);
    assert.equal((await post(subscriptionEvent(w, "created", started.checkout.id))).status, 200);
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  describe("M1: only a billable cycle invoice makes an order and advances the cycle", () => {
    for (const reason of ["subscription_update", "subscription_threshold", "manual", "subscription"] as const) {
      test(`a paid invoice for "${reason}" makes no order, no stock commit and no cycle`, async () => {
        const before = { c: await contract(), stock: await levelOf(w.t.db, w.shop.orgId, w.shop.B.id), orders: (await ordersOf()).length, topics: (await w.t.db.select().from(outbox)).length };
        const invoice = { ...invoiceObject(w, started.checkout.id, { id: `in_adjust_${reason}`, total: 1800 }), billing_reason: reason };
        assert.equal((await post(stripeEvent("invoice.paid", invoice))).status, 200);
        assert.equal((await ordersOf()).length, before.orders);
        assert.equal((await levelOf(w.t.db, w.shop.orgId, w.shop.B.id)).committed, before.stock.committed);
        const c = await contract();
        assert.deepEqual([c.cyclesBilled, c.lastPaymentStatus, c.version], [before.c.cyclesBilled, before.c.lastPaymentStatus, before.c.version]);
        assert.equal((await attempts()).filter((a) => a.stripeInvoiceId === invoice.id).length, 0);
        assert.equal((await w.t.db.select().from(outbox)).length, before.topics);
      });
    }

    test("a subscription_cycle invoice still makes the renewal's order", async () => {
      const invoice = invoiceObject(w, started.checkout.id, { id: "in_cycle_ok", total: 1800 });
      assert.equal((await post(stripeEvent("invoice.paid", invoice))).status, 200);
      assert.equal((await ordersOf()).filter((o) => o.stripeInvoiceId === "in_cycle_ok").length, 1);
      assert.equal((await contract()).cyclesBilled, 2);
    });
  });

  describe("M2: an older event does not overwrite newer state", () => {
    const old = () => Math.floor(Date.now() / 1000) - 3600;

    test("a late customer.subscription.updated cannot make a locally cancelled contract active again", async () => {
      const c = await contract();
      await changeContract(w.t.db, w.stripe, w.shop.orgId, "cancel", { contractId: c.id, customerId: null, by: "test", requestId: "r-cancel" });
      assert.equal((await contract()).status, "cancelled");
      assert.equal((await post(at(subscriptionEvent(w, "updated", started.checkout.id, { status: "active" }), old()))).status, 200);
      const after = await contract();
      assert.deepEqual([after.status, after.nextBillingAt], ["cancelled", null]);
    });

    test("an update newer than the local change still applies", async () => {
      const before = await contract();
      assert.equal((await post(subscriptionEvent(w, "deleted", started.checkout.id, { status: "canceled", canceled_at: STRIPE_CREATED }))).status, 200);
      assert.equal((await contract()).status, "cancelled");
      assert.ok((await contract()).version >= before.version);
    });
  });
});

describe("M2: invoice outcomes", () => {
  let w: World;
  let restoreLog: () => void;
  let started: Awaited<ReturnType<typeof startCheckout>>;
  const post = (event: ReturnType<typeof stripeEvent>) => deliver(w.app, w.shop.orgId, event);
  const contract = async () => (await w.t.db.select().from(subscriptionContracts).where(eq(subscriptionContracts.orgId, w.shop.orgId)))[0];
  const attempts = () => w.t.db.select().from(subscriptionBillingAttempts).where(eq(subscriptionBillingAttempts.orgId, w.shop.orgId));
  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("subord2");
    assert.equal((await w.admin("/selling-plan-groups", GROUP_BODY(w.product.id))).status, 201);
    const [row] = await w.t.db.select().from(sellingPlans).where(eq(sellingPlans.name, "Every week"));
    started = await startCheckout(w, await planCart(w.shop, [{ variant: w.shop.B, quantity: 2, plan: `gid://shopify/SellingPlan/${row.legacyId}` }]));
    assert.equal((await post(subscriptionSessionEvent(w, started))).status, 200);
    assert.equal((await post(subscriptionEvent(w, "created", started.checkout.id))).status, 200);
  });
  after(async () => { restoreLog(); await w.t.drop(); });

  test("a late payment_failed for an invoice that already succeeded leaves the contract's last payment status alone", async () => {
    const invoice = invoiceObject(w, started.checkout.id, { id: "in_late_fail", total: 1800 });
    assert.equal((await post(stripeEvent("invoice.paid", invoice))).status, 200);
    assert.equal((await contract()).lastPaymentStatus, "succeeded");
    const failed = stripeEvent("invoice.payment_failed", { ...invoice, last_finalization_error: { code: "card_declined", message: "declined" } });
    assert.equal((await post(failed)).status, 200);
    const c = await contract();
    assert.deepEqual([c.lastPaymentStatus, c.lastBillingError], ["succeeded", null]);
    assert.equal((await attempts()).filter((a) => a.stripeInvoiceId === "in_late_fail" && a.status === "failure").length, 0);
  });

  test("a payment_failed older than the contract's last change is a billing attempt only: the contract's status is untouched", async () => {
    const before = await contract();
    const invoice = invoiceObject(w, started.checkout.id, { id: "in_stale_fail", total: 1800 });
    const failed = stripeEvent("invoice.payment_failed", { ...invoice, last_finalization_error: { code: "card_declined", message: "declined" } });
    assert.equal((await post({ ...failed, created: Math.floor(before.updatedAt.getTime() / 1000) - 600 })).status, 200);
    const c = await contract();
    assert.deepEqual([c.lastPaymentStatus, c.lastBillingError, c.version], [before.lastPaymentStatus, before.lastBillingError, before.version]);
    assert.equal((await attempts()).filter((a) => a.stripeInvoiceId === "in_stale_fail" && a.status === "failure").length, 1);
  });

  test("a payment_failed newer than the contract's last change records the failure", async () => {
    const invoice = invoiceObject(w, started.checkout.id, { id: "in_fresh_fail", total: 1800 });
    const failed = stripeEvent("invoice.payment_failed", { ...invoice, last_finalization_error: { code: "card_declined", message: "declined" } });
    assert.equal((await post(failed)).status, 200);
    assert.deepEqual([(await contract()).lastPaymentStatus, (await contract()).lastBillingError], ["failed", "card_declined"]);
  });

  test("an out-of-order paid renewal books its order without rewinding the billing summary", async () => {
    const newer = invoiceObject(w, started.checkout.id, { id: "in_newer", total: 1800 });
    const older = invoiceObject(w, started.checkout.id, { id: "in_older", total: 1800 });
    const before = await contract();
    const eventTime = Math.floor(before.updatedAt.getTime() / 1000) + 30;
    const end = Math.floor(before.nextBillingAt!.getTime() / 1000) + 14 * 86400;
    assert.equal((await post({ ...stripeEvent("invoice.paid", { ...newer, lines: { data: [{ period: { end } }] } }), created: eventTime })).status, 200);
    const failure = stripeEvent("invoice.payment_failed", {
      ...invoiceObject(w, started.checkout.id, { id: "in_newest_failure", total: 1800 }),
      last_finalization_error: { code: "card_declined" },
    });
    assert.equal((await post({ ...failure, created: eventTime + 10 })).status, 200);
    const current = await contract();
    assert.equal((await post({
      ...stripeEvent("invoice.paid", { ...older, lines: { data: [{ period: { end: end - 7 * 86400 } }] } }),
      created: eventTime - 10,
    })).status, 200);
    const after = await contract();
    const booked = await w.t.db.select().from(orders).where(eq(orders.orgId, w.shop.orgId));
    assert.ok(booked.some((row) => row.stripeInvoiceId === older.id));
    assert.equal(after.cyclesBilled, current.cyclesBilled + 1);
    assert.deepEqual([after.nextBillingAt, after.updatedAt, after.lastPaymentStatus, after.lastBillingError],
      [current.nextBillingAt, current.updatedAt, "failed", "card_declined"]);
  });

  test("one skip converges on the same cycle when the webhook gets there first", async () => {
    const before = await contract();
    const skipped = before.nextBillingAt!;
    const target = new Date(skipped.getTime() + 7 * 86400_000);
    const update = w.stripe.updateSubscription.bind(w.stripe);
    const requestId = "skip-webhook-first";
    w.stripe.updateSubscription = async (id, params, key) => {
      const result = await update(id, params, key);
      const event = subscriptionEvent(w, "updated", started.checkout.id, {
        status: "active", current_period_end: skipped.getTime() / 1000, pause_collection: params.pause_collection,
      });
      const created = Math.max(event.created, Math.floor(before.updatedAt.getTime() / 1000) + 1);
      assert.equal((await post({ ...event, created })).status, 200);
      return result;
    };
    try {
      const input = { contractId: before.id, customerId: null, by: "test", requestId };
      await changeContract(w.t.db, w.stripe, w.shop.orgId, "skip", input);
      const after = await contract();
      assert.equal(after.nextBillingAt!.toISOString(), target.toISOString());
      assert.deepEqual(after.skippedDates.map((d) => d.toISOString()), [...before.skippedDates, skipped].map((d) => d.toISOString()));
      await changeContract(w.t.db, w.stripe, w.shop.orgId, "skip", input);
      assert.equal((await contract()).nextBillingAt!.toISOString(), target.toISOString());
    } finally {
      w.stripe.updateSubscription = update;
    }
  });

  test("a skip selected against a stale billing date cannot skip the next cycle", async () => {
    const before = await contract();
    const previous = new Date(before.nextBillingAt!.getTime() - 7 * 86400_000);
    const calls = w.stripe.subscriptionCalls.length;
    await assert.rejects(changeContract(w.t.db, w.stripe, w.shop.orgId, "skip", {
      contractId: before.id, customerId: null, by: "test", requestId: "skip-stale-selection", expectedCycleAt: previous.toISOString(),
    }), /billing cycle has changed/);
    assert.equal(w.stripe.subscriptionCalls.length, calls);
    assert.deepEqual((await contract()).nextBillingAt, before.nextBillingAt);
  });
});
