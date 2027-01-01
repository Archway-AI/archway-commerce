import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { appendServerTiming, formatServerTiming, serverTimingEnabled } from "../ops/server-timing.ts";
import { makeAppRole } from "../db/rls-test-support.ts";
import { settingsFromEnv, withShopSettings } from "../shop/settings.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import { recordOrderCommit } from "./order-timing.ts";
import { withOrg } from "../db/org-scope.ts";
import { checkoutBlocks, checkouts, orders } from "../db/schema.ts";
import { settleBackgroundDeliveries } from "../webhooks/outbox.ts";
import { agentHarness } from "./agent-harness.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, newCart, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";

function configure(t: TestContext, overrides: NodeJS.ProcessEnv) {
  const env = {
    ARCHWAY_SERVER_TIMING: "1", ARCHWAY_ENV: "loadtest", NODE_ENV: "production",
    ARCHWAY_ALLOW_LIVE_STRIPE: undefined, VERCEL_ENV: undefined, STRIPE_SECRET_KEY: undefined, ...overrides,
  };
  for (const [key, value] of Object.entries(env)) {
    const prior = process.env[key];
    t.after(() => {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test("Server-Timing validates durations and preserves other metrics", async (t) => {
  configure(t, {});
  for (const invalid of [-1, Infinity, -Infinity, NaN]) {
    assert.throws(() => formatServerTiming("checkout-blocks", invalid), RangeError);
  }
  assert.equal(formatServerTiming("checkout-blocks", 0), "checkout-blocks;dur=0.00");
  const app = new Hono();
  app.get("/", (c) => {
    c.header("Server-Timing", "cache;dur=1");
    appendServerTiming(c, "checkout-blocks", 12.347);
    return c.text("ok");
  });
  assert.equal((await app.request("/")).headers.get("Server-Timing"), "cache;dur=1, checkout-blocks;dur=12.35");
});

const cases: { name: string; env: NodeJS.ProcessEnv; enabled?: boolean; restricted?: boolean; failWrite?: boolean }[] = [
  { name: "unset flag", env: { ARCHWAY_SERVER_TIMING: undefined } },
  { name: "nonliteral flag", env: { ARCHWAY_SERVER_TIMING: "true" } },
  { name: "missing environment", env: { ARCHWAY_ENV: undefined } },
  { name: "empty environment", env: { ARCHWAY_ENV: "" } },
  { name: "unknown environment", env: { ARCHWAY_ENV: "canary" } },
  { name: "production", env: { ARCHWAY_ENV: "  PrOdUcTiOn " } },
  { name: "preview", env: { ARCHWAY_ENV: "preview" } },
  { name: "Vercel production", env: { VERCEL_ENV: "production" } },
  { name: "Vercel preview", env: { VERCEL_ENV: " Preview ", ARCHWAY_ENV: "staging" } },
  { name: "live Stripe key", env: { STRIPE_SECRET_KEY: "sk_live_fixture" } },
  { name: "restricted live Stripe key", env: { STRIPE_SECRET_KEY: "rk_live_fixture" } },
  { name: "live Stripe allowed", env: { ARCHWAY_ENV: "staging", ARCHWAY_ALLOW_LIVE_STRIPE: "1" } },
  { name: "restricted loadtest", env: {}, enabled: true, restricted: true },
  { name: "restricted post-commit write failure", env: {}, enabled: true, restricted: true, failWrite: true },
  { name: "loadtest", env: {}, enabled: true },
  { name: "staging", env: { ARCHWAY_ENV: " StAgInG " }, enabled: true },
  { name: "test", env: { ARCHWAY_ENV: "test" }, enabled: true },
  { name: "post-commit write failure", env: {}, enabled: true, failWrite: true },
];

for (const { name, env, restricted, enabled = false, failWrite = false } of cases) {
  test(`checkout and order Server-Timing, ${name}`, async (t) => {
    configure(t, env);
    assert.equal(serverTimingEnabled(), enabled);
    const fixture = await testDatabase("servertiming");
    t.after(() => settleBackgroundDeliveries());
    const db = restricted ? (await makeAppRole(t, fixture, { grantAll: true, max: 5 })).roleDb.db : fixture.db;
    if (!restricted) t.after(() => fixture.drop());
    const shop = await seedShop(fixture.db);
    const { orgId } = shop;
    const app = testApp(db, fakeDeps(new FakeStripe()));
    // Each page assigns a distinct experiment inside pageBlocks. Only COMMIT runs the deferred order trigger.
    // The two delays give the observations a known lower bound even on a warm database.
    await fixture.db.insert(checkoutBlocks).values({
      orgId, version: 1,
      blocks: ["before_pay_button", "thank_you_after_details"].map((slot) => ({
        id: slot, slot, type: "control_holdout", enabled: true, order: 1,
        experiment: { experimentId: slot, variantKey: "control" },
      })),
    });
    if (enabled) await fixture.pool.query(`
      create function delay_observation() returns trigger language plpgsql as $$
      begin
        perform pg_sleep(0.05);
        return new;
      end $$;
      create trigger delay_assignment before update of checkout_experiments on base.cm__checkouts
        for each row execute function delay_observation();
      create constraint trigger delay_commit after insert on base.cm__orders
        deferrable initially deferred for each row execute function delay_observation();
    `);
    // Sequence advances survive rollback, so a null sample alone cannot mask a skipped failure injection.
    if (failWrite) await fixture.pool.query(`
      create sequence timing_attempts;
      grant usage on sequence timing_attempts to public;
      create function reject_timing() returns trigger language plpgsql as $$
      begin
        perform nextval('timing_attempts');
        raise exception 'injected post-commit telemetry failure';
      end $$;
      create trigger fail_timing before update of commit_duration_ms on base.cm__orders
        for each row execute function reject_timing();
    `);
    function timing(response: Response, metric: string, expected = enabled) {
      assert.equal(response.status, 200);
      const header = response.headers.get("Server-Timing");
      if (!expected) {
        assert.equal(header, null);
        return;
      }
      assert.ok(header);
      const [name, duration] = header.split(";dur=");
      assert.equal(name, metric);
      assert.match(duration, /^\d+\.\d{2}$/);
      assert.ok(Number(duration) >= 50, `${header} missed the database delay`);
    }

    const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }]);
    timing(await withOrg(orgId, () => app.request(`/checkout/${cart.token}?key=${cart.key}`)), "checkout-blocks");
    const [checkout] = await fixture.db.select().from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.cartId, cart.id)));
    const sessionId = checkout.stripeSessionId!;
    const session = sessionObject({ checkoutId: checkout.id, orgId, sessionId, amountTotal: Number(checkout.totalMinor) });
    const event = stripeEvent("checkout.session.completed", session);
    const webhook = await deliver(app, orgId, event);
    timing(webhook, "order-commit");
    assert.deepEqual(await webhook.json(), { received: true, receipt: "processed" });
    if (failWrite) assert.equal((await fixture.pool.query("select is_called from timing_attempts")).rows[0].is_called, true);
    const readOrder = () => withOrg(orgId, async () => (await db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.checkoutId, checkout.id))))[0]);
    const order = await readOrder();
    if (enabled && !failWrite) {
      assert.ok(order.commitDurationMs !== null && order.commitDurationMs >= 50);
      assert.equal(webhook.headers.get("Server-Timing"), `order-commit;dur=${order.commitDurationMs.toFixed(2)}`);
    } else {
      assert.equal(order.commitDurationMs, null);
    }

    const fresh = testApp(db, fakeDeps(new FakeStripe()));
    const get = (path: string) => withOrg(orgId, () => fresh.request(`/orders/${path}?session_id=${sessionId}`));
    const poll = await get("status");
    timing(poll, "order-commit", enabled && !failWrite);
    if (!failWrite) assert.equal(poll.headers.get("Server-Timing"), webhook.headers.get("Server-Timing"));
    assert.deepEqual(await poll.json(), { state: "ready", orderNumber: order.number });
    timing(await get("thanks"), "checkout-blocks");

    // Both the receipt deduplication path and ensureOrder's existing-order path must preserve the original sample.
    for (const repeated of [event, stripeEvent("checkout.session.completed", session)]) {
      const response = await deliver(app, orgId, repeated);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Server-Timing"), null);
      assert.equal((await readOrder()).commitDurationMs, order.commitDurationMs);
    }
    if (restricted && !failWrite) {
      assert.equal(await recordOrderCommit(db, orgId, order.id, 0), undefined);
      assert.equal((await readOrder()).commitDurationMs, order.commitDurationMs);
      const live = settingsFromEnv({ STRIPE_SECRET_KEY: "sk_live_fixture" });
      const hidden = await withShopSettings(orgId, live, () => get("status"));
      timing(hidden, "order-commit", false);
    }
    if (enabled) {
      process.env.ARCHWAY_ENV = "production";
      assert.equal((await get("status")).headers.get("Server-Timing"), null, "production must also hide previously stored samples");
    }
  });
}

