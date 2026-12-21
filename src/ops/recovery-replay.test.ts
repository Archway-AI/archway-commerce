import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, describe, test } from "node:test";
import { and, eq, isNull } from "drizzle-orm";
import { beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { orders, outbox, paymentAttempts, providerEvents } from "../db/schema.ts";
import { createApp } from "../server.ts";
import { opsHealth } from "./health.ts";
import { recoverCheckout } from "./recover.ts";
import { replayStripeEvents } from "./replay.ts";
import { RecoveryStripe, asAdmin, asCron, opsDeps, recoveryFixture } from "./recovery-test-support.ts";

describe("recovery tools", () => {
  const { current, begin, ordersOf, eventsOf, keep, completedEvent, minutesAgo, deps } = recoveryFixture();
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let stripe: RecoveryStripe;
  let app: ReturnType<typeof testApp>;
  beforeEach(() => { ({ t, shop, stripe, app } = current()); });

  // ---- a. replay ----------------------------------------------------------------------------------------------------------------------

  describe("a. replay of kept events", () => {
    test("processes unprocessed events oldest first, through the webhook's own handler, and reports each one", async () => {
      const [first, second] = [await begin(), await begin()];
      const pi = (c: typeof first) => `pi_${c.sessionId}`;
      // Stored newest first on purpose: the order of the replay comes from received_at, not from insertion.
      const late = completedEvent(second, { paymentIntent: pi(second) });
      const early = completedEvent(first, { paymentIntent: pi(first) });
      await keep(late, minutesAgo(5));
      await keep(early, minutesAgo(20));
      const outcomes = await replayStripeEvents(t.db, deps());
      assert.deepEqual(outcomes.map((o) => [o.eventId, o.result]), [[early.id, "processed"], [late.id, "processed"]]);
      const placed = await ordersOf();
      assert.deepEqual(placed.map((o) => [o.checkoutId, o.financialStatus]), [[first.checkout.id, "paid"], [second.checkout.id, "paid"]], "the older event got the lower order number");
      assert.ok((await eventsOf()).every((e) => e.processedAt && e.lastError === null));
    });

    test("is idempotent: a second run finds nothing, and replaying an event the webhook already processed changes nothing", async () => {
      const c = await begin();
      const event = completedEvent(c);
      await keep(event, minutesAgo(3));
      assert.equal((await replayStripeEvents(t.db, deps())).length, 1);
      assert.deepEqual(await replayStripeEvents(t.db, deps()), []);
      assert.equal((await ordersOf()).length, 1);
      // The same event delivered by Stripe afterwards is a duplicate, not a second order.
      assert.equal((await deliver(app, shop.orgId, event)).status, 200);
      assert.equal((await ordersOf()).length, 1);
    });

    test("--dry-run lists what would be replayed and writes nothing", async () => {
      const c = await begin();
      await keep(completedEvent(c), minutesAgo(3));
      const before = await eventsOf();
      const outcomes = await replayStripeEvents(t.db, deps(), { dryRun: true });
      assert.deepEqual(outcomes.map((o) => [o.type, o.result, o.previousError]), [["checkout.session.completed", "would_process", "connection reset"]]);
      assert.deepEqual(await eventsOf(), before);
      assert.equal((await ordersOf()).length, 0);
    });

    test("--org and --limit narrow the run; the rest stay unprocessed for the next one", async () => {
      const [a, b, c] = [await begin(), await begin(), await begin()];
      const events = [completedEvent(a), completedEvent(b), completedEvent(c)];
      for (const [i, e] of events.entries()) await keep(e, minutesAgo(30 - i));
      const other = await seedShop(t.db);
      const foreign = stripeEvent("checkout.session.completed", { ...sessionObject({ checkoutId: randomUUID(), orgId: other.orgId, sessionId: "cs_other", amountTotal: 1 }) });
      await keep(foreign, minutesAgo(40), other.orgId);
      const limited = await replayStripeEvents(t.db, deps(), { orgId: shop.orgId, limit: 2 });
      assert.deepEqual(limited.map((o) => o.eventId), [events[0].id, events[1].id]);
      const rest = await replayStripeEvents(t.db, deps(), { orgId: shop.orgId });
      assert.deepEqual(rest.map((o) => o.eventId), [events[2].id]);
      const [untouched] = await t.db.select().from(providerEvents).where(and(eq(providerEvents.orgId, other.orgId), isNull(providerEvents.processedAt)));
      assert.equal(untouched.eventId, foreign.id, "another org's event was not looked at");
    });

    test("an event that fails again is reported with the reason and left unprocessed, and the events after it still run", async () => {
      const good = await begin();
      const missing = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: randomUUID(), orgId: shop.orgId, sessionId: "cs_gone", amountTotal: 100 }));
      await keep(missing, minutesAgo(30));
      await keep(completedEvent(good), minutesAgo(10));
      const outcomes = await replayStripeEvents(t.db, deps());
      assert.deepEqual(outcomes.map((o) => o.result), ["failed", "processed"]);
      assert.match(outcomes[0].error ?? "", /does not exist/);
      const [row] = await t.db.select().from(providerEvents).where(eq(providerEvents.eventId, missing.id));
      assert.equal(row.processedAt, null);
      assert.match(row.lastError ?? "", /does not exist/);
      assert.equal((await ordersOf()).length, 1);
    });

    test("--event replays only the named events, even ones a failure has put on cooldown, and says which names are not waiting", async () => {
      const [a, b] = [await begin(), await begin()];
      const [ea, eb] = [completedEvent(a), completedEvent(b)];
      await keep(ea, minutesAgo(20));
      await keep(eb, minutesAgo(10));
      const outcomes = await replayStripeEvents(t.db, deps(), { eventIds: [eb.id, "evt_nope"] });
      assert.deepEqual(outcomes.map((o) => [o.eventId, o.result]), [[eb.id, "processed"], ["evt_nope", "skipped"]]);
      assert.match(outcomes[1].reason ?? "", /not an unprocessed/);
      assert.deepEqual((await ordersOf()).map((o) => o.checkoutId), [b.checkout.id], "the older event was not touched");
    });

    describe("rows that keep failing do not starve the events behind them", () => {
      const doomed = (i: number) => stripeEvent("checkout.session.completed", sessionObject({ checkoutId: randomUUID(), orgId: shop.orgId, sessionId: `cs_gone_${i}`, amountTotal: 100 }), `evt_doomed_${i}`);

      test("a row that failed in the last N minutes is skipped, and listed as skipped, so the next oldest run in its place", async () => {
        const good = await begin();
        const goodEvent = completedEvent(good);
        for (const i of [1, 2, 3]) await keep(doomed(i), minutesAgo(60 - i));
        await keep(goodEvent, minutesAgo(5));
        const first = await replayStripeEvents(t.db, deps(), { limit: 3 });
        assert.deepEqual(first.map((o) => o.result), ["failed", "failed", "failed"], "the oldest three fill the limit and fail");
        const second = await replayStripeEvents(t.db, deps(), { limit: 3 });
        assert.deepEqual(second.map((o) => [o.eventId, o.result]).sort(), [["evt_doomed_1", "skipped"], ["evt_doomed_2", "skipped"], ["evt_doomed_3", "skipped"], [goodEvent.id, "processed"]].sort());
        assert.match(second.find((o) => o.result === "skipped")?.reason ?? "", /failed .* minute/);
        assert.equal((await ordersOf()).length, 1);
      });

      test("a row skipped for cooldown runs again once the cooldown has passed, and --cooldown-minutes 0 turns the wait off", async () => {
        await keep(doomed(1), minutesAgo(30));
        assert.deepEqual((await replayStripeEvents(t.db, deps())).map((o) => o.result), ["failed"]);
        assert.deepEqual((await replayStripeEvents(t.db, deps())).map((o) => o.result), ["skipped"]);
        assert.deepEqual((await replayStripeEvents(t.db, deps(), { cooldownMinutes: 0 })).map((o) => o.result), ["failed"]);
        await t.pool.query("update base.cm__provider_events set payload = jsonb_set(payload, '{archway_replay,lastFailedAt}', to_jsonb($1::text)) where event_id = 'evt_doomed_1'", [minutesAgo(30).toISOString()]);
        assert.deepEqual((await replayStripeEvents(t.db, deps())).map((o) => o.result), ["failed"], "30 minutes later it is tried again");
      });

      test("a row that has failed K times is skipped for good until it is named with --event", async () => {
        await keep(doomed(1), minutesAgo(30));
        for (let i = 0; i < 2; i++) assert.deepEqual((await replayStripeEvents(t.db, deps(), { cooldownMinutes: 0, maxAttempts: 2 })).map((o) => o.result), ["failed"]);
        const stuck = await replayStripeEvents(t.db, deps(), { cooldownMinutes: 0, maxAttempts: 2 });
        assert.deepEqual(stuck.map((o) => o.result), ["skipped"]);
        assert.match(stuck[0].reason ?? "", /2 attempts/);
        assert.deepEqual((await replayStripeEvents(t.db, deps(), { cooldownMinutes: 0, maxAttempts: 2, eventIds: ["evt_doomed_1"] })).map((o) => o.result), ["failed"]);
      });

      test("--dry-run lists the skipped rows too, and writes nothing", async () => {
        await keep(doomed(1), minutesAgo(30));
        await replayStripeEvents(t.db, deps());
        const before = await eventsOf();
        assert.deepEqual((await replayStripeEvents(t.db, deps(), { dryRun: true })).map((o) => o.result), ["skipped"]);
        assert.deepEqual(await eventsOf(), before);
      });
    });

    test("an event that was ignored (processed, with a reason) is not replayed", async () => {
      const c = await begin();
      await t.db.insert(providerEvents).values({ orgId: shop.orgId, provider: "stripe", eventId: "evt_ignored", type: "checkout.session.completed", payload: completedEvent(c), processedAt: new Date(), lastError: "ignored: event of dev" });
      assert.deepEqual(await replayStripeEvents(t.db, deps()), []);
      assert.equal((await ordersOf()).length, 0);
    });
  });

  // ---- c. health ----------------------------------------------------------------------------------------------------------------------

  describe("c. health counts", () => {
    /** One of everything the route counts, and one near miss of each. Returns the counts expected. */
    async function seedTroubles() {
      // A held order: Stripe charged more than Archway asked.
      const held = await begin();
      stripe.pay(held, shop.orgId, { amountTotal: Number(held.checkout.totalMinor) + 100 });
      await recoverCheckout(t.db, deps(), shop.orgId, held.checkout.id);
      // An order with an attention note that is not a hold (a person resolved it already) and one that is plainly fine.
      const noted = await begin();
      stripe.pay(noted, shop.orgId);
      const { order } = await recoverCheckout(t.db, deps(), shop.orgId, noted.checkout.id);
      await t.db.update(orders).set({ attentionReason: "Stripe refund could not be sent" }).where(eq(orders.id, order.id));
      const fine = await begin();
      stripe.pay(fine, shop.orgId);
      await recoverCheckout(t.db, deps(), shop.orgId, fine.checkout.id);
      // Provider events: one unprocessed for 11 minutes, one for 1 minute (fresh), one processed long ago.
      const evt = (n: string) => stripeEvent("charge.succeeded", { id: n }, `evt_health_${n}`);
      await keep(evt("old"), minutesAgo(11));
      await keep(evt("fresh"), minutesAgo(1));
      await t.db.insert(providerEvents).values({ orgId: shop.orgId, provider: "stripe", eventId: "evt_health_done", type: "charge.succeeded", payload: evt("done"), receivedAt: minutesAgo(60), processedAt: minutesAgo(59) });
      // Open checkouts: one 11 minutes past expiry, one 2 minutes past (the sweep has not had its turn yet), one not due.
      const lapsed = await begin();
      const recent = await begin();
      await begin();
      await t.pool.query("update base.cm__checkouts set expires_at = now() - interval '11 minutes' where id = $1", [lapsed.checkout.id]);
      await t.pool.query("update base.cm__checkouts set expires_at = now() - interval '2 minutes' where id = $1", [recent.checkout.id]);
      // Outbox: delivery gave up (12 attempts), still trying (11), done.
      const row = (attempts: number, delivered: boolean) => ({ orgId: shop.orgId, id: randomUUID(), topic: "orders/create", payload: {}, attempts, deliveredAt: delivered ? new Date() : null });
      await t.db.insert(outbox).values([row(12, false), row(11, false), row(12, true)]);
    }

    test("counts held orders, orders with an attention note, stale events, open checkouts past expiry and outbox rows past their last attempt", async () => {
      const empty = await opsHealth(t.db, { orgId: shop.orgId });
      assert.deepEqual(empty.counts, {
        heldOrders: 0, ordersWithAttention: 0, staleProviderEvents: 0, openCheckoutsPastExpiry: 0,
        outboxRowsOutOfAttempts: 0, undeliveredOutboxRows: 0, oldestUndeliveredOutboxAgeSeconds: null,
        cancelledOrdersWithRefundOwed: 0, reconcileDifferences: 0, paymentDeclinesLastHour: 0, paymentDeclinesLast24h: 0,
      });
      await seedTroubles();
      const health = await opsHealth(t.db, { orgId: shop.orgId });
      assert.partialDeepStrictEqual(health.counts, { heldOrders: 1, ordersWithAttention: 2, staleProviderEvents: 1, openCheckoutsPastExpiry: 1, outboxRowsOutOfAttempts: 1, cancelledOrdersWithRefundOwed: 0, reconcileDifferences: 0 });
      assert.deepEqual(health.thresholds, {
        staleEventMinutes: 10, checkoutGraceMinutes: 10, outboxMaxAttempts: 12,
        oldestUndeliveredOutboxAgeSeconds: 600, paymentDeclinesLastHour: null, paymentDeclinesLast24h: null,
      });
    });

    test("counts undelivered rows but measures only the oldest row still eligible for delivery, by org", async () => {
      const other = await seedShop(t.db);
      const now = new Date();
      const add = async (orgId: string, ageSeconds: number, attempts: number, deliveredAt: Date | null = null) =>
        t.db.insert(outbox).values({
          orgId, id: randomUUID(), topic: "orders/create", payload: {}, attempts, deliveredAt,
          createdAt: new Date(now.getTime() - ageSeconds * 1000),
        });
      await add(shop.orgId, 900, 12);
      await add(shop.orgId, 1200, 1, now);
      const exhaustedOnly = await opsHealth(t.db, { orgId: shop.orgId, now });
      assert.partialDeepStrictEqual(exhaustedOnly.counts, {
        undeliveredOutboxRows: 1, outboxRowsOutOfAttempts: 1, oldestUndeliveredOutboxAgeSeconds: null,
      });

      await add(shop.orgId, 600.5, 11);
      await add(shop.orgId, 60, 0);
      await add(other.orgId, 720, 0);
      const scoped = await opsHealth(t.db, { orgId: shop.orgId, now });
      assert.partialDeepStrictEqual(scoped.counts, {
        undeliveredOutboxRows: 3, outboxRowsOutOfAttempts: 1, oldestUndeliveredOutboxAgeSeconds: 600.5,
      });
      const global = await opsHealth(t.db, { now });
      assert.partialDeepStrictEqual(global.counts, {
        undeliveredOutboxRows: 4, outboxRowsOutOfAttempts: 1, oldestUndeliveredOutboxAgeSeconds: 720,
      });
    });

    test("measures outbox age against Postgres time even when the process clock runs a day ahead", async (ctx) => {
      await t.pool.query(`insert into base.cm__outbox (org_id, id, topic, payload, created_at)
        values ($1, $2, 'orders/create', '{}', clock_timestamp() - interval '2 minutes')`, [shop.orgId, randomUUID()]);
      ctx.mock.timers.enable({ apis: ["Date"], now: Date.now() + 24 * 60 * 60 * 1000 });
      const { counts } = await opsHealth(t.db);
      assert.equal(counts.undeliveredOutboxRows, 1);
      assert.ok(counts.oldestUndeliveredOutboxAgeSeconds !== null && counts.oldestUndeliveredOutboxAgeSeconds >= 120);
      assert.ok(counts.oldestUndeliveredOutboxAgeSeconds < 180);
    });

    test("counts failed payment attempts within each window by attempted time and org", async () => {
      const other = await seedShop(t.db);
      const first = await begin();
      const second = await beginCheckout(app, other, stripe, [{ variant: other.B, quantity: 1 }]);
      const now = new Date();
      const attempt = (orgId: string, checkoutId: string, ageMinutes: number) => {
        const id = randomUUID();
        return {
          orgId, checkoutId, id, eventId: `evt_${id}`, stripePaymentIntentId: `pi_${checkoutId}`, status: "failed" as const,
          amountMinor: 100n, currency: "CAD", attemptedAt: new Date(now.getTime() - ageMinutes * 60_000),
        };
      };
      await t.db.insert(paymentAttempts).values([
        ...[-5, 1, 61, 1445].map((age) => attempt(shop.orgId, first.checkout.id, age)),
        attempt(other.orgId, second.checkout.id, 2),
      ]);

      const response = await (await server()).request("/internal/ops/health", { headers: asCron });
      assert.equal(response.status, 200);
      const { counts } = await response.json() as { counts: unknown };
      assert.partialDeepStrictEqual(counts, { paymentDeclinesLastHour: 2, paymentDeclinesLast24h: 3 });

      await t.db.insert(paymentAttempts).values([60, 1440].map((age) => attempt(shop.orgId, first.checkout.id, age)));
      const scoped = await opsHealth(t.db, { orgId: shop.orgId, now });
      assert.partialDeepStrictEqual(scoped.counts, { paymentDeclinesLastHour: 2, paymentDeclinesLast24h: 4 });
      const global = await opsHealth(t.db, { now });
      assert.partialDeepStrictEqual(global.counts, { paymentDeclinesLastHour: 3, paymentDeclinesLast24h: 5 });
    });

    test("the attempt limit is the one the two deliverers use", () => {
      for (const file of ["../webhooks/outbox.ts", "../email/deliver.ts"]) assert.match(readFileSync(new URL(file, import.meta.url), "utf8"), /const MAX_ATTEMPTS = 12;/, file);
    });

    const server = async () => createApp(t.db, fakeDeps(stripe), opsDeps());

    test("GET /internal/ops/health: 401 without the cron secret, 503 when none is configured, counts with it, and it changes nothing", async () => {
      await seedTroubles();
      const app2 = await server();
      assert.equal((await app2.request("/internal/ops/health")).status, 401);
      assert.equal((await app2.request("/internal/ops/health", { headers: { authorization: "Bearer wrong" } })).status, 401);
      assert.equal((await app2.request("/internal/ops/health", { headers: asAdmin })).status, 401, "the admin token is not the cron secret");
      const closed = await createApp(t.db, fakeDeps(stripe), opsDeps(null));
      const unconfigured = await closed.request("/internal/ops/health", { headers: asCron });
      assert.equal(unconfigured.status, 503);
      const message = "CRON_SECRET is not set";
      assert.deepEqual(await unconfigured.json(), {
        error: message, userErrors: [{ field: null, message, code: "SERVICE_UNAVAILABLE" }], requestId: unconfigured.headers.get("x-request-id"),
      });
      const snapshot = async () => (await t.pool.query("select (select count(*) from base.cm__orders) o, (select count(*) from base.cm__checkouts where status = 'open') c, (select count(*) from base.cm__provider_events) e, (select count(*) from base.cm__outbox) x")).rows[0];
      const before = await snapshot();
      const res = await app2.request("/internal/ops/health", { headers: asCron });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "no-store");
      const body = await res.json() as { counts: unknown; checkedAt: string };
      assert.partialDeepStrictEqual(body.counts, { heldOrders: 1, ordersWithAttention: 2, staleProviderEvents: 1, openCheckoutsPastExpiry: 1, outboxRowsOutOfAttempts: 1, cancelledOrdersWithRefundOwed: 0, reconcileDifferences: 0 }, "all orgs of the database, which in M1 is one");
      assert.ok(Number.isFinite(Date.parse(body.checkedAt)));
      assert.deepEqual(await snapshot(), before);
    });
  });
});
