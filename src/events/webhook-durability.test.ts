// Regression tests for durable webhook subscriptions (preserveOnFailure + disabled_at),
// dead-letter queue (dead_lettered_at + listing + bulk replay), and immediate inline webhook
// delivery on Stripe settlement and free checkout commits.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { adminRoutes } from "../admin/routes.ts";
import { checkoutRoutes } from "../checkout/routes.ts";
import { FakeStripe, beginCheckout, chargeObject, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import { mockShop } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { runMigrationFile } from "../db/migration-sql.ts";
import { orgInScope, withOrg } from "../db/org-scope.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { discountCodes, outbox, shops, webhookDeliveries, webhookSubscriptions } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { createKey } from "../governance/keys.ts";
import { runtimeFor } from "../governance/runtime.ts";
import { standaloneGovernance } from "../governance/standalone.ts";
import { onServerError } from "../ops/http.ts";
import { setLogSink } from "../ops/log.ts";
import { webhookRoutes } from "../webhooks/stripe.ts";
import { deliverWebhooks, MAX_ATTEMPTS, retryDelayMs, settleWebhookDeliveries } from "./webhooks.ts";
import type { EventsConfig } from "./webhooks.ts";

type Json = Record<string, any>;
const KEY = "durability-test-webhook-key";

describe("durable webhook subscriptions, dead-letter queue, and bulk replay", () => {
  let s: MockShop;
  const config: EventsConfig = { key: KEY, allowInsecure: false, shopDomain: "durable.example", inline: false };

  before(async () => {
    s = await mockShop("whdur", { events: config });
    await s.db.update(shops).set({ contactEmail: "ops@durable.example" }).where(eq(shops.orgId, s.orgId));
  });

  after(async () => {
    await settleWebhookDeliveries();
    await s.dropAll();
  });

  const subscribe = (topic: string, callbackUrl: string, extra: Record<string, unknown> = {}) =>
    s.admin("POST", "/webhooks", { topic, webhookSubscription: { callbackUrl, format: "JSON", ...extra } });

  const product = (title: string) =>
    s.ok("POST", "/products", { title, handle: `${title.toLowerCase().replace(/\W+/g, "-")}-${randomUUIDv7().slice(-6)}`, status: "active" }, 201);

  test("preserveOnFailure defaults to false, validates boolean, and can be set on create or update", async () => {
    const def = await subscribe("PRODUCTS_CREATE", "https://default.example.com/hook");
    assert.equal(def.status, 201, JSON.stringify(def.json));
    assert.equal(def.json.webhookSubscription.preserveOnFailure, false);
    assert.equal(def.json.webhookSubscription.disabledAt, null);

    const preserved = await subscribe("PRODUCTS_UPDATE", "https://preserved.example.com/hook", { preserveOnFailure: true });
    assert.equal(preserved.status, 201, JSON.stringify(preserved.json));
    assert.equal(preserved.json.webhookSubscription.preserveOnFailure, true);
    assert.equal(preserved.json.webhookSubscription.disabledAt, null);

    const bad = await subscribe("PRODUCTS_DELETE", "https://bad.example.com/hook", { preserveOnFailure: "yes" });
    assert.equal(bad.status, 400);

    const patched = await s.admin("PATCH", `/webhooks/${def.json.webhookSubscription.uuid}`, {
      webhookSubscription: { preserveOnFailure: true },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));
    assert.equal(patched.json.webhookSubscription.preserveOnFailure, true);

    const fetched = await s.admin("GET", `/webhooks/${def.json.webhookSubscription.uuid}`);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.json.webhookSubscription.preserveOnFailure, true);
    assert.equal(fetched.json.webhookSubscription.disabledAt, null);

    // Clean up both subscriptions so later outage tests start clean.
    await s.ok("DELETE", `/webhooks/${def.json.webhookSubscription.uuid}`, undefined);
    await s.ok("DELETE", `/webhooks/${preserved.json.webhookSubscription.uuid}`, undefined);
  });

  test("preserveOnFailure disables after 4h outage instead of deleting, preserves delivery history in DLQ, notifies staff, and recovers all events on replay + re-enable", async () => {
    const url = "https://outage.example.com/hook";
    const made = await subscribe("PRODUCTS_CREATE", url, { preserveOnFailure: true });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const subId = made.json.webhookSubscription.uuid as string;

    // Emit two products before outage recovery.
    await product("Outage Item One");
    await product("Outage Item Two");

    let statusCode = 503;
    const calls: { url: string; topic: string; body: string }[] = [];
    const fetcher = (async (to: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      if (String(to) === url) {
        calls.push({ url: String(to), topic: headers["x-shopify-topic"]!, body: String(init.body) });
        return new Response("", { status: statusCode });
      }
      return new Response("", { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const t0 = new Date(Date.now() + 1000);
    let at = t0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) at = new Date(at.getTime() + retryDelayMs(attempt - 1));
      const res = await deliverWebhooks(s.db, config, { fetch: fetcher, now: at });
      assert.ok(res.failed >= 1, `attempt ${attempt} failed`);
      assert.equal(res.removed, 0, "preserveOnFailure must never delete the subscription");
    }

    // Subscription MUST still exist and be disabled, NOT 404!
    const afterOutage = await s.admin("GET", `/webhooks/${subId}`);
    assert.equal(afterOutage.status, 200);
    assert.equal(afterOutage.json.webhookSubscription.preserveOnFailure, true);
    assert.ok(afterOutage.json.webhookSubscription.disabledAt, "disabledAt must be stamped after 4h outage");

    // Delivery history MUST be preserved (not cascade-deleted) with dead_lettered_at stamped!
    const storedRows = await s.db.select().from(webhookDeliveries)
      .where(and(eq(webhookDeliveries.orgId, s.orgId), eq(webhookDeliveries.subscriptionId, subId)));
    assert.equal(storedRows.length, 2);
    for (const row of storedRows) {
      assert.ok(row.deadLetteredAt, "dead_lettered_at must be stamped on exhausted/disabled deliveries");
    }

    // Staff notification was queued.
    const notices = await s.db.select().from(outbox)
      .where(and(eq(outbox.orgId, s.orgId), eq(outbox.topic, "staff_notifications/webhook_removed")));
    assert.ok(notices.some((n) => (n.payload as Json).address === url && String((n.payload as Json).reason).includes("disabled")));

    // DLQ listing returns both dead-lettered deliveries, and redacts lastError for agents without customer_pii.
    const dlq = await s.admin("GET", `/webhooks/${subId}/dead-letters`);
    assert.equal(dlq.status, 200, JSON.stringify(dlq.json));
    assert.equal(dlq.json.deadLetters.length, 2);
    assert.ok(dlq.json.deadLetters[0].deadLetteredAt);
    assert.ok(dlq.json.deadLetters[0].lastError);

    const owner = await createKey(s.db, { orgId: s.orgId, kind: "person", role: "owner", display: "Owner" });
    const noPiiAgent = await createKey(s.db, { orgId: s.orgId, kind: "agent", display: "Monitor", onBehalfOf: owner.id });
    const redactedDlq = await s.admin("GET", `/webhooks/${subId}/dead-letters`, undefined, noPiiAgent.key);
    assert.equal(redactedDlq.status, 200);
    assert.equal(redactedDlq.json.deadLetters.length, 2);
    assert.equal(redactedDlq.json.deadLetters[0].lastError, null);

    // Emit a third event while disabled: deliverWebhooks fans it directly into the DLQ without making any HTTP calls!
    await product("During Disabled Window");
    const callsBeforeDisabledRun = calls.length;
    const whileDisabled = await deliverWebhooks(s.db, config, { fetch: fetcher, now: new Date(at.getTime() + 60_000) });
    assert.equal(whileDisabled.claimed, 0);
    assert.equal(calls.length, callsBeforeDisabledRun, "disabled subscription must not burn retries");

    // Disabled-window event MUST already appear in GET /dead-letters BEFORE replay!
    const dlqWithDisabledEvent = await s.admin("GET", `/webhooks/${subId}/dead-letters`);
    assert.equal(dlqWithDisabledEvent.status, 200);
    assert.equal(dlqWithDisabledEvent.json.deadLetters.length, 3, "disabled-window event must be immediately visible in DLQ");

    // Single-delivery retry while disabled is also refused with 409 (DISABLED).
    const retryRefused = await s.admin("POST", `/webhooks/${subId}/deliveries/${dlqWithDisabledEvent.json.deadLetters[0].eventId}/retry`, {});
    assert.equal(retryRefused.status, 409);

    // Replaying without reenable: true on a disabled subscription is refused with 409.
    const refused = await s.admin("POST", `/webhooks/${subId}/deliveries/replay`, {});
    assert.equal(refused.status, 409);

    // Receiver recovers! Operator re-enables and bulk replays all 3 DLQ deliveries.
    statusCode = 200;
    const recoveredCallsStart = calls.length;
    const replay = await s.admin("POST", `/webhooks/${subId}/deliveries/replay`, { reenable: true });
    assert.equal(replay.status, 200, JSON.stringify(replay.json));
    assert.equal(replay.json.reenabled, true);
    assert.equal(replay.json.replayed, 3);
    assert.equal(replay.json.eventIds.length, 3);

    const afterReenable = await s.admin("GET", `/webhooks/${subId}`);
    assert.equal(afterReenable.json.webhookSubscription.disabledAt, null);

    // Next deliverWebhooks delivers all 3 replayed deliveries cleanly!
    const delivered = await deliverWebhooks(s.db, config, { fetch: fetcher, now: new Date(at.getTime() + 120_000) });
    assert.equal(delivered.delivered, 3, JSON.stringify(delivered));
    const recoveredBodies = calls.slice(recoveredCallsStart).map((c) => JSON.parse(c.body).title).sort();
    assert.deepEqual(recoveredBodies, ["During Disabled Window", "Outage Item One", "Outage Item Two"]);

    // DLQ is now empty, and replaying again is a harmless idempotent no-op.
    const emptyDlq = await s.admin("GET", `/webhooks/${subId}/dead-letters`);
    assert.equal(emptyDlq.json.deadLetters.length, 0);
    const secondReplay = await s.admin("POST", `/webhooks/${subId}/deliveries/replay`, { reenable: true });
    assert.equal(secondReplay.status, 200);
    assert.deepEqual([secondReplay.json.replayed, secondReplay.json.reenabled], [0, false]);

    await s.ok("DELETE", `/webhooks/${subId}`, undefined);
  });

  test("disabled-window events older than 7d survive via backfill and staged { reenable: true, limit: 1 } drains strictly 1 event without thundering herd", async () => {
    const url = "https://staged-drain.example.com/hook";
    const made = await subscribe("PAGES_CREATE", url, { preserveOnFailure: true });
    assert.equal(made.status, 201);
    const subId = made.json.webhookSubscription.uuid as string;

    // Backdate subscription creation and disablement beyond MAX_AGE_MS (7 days) so fanOut's 7-day lookback would skip older outbox rows.
    const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3_600_000);
    const nineDaysAgo = new Date(Date.now() - 9 * 24 * 3_600_000);
    const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3_600_000);
    const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
    await s.db.update(webhookSubscriptions)
      .set({ createdAt: tenDaysAgo, disabledAt: nineDaysAgo })
      .where(and(eq(webhookSubscriptions.orgId, s.orgId), eq(webhookSubscriptions.id, subId)));

    // Seed two unfanned outbox rows: one >7d old (eightDaysAgo) and one recent (twoHoursAgo), plus one pre-0874 exhausted delivery (dead_lettered_at NULL).
    const oldMissedId = randomUUIDv7();
    const recentMissedId = randomUUIDv7();
    const preMigrationId = randomUUIDv7();
    await s.db.insert(outbox).values([
      { orgId: s.orgId, id: preMigrationId, topic: "pages/create", payload: { id: 101 }, createdAt: new Date(tenDaysAgo.getTime() + 60_000) },
      { orgId: s.orgId, id: oldMissedId, topic: "pages/create", payload: { id: 102 }, createdAt: eightDaysAgo },
      { orgId: s.orgId, id: recentMissedId, topic: "pages/create", payload: { id: 103 }, createdAt: twoHoursAgo },
    ]);
    await s.db.insert(webhookDeliveries).values({
      orgId: s.orgId, subscriptionId: subId, outboxId: preMigrationId, attempts: MAX_ATTEMPTS,
      nextAttemptAt: nineDaysAgo, lastAttemptAt: nineDaysAgo, deadLetteredAt: null, lastError: "HTTP 502",
      createdAt: new Date(tenDaysAgo.getTime() + 60_000),
    });

    // Pre-0874 exhausted row (dead_lettered_at NULL, attempts >= MAX_ATTEMPTS) is visible in GET /dead-letters.
    const preDlq = await s.admin("GET", `/webhooks/${subId}/dead-letters`);
    assert.equal(preDlq.status, 200);
    assert.deepEqual(preDlq.json.deadLetters.map((d: Json) => d.eventId), [preMigrationId]);

    // Staged re-enable with limit: 1 backfills BOTH missed outbox rows (including the >7d one) into DLQ,
    // and requeues STRICTLY 1 oldest event (preMigrationId).
    const deliveredEventIds: string[] = [];
    const fetcher = (async (_to: string, init: RequestInit) => {
      const headers = init.headers as Record<string, string>;
      deliveredEventIds.push(headers["x-shopify-event-id"]!);
      return new Response("", { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const batch1 = await s.admin("POST", `/webhooks/${subId}/deliveries/replay`, { reenable: true, limit: 1 });
    assert.equal(batch1.status, 200, JSON.stringify(batch1.json));
    assert.equal(batch1.json.reenabled, true);
    assert.equal(batch1.json.replayed, 1);
    assert.deepEqual(batch1.json.eventIds, [preMigrationId]);

    // Deliver now: ONLY 1 event is delivered (no thundering herd of oldMissedId or recentMissedId!).
    const run1 = await deliverWebhooks(s.db, config, { fetch: fetcher });
    assert.equal(run1.delivered, 1, JSON.stringify(run1));
    assert.deepEqual(deliveredEventIds, [preMigrationId]);

    // The remaining 2 backfilled events (including the >7d one!) stay safely in GET /dead-letters.
    const midDlq = await s.admin("GET", `/webhooks/${subId}/dead-letters`);
    assert.deepEqual(midDlq.json.deadLetters.map((d: Json) => d.eventId).sort(), [oldMissedId, recentMissedId].sort());

    // Replay next 1 => oldMissedId (>7d event survived!).
    const batch2 = await s.admin("POST", `/webhooks/${subId}/deliveries/replay`, { limit: 1 });
    assert.equal(batch2.status, 200);
    assert.deepEqual(batch2.json.eventIds, [oldMissedId]);
    const run2 = await deliverWebhooks(s.db, config, { fetch: fetcher });
    assert.equal(run2.delivered, 1);

    // Replay final 1 => recentMissedId.
    const batch3 = await s.admin("POST", `/webhooks/${subId}/deliveries/replay`, { limit: 10 });
    assert.equal(batch3.status, 200);
    assert.deepEqual(batch3.json.eventIds, [recentMissedId]);
    const run3 = await deliverWebhooks(s.db, config, { fetch: fetcher });
    assert.equal(run3.delivered, 1);
    assert.deepEqual(deliveredEventIds, [preMigrationId, oldMissedId, recentMissedId]);

    await s.ok("DELETE", `/webhooks/${subId}`, undefined);
  });

  test("HTTP 410 Gone honors preserveOnFailure: true by disabling instead of deleting and preserving DLQ history", async () => {
    const url = "https://gone-preserved.example.com/hook";
    const made = await subscribe("COLLECTIONS_CREATE", url, { preserveOnFailure: true });
    assert.equal(made.status, 201);
    const subId = made.json.webhookSubscription.uuid as string;

    await s.ok("POST", "/collections", { title: "Preserved410", handle: `preserved410-${randomUUIDv7().slice(-6)}` }, 201);
    let statusCode = 410;
    const calls: string[] = [];
    const fetcher = (async (to: string) => {
      if (String(to) === url) {
        calls.push(String(to));
        return new Response("", { status: statusCode });
      }
      return new Response("", { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    const at = new Date(Date.now() + 1000);
    const res = await deliverWebhooks(s.db, config, { fetch: fetcher, now: at });
    assert.equal(res.gone, 0, "preserveOnFailure must not delete on 410");
    assert.equal(res.removed, 0);
    assert.equal(calls.length, 1);

    const fetched = await s.admin("GET", `/webhooks/${subId}`);
    assert.equal(fetched.status, 200, "410 with preserveOnFailure must keep the subscription alive as disabled");
    assert.ok(fetched.json.webhookSubscription.disabledAt);

    const dlq = await s.admin("GET", `/webhooks/${subId}/dead-letters`);
    assert.equal(dlq.status, 200);
    assert.equal(dlq.json.deadLetters.length, 1);
    assert.equal(dlq.json.deadLetters[0].responseCode, 410);
    assert.equal(dlq.json.deadLetters[0].lastError, "HTTP 410");
    assert.ok(dlq.json.deadLetters[0].deadLetteredAt);

    const notices = await s.db.select().from(outbox)
      .where(and(eq(outbox.orgId, s.orgId), eq(outbox.topic, "staff_notifications/webhook_removed")));
    assert.ok(notices.some((n) => (n.payload as Json).address === url && String((n.payload as Json).reason).includes("410 Gone")));

    // Receiver comes back (or URL is fixed) -> re-enable + replay delivers the preserved event!
    statusCode = 200;
    const replay = await s.admin("POST", `/webhooks/${subId}/deliveries/replay`, { reenable: true });
    assert.equal(replay.status, 200);
    assert.deepEqual([replay.json.reenabled, replay.json.replayed], [true, 1]);
    const recovered = await deliverWebhooks(s.db, config, { fetch: fetcher, now: new Date(at.getTime() + 60_000) });
    assert.equal(recovered.delivered, 1);

    await s.ok("DELETE", `/webhooks/${subId}`, undefined);
  });

  test("bulk replay honors limit and since filters cleanly", async () => {
    const url = "https://partial-replay.example.com/hook";
    const made = await subscribe("PAGES_CREATE", url, { preserveOnFailure: true });
    assert.equal(made.status, 201);
    const subId = made.json.webhookSubscription.uuid as string;

    // Seed 3 dead-lettered deliveries at distinct timestamps.
    const t1 = new Date("2026-12-20T01:00:00Z");
    const t2 = new Date("2026-12-20T02:00:00Z");
    const t3 = new Date("2026-12-20T03:00:00Z");
    const eventIds = [randomUUIDv7(), randomUUIDv7(), randomUUIDv7()];
    for (const [i, id] of eventIds.entries()) {
      const ts = [t1, t2, t3][i]!;
      await s.db.insert(outbox).values({ orgId: s.orgId, id, topic: "pages/create", payload: { id: i + 1 }, createdAt: ts });
      await s.db.insert(webhookDeliveries).values({
        orgId: s.orgId, subscriptionId: subId, outboxId: id, attempts: MAX_ATTEMPTS,
        nextAttemptAt: ts, lastAttemptAt: ts, deadLetteredAt: ts, lastError: "HTTP 503", createdAt: ts,
      });
    }

    const filteredDlq = await s.admin("GET", `/webhooks/${subId}/dead-letters?since=2026-12-20T01:30:00Z&limit=1`);
    assert.equal(filteredDlq.status, 200);
    assert.equal(filteredDlq.json.deadLetters.length, 1);
    assert.equal(filteredDlq.json.deadLetters[0].eventId, eventIds[2]);

    // Replay only 1 delivery since t2 (oldest matching first => eventIds[1]).
    const firstBatch = await s.admin("POST", `/webhooks/${subId}/deliveries/replay`, {
      since: "2026-12-20T01:30:00Z", limit: 1,
    });
    assert.equal(firstBatch.status, 200, JSON.stringify(firstBatch.json));
    assert.equal(firstBatch.json.replayed, 1);
    assert.deepEqual(firstBatch.json.eventIds, [eventIds[1]]);

    // Replay remaining matching since t2 => eventIds[2].
    const secondBatch = await s.admin("POST", `/webhooks/${subId}/deliveries/replay`, {
      since: "2026-12-20T01:30:00Z",
    });
    assert.equal(secondBatch.status, 200);
    assert.deepEqual(secondBatch.json.eventIds, [eventIds[2]]);

    // eventIds[0] (earlier than since) is still dead-lettered.
    const left = await s.admin("GET", `/webhooks/${subId}/dead-letters`);
    assert.deepEqual(left.json.deadLetters.map((d: Json) => d.eventId), [eventIds[0]]);

    await s.ok("DELETE", `/webhooks/${subId}`, undefined);
  });

  test("preserveOnFailure: false keeps Shopify-compat auto-delete behavior after 4h", async () => {
    const url = "https://autodelete.example.com/hook";
    const made = await subscribe("COLLECTIONS_CREATE", url, { preserveOnFailure: false });
    assert.equal(made.status, 201);
    const subId = made.json.webhookSubscription.uuid as string;

    await s.ok("POST", "/collections", { title: "AutoDelete", handle: `autodelete-${randomUUIDv7().slice(-6)}` }, 201);
    const fetcher = (async () => new Response("", { status: 503 })) as unknown as typeof globalThis.fetch;

    const t0 = new Date(Date.now() + 1000);
    let at = t0;
    let lastRes;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (attempt > 1) at = new Date(at.getTime() + retryDelayMs(attempt - 1));
      lastRes = await deliverWebhooks(s.db, config, { fetch: fetcher, now: at });
    }
    assert.equal(lastRes!.removed, 1);
    assert.equal((await s.admin("GET", `/webhooks/${subId}`)).status, 404);
  });

  test("db/0874_webhook_durability.sql replays idempotently against an already-migrated PG18 schema (indisvalid repair check)", async () => {
    const migrationSql = readFileSync(new URL("../../db/0874_webhook_durability.sql", import.meta.url), "utf8");
    const client = await s.pool.connect();
    try {
      await runMigrationFile(client, migrationSql);
      const { rows } = await client.query<{ indisvalid: boolean; indisready: boolean }>(
        `select indisvalid, indisready from pg_index where indexrelid = to_regclass('base.cm__webhook_deliveries_dead_letter_ix')`,
      );
      assert.deepEqual(rows, [{ indisvalid: true, indisready: true }]);
    } finally {
      client.release();
    }
  });
});

describe("immediate inline webhook delivery on Stripe settlement and free checkout", () => {
  test("Stripe checkout.session.completed, charge.refunded, and free ($0) checkout trigger inline webhook delivery without waiting for cron", async (tc) => {
    const restoreLog = setLogSink(() => {});
    const t = await testDatabase("whinline");
    tc.after(async () => {
      await settleWebhookDeliveries();
      await settleBackgroundEmails();
      await t.drop();
      restoreLog();
    });

    const shop = await seedShop(t.db, { stockA: 50, flatShippingMinor: 0n });
    const owner = await createKey(t.db, { orgId: shop.orgId, kind: "person", role: "owner", display: "Inline Owner" });
    const TOKEN = owner.key;
    await t.db.insert(discountCodes).values({
      orgId: shop.orgId, id: randomUUIDv7(), code: "FREE100", kind: "percentage", percentOff: "100", active: true,
    });

    const received: { topic: string; body: Json }[] = [];
    const inlineEvents: EventsConfig = {
      key: KEY,
      allowInsecure: true,
      inline: true,
      fetch: (async (_url: string, init: RequestInit) => {
        const headers = init.headers as Record<string, string>;
        received.push({ topic: headers["x-shopify-topic"]!, body: JSON.parse(String(init.body)) });
        return new Response("", { status: 200 });
      }) as unknown as typeof globalThis.fetch,
    };

    const stripe = new FakeStripe();
    const checkout = fakeDeps(stripe);
    const runtime = runtimeFor(t.db, standaloneGovernance(t.db), { stripe, checkout, events: inlineEvents });
    const app = new Hono();
    app.onError(onServerError);
    app.route("/", checkoutRoutes(t.db, checkout, undefined, { events: inlineEvents }));
    app.route("/", webhookRoutes(t.db, checkout, undefined, { events: inlineEvents }));
    app.route("/", adminRoutes(t.db, { runtime, events: inlineEvents }));

    const subscribeTopic = async (topic: string) => {
      const res = await app.request(`/admin/v1/orgs/${shop.orgId}/webhooks`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ topic, webhookSubscription: { callbackUrl: `https://receiver.example.com/${topic.replace("/", "-")}` } }),
      });
      assert.equal(res.status, 201, await res.text());
    };
    await subscribeTopic("orders/create");
    await subscribeTopic("orders/paid");
    await subscribeTopic("refunds/create");
    await settleWebhookDeliveries();
    received.length = 0;

    // 1. Stripe checkout.session.completed delivers orders/create & orders/paid inline without cron!
    const started = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "stripe-inline@example.com");
    const pi = "pi_inline_webhook_1";
    const completed = stripeEvent("checkout.session.completed", sessionObject({
      checkoutId: started.checkout.id, orgId: shop.orgId, sessionId: started.sessionId,
      amountTotal: Number(started.checkout.totalMinor), paymentStatus: "paid", email: "stripe-inline@example.com", paymentIntent: pi,
    }));
    assert.equal((await deliver(app, shop.orgId, completed)).status, 200);
    await settleWebhookDeliveries();
    assert.deepEqual(received.map((r) => r.topic).sort(), ["orders/create", "orders/paid"]);

    // 2. Stripe charge.refunded delivers refunds/create inline without cron!
    received.length = 0;
    const refunded = stripeEvent("charge.refunded", chargeObject({
      paymentIntent: pi,
      amountRefunded: 500,
      orgId: shop.orgId,
      refunds: [{ id: "re_inline_webhook_1", amount: 500, status: "succeeded", reason: "requested_by_customer" }],
    }));
    assert.equal((await deliver(app, shop.orgId, refunded)).status, 200);
    await settleWebhookDeliveries();
    assert.ok(received.some((r) => r.topic === "refunds/create"), `expected inline refunds/create, got ${JSON.stringify(received.map((r) => r.topic))}`);

    // 3. Free checkout ($0 order with 100% discount code) delivers orders/create & orders/paid inline without cron!
    received.length = 0;
    const { writeCart } = await import("../cart/cart.ts");
    const { cart } = await writeCart(shop.ctx, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: shop.B.gid, quantity: 1 }],
        discountCodes: ["FREE100"],
        buyerIdentity: {
          email: "free-inline@example.com",
          deliveryAddressPreferences: [{ deliveryAddress: { country: "Canada", address1: "1 Main St", city: "Ottawa", province: "ON", zip: "K1A 0B1" } }],
        },
      },
    });
    assert.ok(cart);
    const review = await app.request(`/checkout/${cart.credentials.token}?key=${cart.credentials.key}`);
    assert.equal(review.status, 200);
    const reviewHtml = await review.text();
    const action = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
    const confirmToken = /name="confirm_token" value="([^"]+)"/.exec(reviewHtml)?.[1] ?? "";
    const freeRes = await app.request(action, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
      body: new URLSearchParams({ confirm_token: confirmToken }).toString(),
    });
    assert.equal(freeRes.status, 303);
    await settleWebhookDeliveries();
    assert.deepEqual(received.map((r) => r.topic).sort(), ["orders/create", "orders/paid"]);
  });

  test("free ($0) browser and express checkouts scope inline webhook delivery with explicit orgId under forced tenant RLS", async (tc) => {
    const restoreLog = setLogSink(() => {});
    const { admin, app: roleDb } = await restrictedTestDatabase(tc, "whrlsfree");
    tc.after(async () => {
      await settleWebhookDeliveries();
      await settleBackgroundEmails();
      restoreLog();
    });

    const shopA = await seedShop(admin.db, { stockA: 50, flatShippingMinor: 0n });
    const shopB = await seedShop(admin.db, { stockA: 50, flatShippingMinor: 0n });
    const ownerA = await createKey(admin.db, { orgId: shopA.orgId, kind: "person", role: "owner", display: "RLS Owner A" });
    const ownerB = await createKey(admin.db, { orgId: shopB.orgId, kind: "person", role: "owner", display: "RLS Owner B" });
    await admin.db.insert(discountCodes).values({
      orgId: shopA.orgId, id: randomUUIDv7(), code: "FREE100", kind: "percentage", percentOff: "100", active: true,
    });

    const received: { topic: string; url: string; scopeOrgId: string | undefined }[] = [];
    // Deliberately NO onlyOrgId on inlineEvents: delivery must receive an explicit orgId from checkout routes!
    const inlineEvents: EventsConfig = {
      key: KEY,
      allowInsecure: true,
      inline: true,
      fetch: (async (url: string, init: RequestInit) => {
        const headers = init.headers as Record<string, string>;
        received.push({ topic: headers["x-shopify-topic"]!, url: String(url), scopeOrgId: orgInScope() });
        return new Response("", { status: 200 });
      }) as unknown as typeof globalThis.fetch,
    };

    const stripe = new FakeStripe();
    const checkout = fakeDeps(stripe, { paymentsShop: shopA.orgId });
    const adminRuntime = runtimeFor(admin.db, standaloneGovernance(admin.db), { stripe, checkout, events: inlineEvents });
    const adminApp = new Hono();
    adminApp.onError(onServerError);
    adminApp.route("/", checkoutRoutes(admin.db, checkout, undefined, { events: inlineEvents }));
    adminApp.route("/", adminRoutes(admin.db, { runtime: adminRuntime, events: inlineEvents }));

    const rlsRuntime = runtimeFor(roleDb.db, standaloneGovernance(roleDb.db), { stripe, checkout, events: inlineEvents });
    const rlsApp = new Hono();
    rlsApp.onError(onServerError);
    rlsApp.route("/", checkoutRoutes(roleDb.db, checkout, undefined, { events: inlineEvents }));
    rlsApp.route("/", adminRoutes(roleDb.db, { runtime: rlsRuntime, events: inlineEvents }));

    for (const topic of ["orders/create", "orders/paid"]) {
      const res = await adminApp.request(`/admin/v1/orgs/${shopA.orgId}/webhooks`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerA.key}`, "content-type": "application/json" },
        body: JSON.stringify({ topic, webhookSubscription: { callbackUrl: `https://shop-a.example.com/${topic.replace("/", "-")}` } }),
      });
      assert.equal(res.status, 201, await res.text());
    }
    const subB = await adminApp.request(`/admin/v1/orgs/${shopB.orgId}/webhooks`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerB.key}`, "content-type": "application/json" },
      body: JSON.stringify({ topic: "pages/create", webhookSubscription: { callbackUrl: "https://shop-b.example.com/pages-create" } }),
    });
    assert.equal(subB.status, 201, await subB.text());
    await settleWebhookDeliveries();

    // Queue an undelivered event for shopB; shopA's free checkout MUST NOT fan out or deliver shopB's webhook!
    await admin.db.insert(outbox).values({
      orgId: shopB.orgId, id: randomUUIDv7(), topic: "pages/create", payload: { id: 999 }, createdAt: new Date(Date.now() + 500),
    });
    received.length = 0;

    // 1. Browser free checkout on a non-routed host (no ambient withOrg, no routedShopOf): must bind shopA.orgId explicitly and isolate shopB!
    const { writeCart } = await import("../cart/cart.ts");
    const { cart: cart1 } = await writeCart(shopA.ctx, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: shopA.B.gid, quantity: 1 }],
        discountCodes: ["FREE100"],
        buyerIdentity: {
          email: "rls-free-browser-1@example.com",
          deliveryAddressPreferences: [{ deliveryAddress: { country: "Canada", address1: "1 Main St", city: "Ottawa", province: "ON", zip: "K1A 0B1" } }],
        },
      },
    });
    assert.ok(cart1);
    const review1 = await adminApp.request(`/checkout/${cart1.credentials.token}?key=${cart1.credentials.key}`);
    assert.equal(review1.status, 200);
    const html1 = await review1.text();
    const action1 = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(html1)?.[1] ?? "";
    const token1 = /name="confirm_token" value="([^"]+)"/.exec(html1)?.[1] ?? "";
    const freeRes1 = await adminApp.request(action1, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
      body: new URLSearchParams({ confirm_token: token1 }).toString(),
    });
    assert.equal(freeRes1.status, 303);
    await settleWebhookDeliveries();
    assert.deepEqual(received.map((r) => r.topic).sort(), ["orders/create", "orders/paid"], "shopB webhook must not be drained by shopA free checkout");
    assert.ok(received.every((r) => r.scopeOrgId === shopA.orgId), `expected explicit orgInScope=${shopA.orgId}, got ${JSON.stringify(received)}`);

    // 2. Browser free checkout under forced tenant RLS (NOSUPERUSER NOBYPASSRLS role).
    received.length = 0;
    const { cart: cart2 } = await writeCart(shopA.ctx, {
      kind: "create",
      input: {
        lines: [{ merchandiseId: shopA.B.gid, quantity: 1 }],
        discountCodes: ["FREE100"],
        buyerIdentity: {
          email: "rls-free-browser-2@example.com",
          deliveryAddressPreferences: [{ deliveryAddress: { country: "Canada", address1: "1 Main St", city: "Ottawa", province: "ON", zip: "K1A 0B1" } }],
        },
      },
    });
    assert.ok(cart2);
    const review2 = await withOrg(shopA.orgId, () => rlsApp.request(`/checkout/${cart2.credentials.token}?key=${cart2.credentials.key}`));
    assert.equal(review2.status, 200);
    const html2 = await review2.text();
    const action2 = /<form[^>]*method="post"[^>]*action="([^"]+)"/.exec(html2)?.[1] ?? "";
    const token2 = /name="confirm_token" value="([^"]+)"/.exec(html2)?.[1] ?? "";
    const freeRes2 = await withOrg(shopA.orgId, () => rlsApp.request(action2, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "http://store.test" },
      body: new URLSearchParams({ confirm_token: token2 }).toString(),
    }));
    assert.equal(freeRes2.status, 303);
    await settleWebhookDeliveries();
    assert.deepEqual(received.map((r) => r.topic).sort(), ["orders/create", "orders/paid"]);
    assert.ok(received.every((r) => r.scopeOrgId === shopA.orgId));

    // 3. Express free checkout under forced tenant RLS: must also deliver inline webhooks with explicit orgId!
    received.length = 0;
    const expressRes = await withOrg(shopA.orgId, () => rlsApp.request("http://archway.test/checkout/express/session", {
      method: "POST",
      headers: { origin: "http://store.test", "content-type": "application/json" },
      body: JSON.stringify({
        variantId: shopA.B.gid,
        quantity: 1,
        discountCode: "FREE100",
        email: "rls-free-express@example.com",
        shippingAddress: { countryCode: "CA", provinceCode: "ON", city: "Ottawa", postalCode: "K1A 0B1", address1: "2 Main St" },
      }),
    }, { incoming: { socket: { remoteAddress: "192.0.2.2" } } }));
    assert.equal(expressRes.status, 200, await expressRes.text());
    await settleWebhookDeliveries();
    assert.deepEqual(received.map((r) => r.topic).sort(), ["orders/create", "orders/paid"]);
    assert.ok(received.every((r) => r.scopeOrgId === shopA.orgId));
  });
});
