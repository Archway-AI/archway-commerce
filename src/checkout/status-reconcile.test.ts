// The thank-you page's fallback for a late checkout.session.completed webhook (src/checkout/status-reconcile.ts). Real Postgres, the Stripe test
// double, a clock the test moves, and the real routes: the status endpoint, the thank-you page and the signed webhook.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import type { TestContext } from "node:test";
import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { createDb, withTx } from "../db/client.ts";
import { TenantPool, withOrg } from "../db/org-scope.ts";
import type { EmailDeps } from "../email/config.ts";
import { deliverEmails, settleBackgroundEmails } from "../email/deliver.ts";
import { createSubscription, settleWebhookDeliveries, subscriptionInput } from "../events/webhooks.ts";
import { checkouts, discountCodes, inventoryLevels, orders, outbox, paymentTransactions } from "../db/schema.ts";
import { setLogSink } from "../ops/log.ts";
import { createShopApp } from "../server.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import { pollOrderStatus } from "./assets/order-status.js";
import { checkoutRoutes } from "./routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase, waitForBarrier } from "./test-support.ts";
import type { Shop } from "./test-support.ts";
import { GRACE_MS, MAX_READS, WINDOW_MS } from "./status-reconcile.ts";

/** Answers `retrieveSession` with the whole session, as the real client does, counts the reads, and can hold a read until the test lets it go. */
class ReadingStripe extends FakeStripe {
  retrieved: string[] = [];
  full = new Map<string, Record<string, unknown>>();
  private gate?: () => Promise<void>;
  holdReads(count: number) {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    this.gate = () => {
      if (--count === 0) entered.resolve();
      return release.promise;
    };
    return {
      wait: (request: Promise<unknown>) => waitForBarrier(entered.promise, request, "Stripe retrieveSession"),
      open: () => { this.gate = undefined; release.resolve(); },
    };
  }
  override async retrieveSession(id: string) {
    this.retrieved.push(id);
    if (this.gate) await this.gate();
    const narrow = await super.retrieveSession(id);
    const full = this.full.get(id);
    return (full ? { ...full, status: narrow.status, payment_status: narrow.payment_status } : { ...narrow, livemode: false }) as typeof narrow;
  }
  /** The shopper pays at Stripe; no webhook is sent (yet). `over.checkoutId` makes Stripe's session name another checkout. */
  pay(c: { checkout: { id: string; totalMinor: bigint | null }; sessionId: string }, orgId: string, over: { paymentStatus?: "paid" | "unpaid"; checkoutId?: string } = {}) {
    this.complete(c.sessionId, over.paymentStatus ?? "paid");
    this.full.set(c.sessionId, { livemode: false, ...this.session(c, orgId, over) });
  }
  session(c: { checkout: { id: string; totalMinor: bigint | null }; sessionId: string }, orgId: string, over: { paymentStatus?: "paid" | "unpaid"; checkoutId?: string } = {}) {
    return sessionObject({ checkoutId: over.checkoutId ?? c.checkout.id, orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: `pi_${c.sessionId}`, paymentStatus: over.paymentStatus ?? "paid" });
  }
}