for (const outcome of ["succeeded", "failed"] as const) {
  test(`an async payment that ${outcome} can create the order before the completion event`, async (t) => {
    configure(t, {});
    const fixture = await testDatabase("timingasync");
    t.after(async () => { await settleBackgroundDeliveries(); await fixture.drop(); });
    const shop = await seedShop(fixture.db);
    const stripe = new FakeStripe();
    const app = testApp(fixture.db, fakeDeps(stripe));
    const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const session = sessionObject({
      checkoutId: checkout.id, orgId: shop.orgId, sessionId, amountTotal: Number(checkout.totalMinor),
      paymentStatus: outcome === "failed" ? "unpaid" : "paid",
    });
    const response = await deliver(app, shop.orgId, stripeEvent(`checkout.session.async_payment_${outcome}`, session));
    assert.equal(response.status, 200);
    const [order] = await fixture.db.select().from(orders).where(eq(orders.checkoutId, checkout.id));
    assert.ok(order.commitDurationMs && order.commitDurationMs > 0);
    assert.equal(response.headers.get("Server-Timing"), formatServerTiming("order-commit", order.commitDurationMs));
  });
}

test("a free browser checkout reports its committed order on the redirect", async (t) => {
  configure(t, {});
  const fixture = await testDatabase("timingfree");
  t.after(async () => { await settleBackgroundDeliveries(); await fixture.drop(); });
  const shop = await seedShop(fixture.db, { flatShippingMinor: 0n });
  await fixture.pool.query("update base.cm__variants set requires_shipping = false where org_id = $1", [shop.orgId]);
  const app = testApp(fixture.db, fakeDeps(new FakeStripe()));
  const cart = await newCart(shop, [{ variant: shop.B, quantity: 1 }], ["FREE"], "free@example.com");
  const review = await withOrg(shop.orgId, () => app.request(`/checkout/${cart.token}?key=${cart.key}`));
  assert.equal(review.status, 200);
  const html = await review.text();
  const action = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(html)?.[1] ?? "";
  const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(html)?.[1] ?? "";
  const response = await withOrg(shop.orgId, () => app.request(action, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
    body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
  }));
  assert.equal(response.status, 303);
  const [order] = await fixture.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
  assert.ok(order.commitDurationMs && order.commitDurationMs > 0);
  assert.equal(response.headers.get("Server-Timing"), formatServerTiming("order-commit", order.commitDurationMs));
});

