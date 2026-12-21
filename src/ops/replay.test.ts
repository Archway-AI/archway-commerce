import assert from "node:assert/strict";
import { after, before, beforeEach, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { beginCheckout, chargeObject, deliver, FakeStripe, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import type { StripeEvent } from "../checkout/stripe.ts";
import { orders, providerEvents } from "../db/schema.ts";
import { keepFailedEvent } from "../webhooks/stripe.ts";
import { opsHealth } from "./health.ts";
import { setLogSink } from "./log.ts";
import { replayStripeEvents } from "./replay.ts";

describe("stored Stripe receipt replay", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: FakeStripe;
  let app: ReturnType<typeof testApp>;
  let restore: () => void;
  before(async () => {
    restore = setLogSink(() => {});
    t = await testDatabase("replay");
  });
  after(async () => { await t?.drop(); restore(); });
  beforeEach(async () => {
    shop = await seedShop(t.db);
    stripe = new FakeStripe();
    app = testApp(t.db, fakeDeps(stripe));
  });

  const keep = (event: StripeEvent) => t.db.insert(providerEvents).values({ orgId: shop.orgId, provider: "stripe", eventId: event.id, type: event.type, payload: event });
  const replay = (...eventIds: string[]) => replayStripeEvents(t.db, { stripe }, { orgId: shop.orgId, eventIds });
  const rowOf = async (eventId: string) => (await t.db.select().from(providerEvents).where(eq(providerEvents.eventId, eventId)))[0];
  const begin = () => beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
  const session = (c: Awaited<ReturnType<typeof begin>>) => sessionObject({ checkoutId: c.checkout.id, sessionId: c.sessionId, orgId: shop.orgId, amountTotal: Number(c.checkout.totalMinor) });

  test("automatic replay waits 2s then 10s, alerts once at the cap, and a fresh delivery resets it", async (ctx) => {
    ctx.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_waiting", orgId: shop.orgId, amountRefunded: 100 }));
    await keep(event);
    const orgId = shop.orgId;
    const options = { orgId, backoffSeconds: [2, 10, 30], maxAttempts: 3 };
    const run = async () => (await replayStripeEvents(t.db, { stripe }, options))[0];
    const counts = async () => (await opsHealth(t.db, { orgId })).stripeEvents;
    const alerts: Record<string, unknown>[] = [];
    ctx.after(setLogSink((line) => {
      const entry = JSON.parse(line);
      if (entry.event === "stripe.webhook.dead_letter") alerts.push(entry);
    }));
    assert.deepEqual(await replayStripeEvents(t.db, { stripe }, { ...options, deadline: Date.now() }), []);
    assert.deepEqual(await counts(), { pending: 1, retrying: 0, deadLettered: 0 });
    assert.equal((await run()).result, "failed");
    ctx.mock.timers.tick(1999);
    assert.equal((await run()).result, "skipped");
    ctx.mock.timers.tick(1);
    assert.equal((await run()).result, "failed");
    ctx.mock.timers.tick(9999);
    assert.equal((await run()).result, "skipped");
    assert.deepEqual(await counts(), { pending: 0, retrying: 1, deadLettered: 0 });
    ctx.mock.timers.tick(1);
    const failed = await run();
    assert.equal(failed.deadLettered, true);
    assert.deepEqual(await counts(), { pending: 0, retrying: 0, deadLettered: 1 });
    ctx.mock.timers.tick(60_000);
    assert.equal((await run()).result, "skipped");
    const history = async () => ((await rowOf(event.id)).payload as { archway_replay?: { deadLetteredAt: string } }).archway_replay;
    const when = (await history())?.deadLetteredAt;
    assert.ok(when && Number.isFinite(Date.parse(when)));
    assert.equal((await replay(event.id))[0].result, "failed");
    assert.equal((await history())?.deadLetteredAt, when);
    assert.equal(alerts.length, 1);
    assert.partialDeepStrictEqual(alerts[0], { level: "error", eventId: event.id, orgId, type: event.type, attempts: 3, reason: failed.error });
    await keepFailedEvent(t.db, orgId, event, "fresh failure");
    assert.equal(await history(), undefined);
    assert.deepEqual(await counts(), { pending: 1, retrying: 0, deadLettered: 0 });
    assert.equal((await run()).result, "failed");
  });

  test("the worker marks legacy exhausted rows once without attempting them or writing on dry run", async (ctx) => {
    const event = stripeEvent("charge.succeeded", {});
    await keep({ ...event, archway_replay: { attempts: 5 } } as unknown as StripeEvent);
    const options = { orgId: shop.orgId, backoffSeconds: [2, 10] };
    const alerts: string[] = [];
    ctx.after(setLogSink(line => { if (JSON.parse(line).event === "stripe.webhook.dead_letter") alerts.push(line); }));
    const before = await rowOf(event.id);
    await replayStripeEvents(t.db, { stripe }, { ...options, dryRun: true });
    assert.deepEqual(await rowOf(event.id), before);
    const runs = await Promise.all([1, 2].map(() => replayStripeEvents(t.db, { stripe }, options)));
    assert.deepEqual(runs.flat().map(o => o.result), ["skipped", "skipped"]);
    assert.equal(runs.flat().filter(o => o.deadLettered).length, 1);
    assert.equal(alerts.length, 1);
    assert.ok(((await rowOf(event.id)).payload as { archway_replay: { deadLetteredAt: string } }).archway_replay.deadLetteredAt);
  });

  test("an unmarked legacy recovery checks the current session before applying its cached paid checkout", async () => {
    const checkout = await begin();
    const legacy = stripeEvent("checkout.session.completed", session(checkout), `evt_recover_${checkout.sessionId}`);
    await keep({ ...legacy, livemode: undefined } as unknown as StripeEvent);
    let reads = 0;
    stripe.retrieveSession = async (id) => {
      reads++;
      assert.equal(id, checkout.sessionId);
      return { ...session(checkout), livemode: false, status: "complete", payment_status: "unpaid" };
    };
    const [outcome] = await replay(legacy.id);
    assert.equal(reads, 1);
    assert.equal(outcome.result, "failed");
    assert.match(outcome.error ?? "", /unpaid/);
    assert.equal((await rowOf(legacy.id)).processedAt, null);
    assert.equal((await t.db.select().from(orders).where(eq(orders.checkoutId, checkout.checkout.id))).length, 0);
  });

  test("an event with a different or absent mode is refused before refund enrichment", async () => {
    for (const mode of [true, undefined]) {
      const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_waiting", orgId: shop.orgId, amountRefunded: 100 }));
      await keep({ ...event, livemode: mode } as unknown as StripeEvent);
      const [outcome] = await replay(event.id);
      assert.equal(outcome.result, "failed");
      assert.match(outcome.error ?? "", /mode/);
      assert.equal((await rowOf(event.id)).processedAt, null);
    }
    assert.deepEqual(stripe.refundListCalls, []);
  });

  test("capturing an order only applies waiting refunds from the payment's Stripe mode", async () => {
    const checkout = await begin();
    const paid = session(checkout);
    for (const [i, mode] of [true, undefined, false].entries()) {
      const charge = chargeObject({ paymentIntent: paid.payment_intent!, amountRefunded: 100, orgId: shop.orgId, refunds: [{ id: `re_early_${i}`, amount: 100 }] });
      await keep({ ...stripeEvent("charge.refunded", charge, `evt_mode_${i}`), livemode: mode } as unknown as StripeEvent);
    }
    assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", paid))).status, 200);
    const [order] = await t.db.select().from(orders).where(eq(orders.checkoutId, checkout.checkout.id));
    assert.equal(order.refundedMinor, 100n);
    for (const [i, processed] of [false, false, true].entries()) assert.equal((await rowOf(`evt_mode_${i}`)).processedAt !== null, processed);
  });

  test("a replay that fetched missing refunds keeps them for the arriving payment", async () => {
    const checkout = await begin();
    const paid = session(checkout);
    const charge = chargeObject({ paymentIntent: paid.payment_intent!, orgId: shop.orgId, amountRefunded: 100 });
    const event = stripeEvent("charge.refunded", charge);
    await keep(event);
    stripe.refundsByCharge.set(charge.id, [{ id: "re_waiting", amount: 100, status: "succeeded" }]);
    assert.equal((await replay(event.id))[0].result, "failed", "the order has not arrived yet");
    assert.deepEqual(stripe.refundListCalls, [charge.id]);
    assert.equal((await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", paid))).status, 200);
    const [order] = await t.db.select().from(orders).where(eq(orders.checkoutId, checkout.checkout.id));
    assert.equal(order.refundedMinor, 100n);
    assert.ok((await rowOf(event.id)).processedAt);
  });

  test("two failed replays of the same stored revision each count as an attempt", async () => {
    const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_no_order", orgId: shop.orgId, amountRefunded: 100 }));
    await keep(event);
    const firstRead = Promise.withResolvers<void>();
    const secondRead = Promise.withResolvers<void>();
    const releaseSecond = Promise.withResolvers<void>();
    let reads = 0;
    stripe.listRefunds = async function* () {
      if (++reads === 1) { firstRead.resolve(); await secondRead.promise; }
      else { secondRead.resolve(); await releaseSecond.promise; }
    };
    const first = replay(event.id);
    await firstRead.promise;
    const second = replay(event.id);
    try {
      assert.equal((await first)[0].result, "failed");
    } finally { releaseSecond.resolve(); }
    assert.equal((await second)[0].result, "failed");
    const row = await rowOf(event.id);
    assert.equal((row.payload as { archway_replay: { attempts: number } }).archway_replay.attempts, 2);
  });

  test("a malformed retry history cannot prevent selection of other receipts", async () => {
    const bad = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_no_order", orgId: shop.orgId, amountRefunded: 100 }));
    const good = stripeEvent("charge.succeeded", {});
    await keep({ ...bad, archway_replay: { attempts: "unknown", lastFailedAt: "unavailable" } } as unknown as StripeEvent);
    await keep(good);
    assert.deepEqual((await replay()).map((o) => o.result), ["failed", "processed"]);
    assert.equal((await rowOf(bad.id)).processedAt, null);
  });

  test("a database failure while recording retry history still lets the next receipt complete", async () => {
    const bad = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_no_order", orgId: shop.orgId, amountRefunded: 100 }));
    const good = stripeEvent("charge.succeeded", {});
    await keep(bad);
    await keep(good);
    // Fail the next pool operation once, between the replay failure and its bookkeeping.
    const restoreSink = setLogSink((line) => {
      if (JSON.parse(line).event !== "replay.event_failed") return;
      const query = t.pool.query;
      t.pool.query = (() => {
        t.pool.query = query;
        throw new Error("retry history unavailable");
      }) as typeof query;
    });
    try {
      assert.deepEqual((await replay(bad.id, good.id)).map((o) => o.result), ["failed", "processed"]);
      assert.equal((await rowOf(bad.id)).processedAt, null);
      assert.ok((await rowOf(good.id)).processedAt);
    } finally { restoreSink(); }
  });
});