describe("/orders/status: the fallback for a late webhook", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: ReadingStripe;
  let clock: { now: number };
  let app: Hono;
  const unmute = setLogSink(() => {});
  const makeApp = (c = clock, s: ReadingStripe = stripe) => {
    const a = new Hono();
    a.onError((err, ctx) => { console.error(err); return ctx.text("Internal error", 500); });
    // beginCheckout and deliver bind their own shop. Bind direct page and poll requests too.
    a.use("/orders/*", (_ctx, next) => withOrg(shop.orgId, next));
    a.route("/", checkoutRoutes(t.db, fakeDeps(s), undefined, { reconcile: { now: () => c.now } }));
    a.route("/", webhookRoutes(t.db, fakeDeps(s)));
    return a;
  };

  before(async () => {
    t = await testDatabase("status_reconcile");
    shop = await seedShop(t.db);
    await t.db.update(inventoryLevels).set({ onHand: 1000 }).where(eq(inventoryLevels.variantId, shop.B.id));
  });
  after(async () => { await t.drop(); unmute(); });
  beforeEach(() => {
    stripe = new ReadingStripe();
    clock = { now: Date.now() };
    app = makeApp();
  });

  const start = (codes: string[] = []) => beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 2 }], codes);
  type Started = Awaited<ReturnType<typeof start>>;
  const status = async (sessionId: string, a = app) => {
    const res = await a.request(`/orders/status?session_id=${sessionId}`);
    return { status: res.status, body: await res.json() as { state: string; orderNumber?: number } };
  };
  const ordersOf = (c: Started) => t.db.select().from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.checkoutId, c.checkout.id)));
  const save10Uses = async () => (await t.db.select({ used: discountCodes.usedCount }).from(discountCodes).where(and(eq(discountCodes.orgId, shop.orgId), eq(discountCodes.code, "SAVE10"))))[0].used;
  /** Everything a second order would add twice: orders, card sales, committed stock, discount uses and outbox topics. */
  const footprint = async (c: Started) => {
    const made = await ordersOf(c);
    const sales = made.length ? await t.db.select().from(paymentTransactions).where(and(eq(paymentTransactions.orgId, shop.orgId), eq(paymentTransactions.orderId, made[0].id), eq(paymentTransactions.kind, "sale"))) : [];
    const [level] = await t.db.select({ committed: inventoryLevels.committed }).from(inventoryLevels).where(eq(inventoryLevels.variantId, shop.B.id));
    const save10 = { used: await save10Uses() };
    const topics = (await t.db.select({ topic: outbox.topic }).from(outbox).where(eq(outbox.orgId, shop.orgId))).map((r) => r.topic).sort();
    return { orders: made.length, sales: sales.filter((s) => s.status === "succeeded").length, committed: level.committed, discountUses: save10.used, topics };
  };
  /** The outbox topics queued between two footprints, with how many of each: the shop is shared by the tests, so only the change is this checkout's. */
  const ORDER_TOPICS = { "fulfillment_orders/order_routing_complete": 1, "orders/create": 1, "orders/paid": 1, "orders/risk_assessment_changed": 1 };
  const topicsAdded = (before: { topics: string[] }, after: { topics: string[] }) => {
    const count = (topics: string[]) => topics.reduce<Record<string, number>>((n, t) => ({ ...n, [t]: (n[t] ?? 0) + 1 }), {});
    const [was, now] = [count(before.topics), count(after.topics)];
    return Object.fromEntries(Object.keys(now).filter((t) => now[t] !== (was[t] ?? 0)).sort().map((t) => [t, now[t] - (was[t] ?? 0)]));
  };
  const completed = (c: Started) => stripeEvent("checkout.session.completed", stripe.session(c, shop.orgId));
  /** The shopper has been on the page longer than the grace. */
  const afterGrace = async (c: Started) => { await status(c.sessionId); clock.now += GRACE_MS + 1; };

  test("inside the grace nothing changes: the page asks Stripe as before and makes no order", async () => {
    const c = await start();
    stripe.pay(c, shop.orgId);
    assert.deepEqual((await status(c.sessionId)).body, { state: "paid" });
    assert.deepEqual((await status(c.sessionId)).body, { state: "paid" });
    assert.equal(stripe.retrieved.length, 2, "each question inside the grace asks Stripe, as before");
    assert.equal((await ordersOf(c)).length, 0);
  });

  test("late webhook, then the fallback: the webhook makes the order and the fallback reads nothing and makes nothing", async () => {
    const usesBefore = await save10Uses();
    const c = await start(["SAVE10"]);
    stripe.pay(c, shop.orgId);
    await afterGrace(c);
    const before = await footprint(c);
    assert.equal((await deliver(app, shop.orgId, completed(c))).status, 200);
    const made = await footprint(c);
    stripe.retrieved.length = 0;
    const answer = await status(c.sessionId);
    assert.equal(answer.body.state, "ready");
    assert.deepEqual(stripe.retrieved, [], "an order that exists is not looked up at Stripe");
    assert.deepEqual(await footprint(c), made);
    assert.equal(made.orders, 1);
    assert.equal(made.discountUses - usesBefore, 1, "the checkout's one use (taken when it started), and none more for its order");
    assert.deepEqual(topicsAdded(before, made), ORDER_TOPICS);
  });

  test("the fallback first, then the late webhook: one order, one sale, one stock commit, one discount use, one set of outbox topics", async () => {
    const usesBefore = await save10Uses();
    const c = await start(["SAVE10"]);
    stripe.pay(c, shop.orgId);
    await afterGrace(c);
    const before = await footprint(c);
    const answer = await status(c.sessionId);
    assert.equal(answer.status, 200);
    assert.equal(answer.body.state, "ready", "the fallback made the order");
    assert.ok(Number.isInteger(answer.body.orderNumber));
    const made = await footprint(c);
    assert.deepEqual([made.orders, made.sales, made.committed - before.committed], [1, 1, 2]);
    assert.equal(made.discountUses - usesBefore, 1, "the checkout's one use (taken when it started), and none more for its order");
    assert.deepEqual(topicsAdded(before, made), ORDER_TOPICS, "one event per topic, for this checkout's order");
    const [order] = await ordersOf(c);
    assert.deepEqual([order.financialStatus, order.capturedMinor, order.stripeCheckoutSessionId], ["paid", c.checkout.totalMinor, c.sessionId]);
    // The real webhook, late: it changes nothing.
    assert.equal((await deliver(app, shop.orgId, completed(c))).status, 200);
    assert.deepEqual(await footprint(c), made);
    const [checkout] = await t.db.select({ status: checkouts.status }).from(checkouts).where(eq(checkouts.id, c.checkout.id));
    assert.equal(checkout.status, "completed");
    // And the thank-you page shows the order.
    const page = await app.request(`/orders/thanks?session_id=${c.sessionId}`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), new RegExp(`#${order.number}`));
  });

  test("two questions at once: one Stripe read and one order", async () => {
    const c = await start();
    stripe.pay(c, shop.orgId);
    await afterGrace(c);
    stripe.retrieved.length = 0;
    const reads = stripe.holdReads(1);
    const both = Promise.all([status(c.sessionId), status(c.sessionId)]);
    try {
      await reads.wait(both);
    } finally {
      reads.open();
    }
    const answers = await both;
    assert.deepEqual(answers.map((a) => a.body.state), ["ready", "ready"]);
    assert.equal(stripe.retrieved.length, 1);
    assert.equal((await ordersOf(c)).length, 1);
  });

  test("two server processes at once: each may read once in its window, and the money moves once: one order, one sale, one stock commit, one discount use", async () => {
    const usesBefore = await save10Uses();
    const c = await start(["SAVE10"]);
    stripe.pay(c, shop.orgId);
    const other = makeApp();
    await status(c.sessionId, app);
    await status(c.sessionId, other);
    clock.now += GRACE_MS + 1;
    const before = await footprint(c);
    stripe.retrieved.length = 0;
    const reads = stripe.holdReads(2);
    const polls = [status(c.sessionId, app), status(c.sessionId, other)];
    try {
      await reads.wait(Promise.race(polls));
    } finally {
      reads.open();
    }
    const answers = await Promise.all(polls);
    assert.ok(stripe.retrieved.length <= 2, "at most one read per process in its window");
    assert.ok(answers.every((a) => a.status === 200), JSON.stringify(answers));
    const made = await footprint(c);
    assert.deepEqual([made.orders, made.sales, made.committed - before.committed, made.discountUses - usesBefore], [1, 1, 2, 1]);
    assert.deepEqual(topicsAdded(before, made), ORDER_TOPICS);
    assert.equal((await status(c.sessionId, other)).body.state, "ready", "each process's next question finds the order");
    assert.equal((await status(c.sessionId, app)).body.state, "ready");
  });

  test("an unpaid (processing) session makes no order, and is read at most once a window", async () => {
    const c = await start();
    stripe.pay(c, shop.orgId, { paymentStatus: "unpaid" });
    await afterGrace(c);
    stripe.retrieved.length = 0;
    assert.deepEqual((await status(c.sessionId)).body, { state: "processing" });
    assert.deepEqual((await status(c.sessionId)).body, { state: "processing" }, "inside the window: the last answer, no read");
    assert.equal(stripe.retrieved.length, 1);
    clock.now += WINDOW_MS;
    assert.deepEqual((await status(c.sessionId)).body, { state: "processing" });
    assert.equal(stripe.retrieved.length, 2);
    assert.equal((await ordersOf(c)).length, 0);
  });

  test("an open session keeps polling until Stripe confirms expiry", async () => {
    const c = await start();
    await afterGrace(c);
    assert.deepEqual((await status(c.sessionId)).body, { state: "unknown" });
    const url = `/orders/thanks?session_id=${c.sessionId}`;
    await expectConfirming(await app.request(url));
    await stripe.expireSession(c.sessionId);
    clock.now += WINDOW_MS;
    assert.deepEqual((await status(c.sessionId)).body, { state: "not_completed" });
    const final = await app.request(url);
    assert.equal(final.status, 200);
    assert.match(await final.text(), /you have not been charged/);
    assert.equal((await ordersOf(c)).length, 0);
  });

  const NOT_CHARGED = /Payment was not completed|not been charged/i;
  const POLLS = /pending\.js/;

  const expectConfirming = async (page: Response) => {
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.doesNotMatch(html, NOT_CHARGED);
    assert.doesNotMatch(html, /Your payment went through/);
    assert.match(html, /Confirming your payment/);
    assert.match(html, /waiting for confirmation of your payment/);
    assert.match(html, /href="http:\/\/store\.test\/cart"/);
    assert.match(html, POLLS);
  };

  const holdReply = (ctx: TestContext) => {
    const snapshot = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const retrieve = stripe.retrieveSession.bind(stripe);
    stripe.retrieveSession = async (id) => {
      const answer = await retrieve(id);
      snapshot.resolve();
      await release.promise;
      return answer;
    };
    ctx.after(() => release.resolve());
    return { wait: (request: Response | Promise<unknown>) => waitForBarrier(snapshot.promise, Promise.resolve(request), "Stripe session snapshot"), release: release.resolve };
  };

  const expectReceipt = async (page: Response, c: Started) => {
    assert.equal(page.status, 200);
    const html = await page.text();
    const [order] = await ordersOf(c);
    assert.ok(!NOT_CHARGED.test(html), "the page denied a committed payment");
    assert.ok(html.includes(`#${order.number}`), "the page shows the committed order");
  };

  test("a page request on another router gets the order committed during its read", async (ctx) => {
    const c = await start(["SAVE10"]);
    const other = makeApp();
    const url = `/orders/thanks?session_id=${c.sessionId}`;
    for (const router of [app, other]) await expectConfirming(await router.request(url));
    clock.now += GRACE_MS + 1;
    await expectConfirming(await app.request(url));
    await expectConfirming(await app.request(url));
    assert.equal((await status(c.sessionId)).body.state, "unknown");
    clock.now += WINDOW_MS;
    assert.equal((await status(c.sessionId)).body.state, "unknown");

    const held = holdReply(ctx);
    const swap = other.request(url);
    await held.wait(swap);
    stripe.pay(c, shop.orgId);
    assert.equal((await deliver(app, shop.orgId, completed(c))).status, 200);
    assert.equal((await footprint(c)).sales, 1);
    held.release();
    await expectReceipt(await swap, c);
    assert.equal(stripe.retrieved.length, 5);
  });

  for (const phase of ["grace", "fallback"]) {
    for (const endpoint of ["thanks", "status"]) {
      test(`/orders/${endpoint} during ${phase} keeps checking when payment follows the snapshot and the webhook follows the response`, async (ctx) => {
        const c = await start();
        const other = makeApp();
        if (phase === "fallback") {
          await status(c.sessionId, other);
          clock.now += GRACE_MS;
        }
        const held = holdReply(ctx);
        const response = other.request(`/orders/${endpoint}?session_id=${c.sessionId}`);
        await held.wait(response);
        stripe.pay(c, shop.orgId);
        held.release();
        const reply = await response;
        assert.equal(reply.status, 200);
        assert.equal(reply.headers.get("cache-control"), "no-store");
        if (endpoint === "thanks") await expectConfirming(reply);
        else assert.deepEqual(await reply.json(), { state: "unknown" });
        assert.equal((await deliver(app, shop.orgId, completed(c))).status, 200);
        assert.equal((await status(c.sessionId, other)).body.state, "ready");
        await expectReceipt(await other.request(`/orders/thanks?session_id=${c.sessionId}`), c);
      });
    }
  }

  test("a direct visit during grace sees a webhook committed after Stripe replies, before the page goes out", async (ctx) => {
    const c = await start();
    const held = holdReply(ctx);
    const page = app.request(`/orders/thanks?session_id=${c.sessionId}`);
    await held.wait(page);
    stripe.pay(c, shop.orgId);
    // The restricted harness routes app queries to a different pool than t.pool.
    // Intercept the next read on either login and keep its original receiver.
    const query = TenantPool.prototype.query;
    ctx.mock.method(TenantPool.prototype, "query", async function (this: typeof t.pool, config: string | { text: string }, values: unknown[]) {
      assert.equal((await deliver(app, shop.orgId, completed(c))).status, 200);
      return Reflect.apply(query, this, [config, values]);
    }, { times: 1 });
    held.release();
    await expectReceipt(await page, c);
    assert.equal(stripe.retrieved.length, 1);
  });

  for (const snapshot of ["open", "expired"]) {
    test(`status returns ready when a webhook commits during an ${snapshot} Stripe read`, async (ctx) => {
      const c = await start();
      await afterGrace(c);
      if (snapshot === "expired") await stripe.expireSession(c.sessionId);
      const held = holdReply(ctx);
      const poll = status(c.sessionId);
      await held.wait(poll);
      stripe.pay(c, shop.orgId);
      assert.equal((await deliver(app, shop.orgId, completed(c))).status, 200);
      held.release();
      const answer = await poll;
      assert.deepEqual([answer.status, answer.body.state], [200, "ready"]);
      assert.equal(stripe.retrieved.length, 2);
    });
  }

  test("while the webhook waits for the cart, an older open reply keeps confirming", async (ctx) => {
    const c = await start();
    await afterGrace(c);
    const held = holdReply(ctx);
    const page = app.request(`/orders/thanks?session_id=${c.sessionId}`);
    await held.wait(page);
    stripe.pay(c, shop.orgId);
    const client = await t.pool.connect();
    await client.query("begin");
    await client.query("select id from base.cm__carts where org_id = $1 and id = $2 for update", [shop.orgId, c.cart.id]);
    const hook = deliver(app, shop.orgId, completed(c));
    try {
      held.release();
      await expectConfirming(await page);
    } finally {
      await client.query("commit");
      client.release();
      assert.equal((await hook).status, 200);
    }
    assert.equal((await status(c.sessionId)).body.state, "ready");
  });

  test("an open reply held past its window keeps polling until a fresh read", async (ctx) => {
    const c = await start();
    await afterGrace(c);
    const held = holdReply(ctx);
    const page = app.request(`/orders/thanks?session_id=${c.sessionId}`);
    await held.wait(page);
    clock.now += WINDOW_MS;
    stripe.pay(c, shop.orgId);
    held.release();
    await expectConfirming(await page);
    assert.equal((await status(c.sessionId)).body.state, "ready");
  });

  for (const [when, count] of [["before", 1], ["after", 1], ["after", 8]] as const) {
    test(`a held open reply keeps the paid page and ${count} later poll(s) waiting, webhook ${when} release`, async (ctx) => {
      const c = await start(["SAVE10"]);
      assert.equal(c.checkout.totalMinor, 2300n);
      const url = `/orders/thanks?session_id=${c.sessionId}`;
      await expectConfirming(await app.request(url));
      clock.now += 5_200;

      const held = holdReply(ctx);
      const refresh = app.request(url);
      await held.wait(refresh);
      stripe.pay(c, shop.orgId);

      const page = app.request(url);
      const statuses: number[] = [];
      ctx.mock.method(globalThis, "fetch", async (path: string) => {
        const res = await app.request(path);
        statuses.push(res.status);
        return res;
      });
      const polls = Promise.all(Array.from({ length: count }, () => pollOrderStatus(c.sessionId, { deadlineMs: 400 })));
      await new Promise((resolve) => setTimeout(resolve, 600));
      const webhook = async () => {
        assert.equal((await deliver(app, shop.orgId, completed(c))).status, 200);
        assert.equal((await ordersOf(c)).length, 1);
      };
      if (when === "before") await webhook();
      held.release();
      if (when === "before") await expectReceipt(await refresh, c);
      else await expectConfirming(await refresh);
      const answers = await polls;
      assert.deepEqual(statuses, Array(count).fill(200));
      assert.deepEqual(answers.map((a) => [a.state, a.timedOut]), Array(count).fill(["unknown", true]));
      await expectConfirming(await page);
      assert.equal(stripe.retrieved.length, 2, "one initial look and one shared read");
      if (when === "after") await webhook();
      assert.equal((await status(c.sessionId)).body.state, "ready");
    });
  }

  test("an open answer is not final: a shopper who pays inside the window keeps waiting on the page, and the next read makes the order", async () => {
    const c = await start();
    // The shopper is back on the page while Stripe still says open: inside the grace the page asks Stripe and says what it says.
    const first = await app.request(`/orders/thanks?session_id=${c.sessionId}`);
    await expectConfirming(first);
    clock.now += 5_200;
    assert.deepEqual((await status(c.sessionId)).body, { state: "unknown" }, "a fresh read of an open session");
    // The shopper pays 1.5 s later. The webhook is late, and the next read is not allowed yet.
    stripe.pay(c, shop.orgId);
    clock.now += 1_500;
    stripe.retrieved.length = 0;
    const cached = await status(c.sessionId);
    assert.equal(cached.status, 200);
    assert.equal(cached.body.state, "unknown");
    await expectConfirming(await app.request(`/orders/thanks?session_id=${c.sessionId}`));
    assert.deepEqual(stripe.retrieved, [], "both answers came from the window, not from Stripe");
    clock.now += WINDOW_MS;
    assert.equal((await status(c.sessionId)).body.state, "ready", "the next allowed read sees the payment and makes the order");
    assert.equal((await ordersOf(c)).length, 1);
  });

  test("past the cap of reads an open answer stays not final: the page never says not charged on a cached answer", async () => {
    const c = await start();
    await afterGrace(c);
    for (let i = 0; i < MAX_READS; i++) {
      assert.equal((await status(c.sessionId)).body.state, "unknown", "each fresh read of an open session");
      clock.now += WINDOW_MS;
    }
    stripe.pay(c, shop.orgId);
    stripe.retrieved.length = 0;
    assert.equal((await status(c.sessionId)).body.state, "unknown");
    await expectConfirming(await app.request(`/orders/thanks?session_id=${c.sessionId}`));
    assert.deepEqual(stripe.retrieved, [], "the cap holds");
  });

  test("a session Stripe says names another checkout is not fulfilled for either checkout", async () => {
    const mine = await start();
    const theirs = await start();
    stripe.pay(mine, shop.orgId, { checkoutId: theirs.checkout.id });
    await afterGrace(mine);
    const answer = await status(mine.sessionId);
    assert.deepEqual([answer.status, answer.body], [200, { state: "paid" }]);
    assert.equal((await ordersOf(mine)).length, 0);
    assert.equal((await ordersOf(theirs)).length, 0);
  });

  test("a session of another org's checkout is not read on a server bound to one payments shop", async () => {
    const otherShop = await seedShop(t.db);
    const foreign = await beginCheckout(app, otherShop, stripe, [{ variant: otherShop.B, quantity: 1 }]);
    stripe.pay(foreign, otherShop.orgId);
    const bound = new Hono();
    bound.use("/orders/*", (_ctx, next) => withOrg(shop.orgId, next));
    bound.route("/", checkoutRoutes(t.db, fakeDeps(stripe, { paymentsShop: shop.orgId }), undefined, { reconcile: { now: () => clock.now } }));
    await bound.request(`/orders/status?session_id=${foreign.sessionId}`);
    clock.now += GRACE_MS + 1;
    stripe.retrieved.length = 0;
    const res = await bound.request(`/orders/status?session_id=${foreign.sessionId}`);
    assert.equal(res.status, 404);
    assert.deepEqual(stripe.retrieved, []);
    assert.equal((await ordersOf(foreign)).length, 0);
  });

  test("Stripe down: the page answers as today (unknown, still polling), never a 500, and the next window recovers", async () => {
    const c = await start();
    stripe.pay(c, shop.orgId);
    await afterGrace(c);
    stripe.failRetrieve = true;
    const down = await status(c.sessionId);
    assert.deepEqual([down.status, down.body], [200, { state: "unknown" }]);
    const page = await app.request(`/orders/thanks?session_id=${c.sessionId}`);
    assert.equal(page.status, 503, "the confirming page, as when Stripe cannot be asked today");
    assert.match(await page.text(), /Checking your payment/);
    assert.equal((await ordersOf(c)).length, 0);
    stripe.failRetrieve = false;
    clock.now += WINDOW_MS;
    assert.equal((await status(c.sessionId)).body.state, "ready");
  });

  test("a hard cap of reads per checkout", async () => {
    const c = await start();
    stripe.pay(c, shop.orgId, { paymentStatus: "unpaid" });
    await afterGrace(c);
    stripe.retrieved.length = 0;
    for (let i = 0; i < MAX_READS + 5; i++) {
      assert.deepEqual((await status(c.sessionId)).body, { state: "processing" });
      clock.now += WINDOW_MS;
    }
    assert.equal(stripe.retrieved.length, MAX_READS);
  });

  test("the local deadline cannot settle a session Stripe still reports as open", async () => {
    const c = await start();
    await afterGrace(c);
    clock.now = c.checkout.expiresAt.getTime() + 1;
    assert.deepEqual((await status(c.sessionId)).body, { state: "unknown" });
    await expectConfirming(await app.request(`/orders/thanks?session_id=${c.sessionId}`));
  });

  test("a checkout past its session's lifetime is never fulfilled by the fallback", async () => {
    const c = await start();
    stripe.pay(c, shop.orgId);
    await afterGrace(c);
    const [row] = await t.db.select({ expiresAt: checkouts.expiresAt }).from(checkouts).where(eq(checkouts.id, c.checkout.id));
    clock.now = row.expiresAt.getTime() + 1;
    assert.deepEqual((await status(c.sessionId)).body, { state: "paid" }, "the answer of today");
    assert.equal((await ordersOf(c)).length, 0);
  });

  // An order the fallback makes is sent at once, as one the webhook makes is mailed at once: its confirmation, and the
  // shop's webhook subscribers' orders/create, without waiting for the cron. On a shop of its own, so no other test's order is sent.
  test("an order the fallback makes is mailed and sent to the shop's webhook subscribers at once, once", async () => {
    const own = await seedShop(t.db);
    await t.db.update(inventoryLevels).set({ onHand: 100 }).where(and(eq(inventoryLevels.orgId, own.orgId), eq(inventoryLevels.variantId, own.B.id)));
    const topics: string[] = [];
    const events = {
      key: "webhook-test-fixture", allowInsecure: false,
      fetch: (async (_url: unknown, init?: RequestInit) => { topics.push(new Headers(init?.headers).get("x-shopify-topic") ?? ""); return new Response(null, { status: 204 }); }) as typeof fetch,
    };
    await withTx(t.db, (tx) => createSubscription(tx, own.orgId, events, subscriptionInput({ topic: "orders/create", webhookSubscription: { callbackUrl: "https://hooks.example.test/orders" } }, events), true));
    const mails: { to: string; subject: string }[] = [];
    const email: EmailDeps = { from: "Test shop <orders@shop.example>", transport: { name: "smtp", send: async (m: { to: string; subject: string }) => { mails.push({ to: m.to, subject: m.subject }); } }, allowedRecipients: null, publicUrl: "http://archway.test" } as EmailDeps;
    // The earlier tests' orders queued mail that no transport sent: send it nowhere first, so the mailbox holds only this order's.
    await deliverEmails(t.db, { ...email, transport: { name: "smtp", send: async () => {} } } as EmailDeps, {});
    const a = new Hono();
    a.use("/orders/*", (_ctx, next) => withOrg(own.orgId, next));
    a.route("/", checkoutRoutes(t.db, fakeDeps(stripe), email, { reconcile: { now: () => clock.now }, events }));
    const c = await beginCheckout(a, own, stripe, [{ variant: own.B, quantity: 1 }]);
    stripe.pay(c, own.orgId);
    await status(c.sessionId, a);
    clock.now += GRACE_MS + 1;
    const answer = (await status(c.sessionId, a)).body;
    assert.equal(answer.state, "ready", JSON.stringify(answer));
    await settleWebhookDeliveries();
    await settleBackgroundEmails();
    assert.deepEqual(topics, ["orders/create"], "the subscriber has the order without the cron");
    assert.deepEqual(mails.map((m) => m.subject), [`Order #${answer.orderNumber} confirmed`], "one confirmation, to the buyer Stripe names");
    clock.now += WINDOW_MS + 1;
    await status(c.sessionId, a);
    await settleWebhookDeliveries();
    assert.deepEqual(topics, ["orders/create"], "asking again sends nothing twice");
    assert.equal(mails.length, 1);
  });
});

