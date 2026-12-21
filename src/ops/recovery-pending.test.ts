import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import type { StripeEvent } from "../checkout/stripe.ts";
import { deliver, fakeDeps, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { withOrg } from "../db/org-scope.ts";
import { providerEvents } from "../db/schema.ts";
import { createApp } from "../server.ts";
import { receiveEvent } from "../webhooks/stripe.ts";
import { isRecoveryEvent, recoverCheckout, RecoverError } from "./recover.ts";
import { replayStripeEvents } from "./replay.ts";
import { RecoveryStripe, asAdmin, opsDeps, recoveryFixture } from "./recovery-test-support.ts";

describe("recovery tools", () => {
  const { current, begin, ordersOf, eventsOf, keep, completedEvent, minutesAgo, deps, noViolations } = recoveryFixture();
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: RecoveryStripe;
  let app: ReturnType<typeof testApp>;
  beforeEach(() => { ({ t, shop, stripe, app } = current()); });

  // ---- b2. recover an order whose payment is still pending ----------------------------------------------------------------------------

  describe("b2. recover a checkout whose order exists but is pending (the async-success webhook was lost)", () => {
    const salesOf = async (orderId: string, status = "succeeded") =>
      (await t.pool.query("select provider_event_id from base.cm__payment_transactions where order_id = $1 and kind = 'sale' and status = $2", [orderId, status])).rows;
    const confirmations = async () => (await t.pool.query("select count(*)::int n from base.cm__outbox where topic = 'orders/create'")).rows[0].n as number;
    const committed = async () => (await t.pool.query("select committed from base.cm__inventory_levels where variant_id = $1", [shop.B.id])).rows[0].committed as number;
    /** Stripe's `completed` event for a delayed payment: the order is made, payment still processing. */
    const pendingOrderFor = async (c: Awaited<ReturnType<typeof begin>>) => {
      assert.equal((await deliver(app, shop.orgId, completedEvent(c, { paymentStatus: "unpaid" }))).status, 200);
      const [order] = await ordersOf();
      assert.equal(order.financialStatus, "pending");
      return order;
    };
    const asyncSucceeded = (c: Awaited<ReturnType<typeof begin>>) =>
      stripeEvent("checkout.session.async_payment_succeeded", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: `pi_${c.sessionId}` }));

    test("webhook first: the pending order is settled from what Stripe says, once, and the late async webhook then changes nothing", async () => {
      const c = await begin(2);
      const pending = await pendingOrderFor(c);
      stripe.pay(c, shop.orgId); // the shopper's bank confirmed; the async_payment_succeeded event never arrived
      const result = await recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id);
      assert.deepEqual([result.outcome, result.order.id, result.order.financialStatus], ["settled", pending.id, "paid"]);
      const [order] = await ordersOf();
      assert.deepEqual([order.financialStatus, order.capturedMinor, order.holdReason], ["paid", c.checkout.totalMinor, null]);
      assert.equal((await salesOf(order.id)).length, 1, "one sale");
      assert.equal(await committed(), 2, "one stock commit");
      assert.equal(await confirmations(), 1, "one confirmation");
      // The lost webhook is finally delivered, and recovery is asked again: neither changes anything.
      assert.equal((await deliver(app, shop.orgId, asyncSucceeded(c))).status, 200);
      stripe.retrieved.length = 0;
      assert.deepEqual([(await recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id)).outcome, stripe.retrieved], ["already_ordered", []]);
      assert.equal((await ordersOf()).length, 1);
      assert.equal((await salesOf(order.id)).length, 1, "still one sale");
      assert.equal(await committed(), 2);
      assert.equal(await confirmations(), 1);
      await noViolations();
    });

    test("a pending order whose payment Stripe still reports unpaid is refused and stays pending", async () => {
      const c = await begin();
      await pendingOrderFor(c);
      stripe.pay(c, shop.orgId, { paymentStatus: "unpaid" });
      await assert.rejects(recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id), (e: unknown) => e instanceof RecoverError && e.status === 409 && /unpaid/.test(e.message));
      assert.equal((await ordersOf())[0].financialStatus, "pending");
    });

    test("an order that is already paid, or voided by a failed payment, is answered without asking Stripe", async () => {
      const paid = await begin();
      stripe.pay(paid, shop.orgId);
      await recoverCheckout(t.db, deps(), shop.orgId, paid.checkout.id);
      const failed = await begin();
      await deliver(app, shop.orgId, completedEvent(failed, { paymentStatus: "unpaid" }));
      await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_failed", sessionObject({ checkoutId: failed.checkout.id, orgId: shop.orgId, sessionId: failed.sessionId, amountTotal: Number(failed.checkout.totalMinor), paymentStatus: "unpaid" })));
      stripe.retrieved.length = 0;
      assert.equal((await recoverCheckout(t.db, deps(), shop.orgId, paid.checkout.id)).outcome, "already_ordered");
      const voided = await recoverCheckout(t.db, deps(), shop.orgId, failed.checkout.id);
      assert.deepEqual([voided.outcome, voided.order.financialStatus], ["already_ordered", "voided"]);
      assert.deepEqual(stripe.retrieved, []);
    });

    test("a failure webhook voiding the order during recovery leaves its sale voided and stock released", async () => {
      const c = await begin();
      const pending = await pendingOrderFor(c);
      stripe.pay(c, shop.orgId);
      stripe.onRetrieve = async () => {
        const session = completedEvent(c, { paymentStatus: "unpaid" }).data.object;
        assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.async_payment_failed", session))).status, 200);
      };
      const result = await recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id);
      assert.deepEqual([result.outcome, result.order.status, result.order.financialStatus], ["already_ordered", "cancelled", "voided"]);
      assert.equal((await salesOf(pending.id)).length, 0);
      assert.equal((await ordersOf())[0].capturedMinor, 0n);
      assert.equal(await committed(), 0);
      await noViolations();
    });

    test("a processed legacy recovery receipt can settle the order it left pending", async () => {
      const c = await begin();
      const pending = await pendingOrderFor(c);
      const legacy = { ...completedEvent(c), id: `evt_recover_${c.sessionId}` };
      // Old recoveries sent an unmarked completed event without a top-level mode.
      const { livemode: _mode, ...payload } = legacy;
      await t.db.insert(providerEvents).values({ orgId: shop.orgId, provider: "stripe", eventId: legacy.id,
        type: legacy.type, payload, processedAt: minutesAgo(10) });
      stripe.pay(c, shop.orgId);
      const answers = await Promise.all([1, 2].map(() => recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id)));
      assert.deepEqual(answers.map((a) => a.outcome).sort(), ["already_ordered", "settled"]);
      assert.deepEqual((await ordersOf()).map((o) => [o.financialStatus, o.capturedMinor]), [["paid", c.checkout.totalMinor]]);
      assert.equal((await salesOf(pending.id)).length, 1);
      const refreshed = (await eventsOf()).find((e) => e.eventId === legacy.id)!;
      assert.equal(refreshed.type, "checkout.session.async_payment_succeeded");
      assert.equal(isRecoveryEvent(refreshed.payload), true);
      assert.equal((refreshed.payload as StripeEvent).livemode, false);
      await noViolations();
    });

    test("recovery first, webhook after its first look: the webhook settles the order, recovery reports already_ordered, and there is one sale", async () => {
      const c = await begin();
      const pending = await pendingOrderFor(c);
      stripe.pay(c, shop.orgId);
      stripe.onRetrieve = async () => { assert.equal((await deliver(app, shop.orgId, asyncSucceeded(c))).status, 200); };
      const result = await recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id);
      assert.deepEqual([result.outcome, result.order.id, result.order.financialStatus], ["already_ordered", pending.id, "paid"]);
      assert.equal((await salesOf(pending.id)).length, 1);
      assert.equal(await confirmations(), 1);
      await noViolations();
    });

    test("no order at first look, then the unpaid `completed` webhook makes one: recovery settles it, and says so", async () => {
      const c = await begin();
      stripe.pay(c, shop.orgId);
      stripe.onRetrieve = async () => { assert.equal((await deliver(app, shop.orgId, completedEvent(c, { paymentStatus: "unpaid" }))).status, 200); };
      const result = await recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id);
      assert.deepEqual([result.outcome, result.order.financialStatus], ["settled", "paid"]);
      const [order, ...rest] = await ordersOf();
      assert.deepEqual([rest.length, order.financialStatus, order.capturedMinor], [0, "paid", c.checkout.totalMinor]);
      assert.equal((await salesOf(order.id)).length, 1);
      assert.equal(await confirmations(), 1);
      await noViolations();
    });

    test("no order at first look, then the paid `completed` webhook makes one: recovery did not create it and does not claim to", async () => {
      const c = await begin();
      stripe.pay(c, shop.orgId);
      stripe.onRetrieve = async () => { assert.equal((await deliver(app, shop.orgId, completedEvent(c))).status, 200); };
      const result = await recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id);
      assert.equal(result.outcome, "already_ordered");
      const [order, ...rest] = await ordersOf();
      assert.deepEqual([rest.length, order.financialStatus], [0, "paid"]);
      assert.equal((await salesOf(order.id)).length, 1);
      assert.equal(await confirmations(), 1);
      await noViolations();
    });

    test("over HTTP: a settled order answers 200 with outcome settled", async () => {
      const c = await begin();
      await pendingOrderFor(c);
      stripe.pay(c, shop.orgId);
      const res = await createApp(t.db, fakeDeps(stripe), opsDeps()).then((a) => a.request(`/admin/v1/orgs/${shop.orgId}/checkouts/${c.checkout.id}/recover`, { method: "POST", headers: asAdmin }));
      assert.equal(res.status, 200);
      assert.equal(((await res.json()) as { outcome: string }).outcome, "settled");
    });
  });

  // ---- b3. provenance and retries of a recovery --------------------------------------------------------------------------------------

  describe("b3. a recovery is marked as one, and its retries record what was applied", () => {
    const recoveryRow = async (sessionId: string) => (await eventsOf()).find((e) => e.eventId === `evt_recover_${sessionId}`)!;
    const emailOf = (payload: unknown) => ((payload as StripeEvent).data.object as unknown as { customer_details: { email: string } }).customer_details.email;

    test("concurrent recoveries record the same Stripe snapshot that created the order", async () => {
      const c = await begin();
      const other = new RecoveryStripe();
      other.sessions.set(c.sessionId, { ...stripe.sessions.get(c.sessionId)! });
      stripe.pay(c, shop.orgId, { email: "first@example.com" });
      other.pay(c, shop.orgId, { email: "second@example.com" });
      const id = `evt_recover_${c.sessionId}`;
      await keep({ ...completedEvent(c), id }, minutesAgo(10));

      // Queue both writers on the same receipt before allowing either to proceed.
      const client = await t.pool.connect();
      await client.query("begin");
      await client.query("select event_id from base.cm__provider_events where event_id = $1 for update", [id]);
      const runs = Promise.all([stripe, other].map((s) => recoverCheckout(t.db, { stripe: s }, shop.orgId, c.checkout.id)));
      try {
        const deadline = Date.now() + 3000;
        for (;;) {
          const { rows } = await client.query("select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'");
          if (rows[0].waiting === 2) break;
          assert.ok(Date.now() < deadline, "both recovery writers should reach the receipt lock");
          // Refresh pg_stat_activity's transaction snapshot before the next read.
          await client.query("select pg_stat_clear_snapshot(), pg_sleep(0.01)");
        }
      } finally {
        await client.query("rollback");
        client.release();
      }
      const outcomes = await runs;
      assert.deepEqual(outcomes.map((r) => r.outcome).sort(), ["already_ordered", "created"]);
      const [order] = await ordersOf();
      assert.equal(emailOf((await recoveryRow(c.sessionId)).payload), order.email);
    });

    test("a retry after a failed attempt records the payload it applied, not the failed attempt's", async () => {
      const c = await begin();
      // The first attempt: a session the order code cannot use. A paid session with no email still makes an order (CHK-26), but a subscription one has no customer to belong to.
      stripe.pay(c, shop.orgId, { email: "" }, { mode: "subscription" });
      await assert.rejects(recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id), /no customer email/);
      const failed = await recoveryRow(c.sessionId);
      assert.deepEqual([failed.processedAt, isRecoveryEvent(failed.payload), emailOf(failed.payload)], [null, true, ""]);
      stripe.pay(c, shop.orgId, { email: "fixed@example.com" });
      assert.equal((await recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id)).outcome, "created");
      const done = await recoveryRow(c.sessionId);
      assert.deepEqual([done.processedAt !== null, done.lastError, emailOf(done.payload)], [true, null, "fixed@example.com"]);
    });

    test("replay never applies a failed recovery's cached session: it asks Stripe again and applies only what Stripe now says", async () => {
      const c = await begin();
      stripe.pay(c, shop.orgId, { email: "" }, { mode: "subscription" });
      await assert.rejects(recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id), /no customer email/);
      // The cached payload says paid. Stripe now says the session was not paid after all.
      stripe.pay(c, shop.orgId, { email: "late@example.com", paymentStatus: "unpaid" });
      stripe.retrieved.length = 0;
      const [refused] = await replayStripeEvents(t.db, deps());
      assert.equal(refused.result, "failed");
      assert.match(refused.error ?? "", /unpaid/);
      assert.deepEqual(stripe.retrieved, [c.sessionId], "Stripe was asked");
      assert.equal((await ordersOf()).length, 0, "the cached paid payload was not applied");
      assert.match((await recoveryRow(c.sessionId)).lastError ?? "", /unpaid/, "the row says why");
      // Stripe then reports it paid: the replay recovers it, and the row holds the payload that was applied.
      stripe.pay(c, shop.orgId, { email: "late@example.com" });
      const [ok] = await replayStripeEvents(t.db, deps(), { cooldownMinutes: 0 });
      assert.equal(ok.result, "processed");
      assert.equal((await ordersOf()).length, 1);
      const done = await recoveryRow(c.sessionId);
      assert.deepEqual([done.processedAt !== null, done.lastError, emailOf(done.payload)], [true, null, "late@example.com"]);
    });

    test("replay of a recovery row whose order the real webhook made meanwhile closes the row without applying anything", async () => {
      const c = await begin();
      stripe.pay(c, shop.orgId, { email: "" }, { mode: "subscription" });
      await assert.rejects(recoverCheckout(t.db, deps(), shop.orgId, c.checkout.id), /no customer email/);
      const receipt = await withOrg(shop.orgId, () => receiveEvent(t.db, shop.orgId, completedEvent(c)));
      assert.equal(receipt, "processed");
      stripe.retrieved.length = 0;
      const [outcome] = await replayStripeEvents(t.db, deps());
      assert.equal(outcome.result, "duplicate", "nothing was applied");
      assert.deepEqual(stripe.retrieved, [], "and the order was already paid, so Stripe was not asked");
      assert.equal((await ordersOf()).length, 1);
      assert.notEqual((await recoveryRow(c.sessionId)).processedAt, null);
      assert.deepEqual(await replayStripeEvents(t.db, deps()), []);
    });
  });
});