test("a direct checkout stores the order transaction duration", async (t) => {
  configure(t, {});
  const h = await agentHarness("timingdirect");
  t.after(() => h.close());
  const created = await h.acpCreate();
  const done = await h.acpComplete(created.json.id as string, "spt_test_timing");
  assert.equal(done.json.status, "completed");
  const [order] = await h.t.db.select().from(orders).where(eq(orders.orgId, h.shop.orgId));
  assert.ok(order.commitDurationMs && order.commitDurationMs > 0);
});

test("order-commit includes the wait for checkout counter preallocation", async (t) => {
  configure(t, {});
  const fixture = await testDatabase("timingcounters");
  t.after(async () => { await settleBackgroundDeliveries(); await fixture.drop(); });
  const { db, pool } = fixture;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const app = testApp(db, fakeDeps(stripe));
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  const session = sessionObject({ checkoutId: checkout.id, orgId, sessionId, amountTotal: Number(checkout.totalMinor) });
  const blocker = await pool.connect();
  let webhook;
  try {
    await blocker.query("begin");
    const locked = await blocker.query("select org_id from base.cm__shop_counters where org_id = $1 for update", [orgId]);
    assert.equal(locked.rowCount, 1);
    webhook = deliver(app, orgId, stripeEvent("checkout.session.completed", session));
    const deadline = performance.now() + 5000;
    while (true) {
      const waiting = await blocker.query(`
        select 1 from pg_locks
        where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
      `);
      if (waiting.rowCount) break;
      assert.ok(performance.now() < deadline, "webhook never waited on the counter row");
      await blocker.query("select pg_sleep(0.005)");
    }
    await blocker.query("select pg_sleep(0.060)");
  } finally {
    await blocker.query("rollback");
    blocker.release();
  }
  const response = await webhook;
  assert.deepEqual(await response.json(), { received: true, receipt: "processed" });
  const [order] = await db.select().from(orders).where(eq(orders.checkoutId, checkout.id));
  const header = response.headers.get("Server-Timing");
  assert.ok(order.commitDurationMs !== null && order.commitDurationMs >= 50, `stored ${order.commitDurationMs} ms, header ${header}`);
  assert.equal(header, `order-commit;dur=${order.commitDurationMs.toFixed(2)}`);
});