describe("/orders/status through the production router on a small database pool", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  const unmute = setLogSink(() => {});
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  before(async () => {
    t = await testDatabase("status_pool");
    shop = await seedShop(t.db);
    await t.db.update(inventoryLevels).set({ onHand: 1000 }).where(eq(inventoryLevels.variantId, shop.B.id));
  });
  after(async () => { await t.drop(); unmute(); });

  test("while three shoppers' Stripe reads are slow, an unrelated webhook on a pool of 3 is answered without waiting for them", async () => {
    const stripe = new ReadingStripe();
    const { pool, db } = createDb(t.url, 3, { connectionTimeoutMillis: 4_000 });
    try {
      const app = new Hono();
      app.onError((err, c) => c.text(String(err), 500));
      app.use("/orders/*", (_ctx, next) => withOrg(shop.orgId, next));
      app.route("/", checkoutRoutes(db, fakeDeps(stripe), undefined, { reconcile: { graceMs: 0 } }));
      app.route("/", webhookRoutes(db, fakeDeps(stripe)));
      const setup = testApp(t.db, fakeDeps(stripe));
      const paid = [];
      for (let i = 0; i < 4; i++) {
        const c = await beginCheckout(setup, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
        stripe.pay(c, shop.orgId);
        paid.push(c);
      }
      const hooked = paid.pop()!;
      const reads = stripe.holdReads(3);
      const polls = paid.map((c) => app.request(`/orders/status?session_id=${c.sessionId}`));
      let first;
      let hook;
      try {
        await reads.wait(Promise.race(polls));
        assert.equal(stripe.retrieved.length, 3, "the three reads are under way");
        hook = deliver(app, shop.orgId, stripeEvent("checkout.session.completed", stripe.session(hooked, shop.orgId)));
        first = await Promise.race([hook.then((r) => r.status), sleep(1_500).then(() => "still waiting")]);
      } finally {
        reads.open();
      }
      const answers = await Promise.all(polls);
      await hook;
      assert.equal(first, 200, "the webhook needs no connection a Stripe read holds");
      assert.deepEqual(await Promise.all(answers.map(async (r) => (await r.json() as { state: string }).state)), ["ready", "ready", "ready"]);
    } finally {
      await pool.end();
    }
  });

  // The Vercel pool is 3 (src/server.ts). Three paid sessions whose webhooks are late read Stripe at once, and a fourth shopper asks meanwhile.
  for (const max of [3, 2, 1]) {
    test(`a pool of ${max}: three recoveries at once never leave a fourth shopper with an error, and every paid checkout gets its order`, async () => {
      const stripe = new ReadingStripe();
      const { pool, db } = createDb(t.url, max, { connectionTimeoutMillis: 4_000 });
      try {
        const app = await createShopApp(db, { env: {}, forShop(_orgId, checkout) { checkout.stripe = stripe; } });
        const setup = testApp(t.db, fakeDeps(stripe));
        const paid = [];
        for (let i = 0; i < 3; i++) paid.push(await beginCheckout(setup, shop, stripe, [{ variant: shop.B, quantity: 1 }]));
        const fourth = await beginCheckout(setup, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
        for (const c of [...paid, fourth]) stripe.pay(c, shop.orgId);
        const ask = async (sessionId: string) => {
          const res = await app.request(`/orders/status?session_id=${sessionId}`);
          return { status: res.status, state: res.status === 200 ? (await res.json() as { state: string }).state : await res.text() };
        };
        for (const c of paid) assert.equal((await ask(c.sessionId)).status, 200, "the first look starts the grace");
        await sleep(GRACE_MS + 100);
        stripe.retrieved.length = 0;
        const reads = stripe.holdReads(Math.min(3, max));
        const three = paid.map((c) => ask(c.sessionId));
        let late;
        try {
          await reads.wait(Promise.race(three));
          late = ask(fourth.sessionId);
          await sleep(75);
        } finally {
          reads.open();
        }
        const answers = await Promise.all([...three, late]);
        assert.deepEqual(answers.map((a) => a.status), [200, 200, 200, 200], JSON.stringify(answers));
        for (const a of answers) assert.ok(["ready", "paid", "unknown"].includes(a.state), a.state);
        const made = await Promise.all(paid.map((c) => t.db.select({ id: orders.id }).from(orders).where(and(eq(orders.orgId, shop.orgId), eq(orders.checkoutId, c.checkout.id)))));
        if (max === 3) {
          assert.deepEqual(answers.slice(0, 3).map((a) => a.state), ["ready", "ready", "ready"]);
          assert.deepEqual(made.map((m) => m.length), [1, 1, 1], "each recovery made its order");
        } else {
          for (const m of made) assert.ok(m.length <= 1);
        }
      } finally {
        await pool.end();
      }
    });
  }
});