test("a signed live event creates an order without timing even when staging timing is enabled", async (t) => {
  configure(t, { ARCHWAY_ENV: "staging" });
  const fixture = await testDatabase("timinglive");
  t.after(async () => { await settleBackgroundDeliveries(); await fixture.drop(); });
  const { db } = fixture;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const stripe = new FakeStripe();
  const deps = fakeDeps(stripe);
  const app = testApp(db, deps);
  const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  const session = sessionObject({ checkoutId: checkout.id, orgId, sessionId, amountTotal: Number(checkout.totalMinor) });
  const event = { ...stripeEvent("checkout.session.completed", session), livemode: true };
  const response = await deliver(webhookRoutes(db, deps, undefined, { livemode: true }), orgId, event);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { received: true, receipt: "processed" });
  assert.equal(response.headers.get("Server-Timing"), null);
  const [order] = await db.select().from(orders).where(eq(orders.checkoutId, checkout.id));
  assert.equal(order.commitDurationMs, null);
  const poll = await withOrg(orgId, () => app.request(`/orders/status?session_id=${sessionId}`));
  assert.deepEqual(await poll.json(), { state: "ready", orderNumber: order.number });
  assert.equal(poll.headers.get("Server-Timing"), null);
});

for (const scenario of ["late sample", "missing sample", "production"] as const) {
  test(`ready order status with a null commit duration, ${scenario}`, async (t) => {
    configure(t, { ARCHWAY_ENV: "production" }); // Create a real paid order without recording a sample.
    const fixture = await testDatabase("timingpoll");
    t.after(() => settleBackgroundDeliveries());
    const { db } = (await makeAppRole(t, fixture, { grantAll: true })).roleDb;
    const shop = await seedShop(fixture.db);
    const { orgId } = shop;
    const stripe = new FakeStripe();
    const app = testApp(db, fakeDeps(stripe));
    const { checkout, sessionId } = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    const session = sessionObject({ checkoutId: checkout.id, orgId, sessionId, amountTotal: Number(checkout.totalMinor) });
    const webhook = await deliver(app, orgId, stripeEvent("checkout.session.completed", session));
    assert.equal(webhook.status, 200);
    await settleBackgroundDeliveries();
    const [order] = await fixture.db.select().from(orders).where(eq(orders.checkoutId, checkout.id));
    assert.equal(order.commitDurationMs, null);

    if (scenario !== "production") process.env.ARCHWAY_ENV = "staging";
    const reads = t.mock.method(db, "select");
    const started = performance.now();
    const poll = withOrg(orgId, () => app.request(`/orders/status?session_id=${sessionId}`));
    if (scenario === "late sample") {
      await delay(40);
      assert.equal(await recordOrderCommit(fixture.db, orgId, order.id, 123.25), 123.25);
    }
    const response = await poll;
    const elapsed = performance.now() - started;
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { state: "ready", orderNumber: order.number });
    assert.equal(response.headers.get("Server-Timing"), scenario === "late sample" ? "order-commit;dur=123.25" : null);
    assert.ok(elapsed < 500, `status took ${elapsed} ms`);
    // Session resolution reads the checkout and the order once each.
    if (scenario === "production") assert.equal(reads.mock.callCount(), 2);
    else assert.ok(reads.mock.callCount() > 2 && reads.mock.callCount() <= 6);
  });
}
