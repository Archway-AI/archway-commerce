// WEBHOOK-DELIVERY-OBS1 (db/0834): each delivery keeps the category of its first finished try (written once, so a later success does not erase why the
// first try failed) and acked_at, the time the sender saw the receiver's 2xx, read after the HTTP call returns rather than at the batch's start.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { outbox, RESPONSE_CATEGORIES } from "../db/schema.ts";
import { createSubscription, drainWebhooks, responseCategory, retryDelayMs, retryDelivery, subscriptionInput } from "./webhooks.ts";
import type { EventsConfig } from "./webhooks.ts";

// A topic with no renderer: the outbox payload is the body.
const TOPIC = "redirects/create";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Reply = (attempt: number) => Promise<number> | number;

/** A local receiver: `reply` gets the 1-based request number; `answeredAt` holds when each answer was written. */
async function receiver(reply: Reply) {
  const state = { requests: 0, answeredAt: [] as number[] };
  const server = createServer((req, res) => {
    const n = ++state.requests;
    req.resume();
    req.on("end", async () => {
      const status = await reply(n);
      if (res.destroyed || req.socket.destroyed) return;
      state.answeredAt.push(Date.now());
      res.writeHead(status).end();
    });
  });
  server.keepAliveTimeout = 1;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  const close = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  return { state, url, close };
}

type Row = {
  subscription_id: string; outbox_id: string;
  attempts: number; response_code: number | null; last_error: string | null; first_response_category: string | null;
  acked_at: Date | null; delivered_at: Date | null; last_attempt_at: Date | null; next_attempt_at: Date;
};

async function world(tag: string, url: string) {
  const t = await testDatabase(tag);
  const { orgId } = await seedShop(t.db);
  const config: EventsConfig = { key: "obs-test-webhook-key", allowInsecure: true, inline: false, onlyOrgId: orgId };
  await withTx(t.db, (tx) => createSubscription(tx, orgId, config, subscriptionInput({ topic: TOPIC, webhookSubscription: { callbackUrl: url } }, config), true));
  await t.db.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: TOPIC, payload: { id: 1, path: "/old", target: "/new" } });
  const row = async () => {
    const { rows } = await t.pool.query<Row>(`
      select subscription_id, outbox_id, attempts, response_code, last_error, first_response_category, acked_at, delivered_at, last_attempt_at, next_attempt_at
      from base.cm__webhook_deliveries where org_id = $1`, [orgId]);
    assert.equal(rows.length, 1);
    return rows[0]!;
  };
  const subscriptions = async () => (await t.pool.query<{ n: number }>("select count(*)::int as n from base.cm__webhook_subscriptions where org_id = $1", [orgId])).rows[0]!.n;
  return { ...t, orgId, config, row, subscriptions };
}

/** A run late enough that a row failed at `failedAt`'s try is due again. */
const afterRetry = (row: Row) => new Date(new Date(row.next_attempt_at).getTime() + 1000);

test("responseCategory maps every outcome to a bounded label and never to receiver text", () => {
  const cases: [number, string | null, string][] = [
    [200, null, "http_2xx"], [204, null, "http_2xx"],
    [301, "HTTP 301", "http_3xx"], [302, "HTTP 302", "http_3xx"],
    [400, "HTTP 400", "http_4xx"], [404, "HTTP 404", "http_4xx"], [410, "HTTP 410", "http_410"], [429, "HTTP 429", "http_429"],
    [500, "HTTP 500", "http_5xx"], [503, "HTTP 503", "http_5xx"], [599, "HTTP 599", "http_5xx"], [600, "HTTP 600", "http_other"],
    [0, "TimeoutError", "timeout"], [0, "AbortError", "timeout"],
    [0, "TypeError", "network_error"], [0, "EgressRefused", "network_error"], [0, "Error", "network_error"],
  ];
  for (const [status, error, category] of cases) assert.equal(responseCategory(status, error), category, `${status} ${error}`);
  for (const [status, error] of cases) assert.ok((RESPONSE_CATEGORIES as readonly string[]).includes(responseCategory(status, error)));
});

test("a slow 200 receiver: acked_at is read after the ack, not at the batch's start, and the first try's category is http_2xx", async (t) => {
  const DELAY = 100;
  const r = await receiver(async () => { await sleep(DELAY); return 200; });
  t.after(r.close);
  const w = await world("obs_slow_ack", r.url);
  t.after(() => w.drop());

  const batchStart = Date.now();
  const result = await drainWebhooks(w.db, w.config, { deadline: Date.now() + 10_000 });
  assert.equal(result.delivered, 1);
  const row = await w.row();
  const ackObservedAt = r.state.answeredAt[0]!;
  const ackedAt = new Date(row.acked_at!).getTime();
  assert.ok(ackedAt - batchStart >= DELAY, `acked ${ackedAt - batchStart} ms after the batch began, receiver waited ${DELAY} ms`);
  assert.ok(ackedAt >= ackObservedAt, "acked_at is no earlier than the receiver's answer");
  assert.equal(new Date(row.delivered_at!).getTime(), ackedAt, "delivered_at is never earlier than acked_at");
  assert.equal(new Date(row.last_attempt_at!).getTime(), ackedAt);
  assert.equal(row.attempts, 1);
  assert.equal(row.response_code, 200);
  assert.equal(row.first_response_category, "http_2xx");
});

const firstFailures: { name: string; category: string; reply: Reply; fetch?: typeof fetch }[] = [
  { name: "503", category: "http_5xx", reply: (n) => (n === 1 ? 503 : 200) },
  { name: "429", category: "http_429", reply: (n) => (n === 1 ? 429 : 200) },
  {
    name: "timeout", category: "timeout", reply: () => 200,
    fetch: async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); },
  },
];

for (const failure of firstFailures) {
  test(`attempt 1 fails (${failure.name}), attempt 2 succeeds: the success is recorded and the first category is kept`, async (t) => {
    const r = await receiver(failure.reply);
    t.after(r.close);
    const w = await world(`obs_retry_${failure.name}`, r.url);
    t.after(() => w.drop());

    // Fan-out uses PostgreSQL now() for the due time, so claim with a later fixed clock.
    const now = new Date(Date.now() + 5 * 60_000);
    const first = await drainWebhooks(w.db, w.config, { now, fetch: failure.fetch });
    assert.equal(first.failed, 1);
    const failed = await w.row();
    assert.equal(failed.attempts, 1);
    assert.equal(failed.first_response_category, failure.category);
    assert.equal(failed.acked_at, null, "a failed try records no ack");
    assert.equal(failed.delivered_at, null);
    assert.ok(failed.last_error);
    assert.equal(failed.next_attempt_at.getTime(), now.getTime() + retryDelayMs(1));

    const second = await drainWebhooks(w.db, w.config, { now: afterRetry(failed) });
    assert.equal(second.delivered, 1);
    const delivered = await w.row();
    assert.equal(delivered.attempts, 2);
    assert.equal(delivered.response_code, 200);
    assert.equal(delivered.last_error, null);
    assert.notEqual(delivered.acked_at, null);
    assert.equal(delivered.first_response_category, failure.category, "the success does not overwrite the first try's category");
  });
}

test("manual retry clears the previous ack and keeps the first failure through redelivery", async (t) => {
  const r = await receiver((n) => n === 1 ? 503 : 200);
  t.after(r.close);
  const w = await world("obs_manual_retry", r.url);
  t.after(() => w.drop());

  await drainWebhooks(w.db, w.config);
  const firstAck = afterRetry(await w.row());
  await drainWebhooks(w.db, w.config, { now: firstAck });
  const delivered = await w.row();
  assert.deepEqual(delivered.acked_at, firstAck);
  assert.deepEqual(delivered.delivered_at, firstAck);

  await withTx(w.db, (tx) => retryDelivery(tx, w.orgId, delivered.subscription_id, delivered.outbox_id));
  const pending = await w.row();
  assert.equal(pending.delivered_at, null);
  assert.equal(pending.acked_at, null);
  assert.equal(pending.first_response_category, "http_5xx");

  const nextAck = new Date(firstAck.getTime() + 1000);
  await drainWebhooks(w.db, w.config, { now: nextAck });
  const redelivered = await w.row();
  assert.deepEqual(redelivered.acked_at, nextAck);
  assert.deepEqual(redelivered.delivered_at, nextAck);
  assert.equal(redelivered.first_response_category, "http_5xx");
});

test("a transport error first is network_error, and later different failures never replace the first category", async (t) => {
  const r = await receiver(() => 200);
  t.after(r.close);
  const w = await world("obs_network", r.url);
  t.after(() => w.drop());

  const refused: typeof fetch = async () => { throw new TypeError("fetch failed"); };
  await drainWebhooks(w.db, w.config, { fetch: refused, deadline: Date.now() + 10_000 });
  let row = await w.row();
  assert.deepEqual([row.attempts, row.first_response_category, row.last_error], [1, "network_error", "TypeError"]);

  const busy: typeof fetch = async () => new Response(null, { status: 429 });
  await drainWebhooks(w.db, w.config, { fetch: busy, now: afterRetry(row), deadline: Date.now() + 10_000 });
  row = await w.row();
  assert.deepEqual([row.attempts, row.response_code, row.last_error, row.first_response_category], [2, 429, "HTTP 429", "network_error"]);

  await drainWebhooks(w.db, w.config, { now: afterRetry(row), deadline: Date.now() + 10_000 });
  row = await w.row();
  assert.deepEqual([row.attempts, row.response_code, row.last_error, row.first_response_category], [3, 200, null, "network_error"]);
  assert.notEqual(row.acked_at, null);
});

test("410 Gone still ends the subscription after one try", async (t) => {
  const r = await receiver(() => 410);
  t.after(r.close);
  const w = await world("obs_gone", r.url);
  t.after(() => w.drop());

  // The subscription's removal cascades to its deliveries, so only the outcome is checked here; the 410 category is covered by responseCategory's test.
  const result = await drainWebhooks(w.db, w.config, { deadline: Date.now() + 10_000 });
  assert.equal(result.gone, 1);
  assert.equal(await w.subscriptions(), 0, "the subscription ended");
  assert.equal(r.state.requests, 1);
});

test("a fixed clock (opts.now) still stamps delivered_at, last_attempt_at and acked_at with that time", async (t) => {
  const r = await receiver(() => 200);
  t.after(r.close);
  const w = await world("obs_fixed_clock", r.url);
  t.after(() => w.drop());

  const now = new Date(Date.now() + 5 * 60_000);
  await drainWebhooks(w.db, w.config, { now, deadline: Date.now() + 10_000 });
  const row = await w.row();
  for (const at of [row.delivered_at, row.last_attempt_at, row.acked_at]) assert.equal(new Date(at!).getTime(), now.getTime());
  assert.equal(row.first_response_category, "http_2xx");
});

test("an untried give-back after stalled preparation sets no category and no ack; the later delivery sets both", async (t) => {
  const r = await receiver(() => 200);
  t.after(r.close);
  const w = await world("obs_stalled_prep", r.url);
  t.after(() => w.drop());

  // As in drain.test.ts: the pre-send recheck waits on a locked subscription row until after the deadline.
  const blocker = await w.pool.connect();
  await blocker.query("begin");
  await blocker.query("select 1 from base.cm__webhook_subscriptions where org_id = $1 for no key update", [w.orgId]);
  const deadline = Date.now() + 300;
  const unblock = sleep(700).then(() => blocker.query("commit")).finally(() => blocker.release());
  const stalled = await drainWebhooks(w.db, w.config, { deadline });
  await unblock;
  assert.equal(stalled.claimed, 1);
  assert.equal(r.state.requests, 0);
  const given = await w.row();
  assert.deepEqual([given.attempts, given.first_response_category, given.acked_at, given.last_attempt_at], [0, null, null, null]);

  const next = await drainWebhooks(w.db, w.config, { deadline: Date.now() + 10_000 });
  assert.equal(next.delivered, 1);
  const row = await w.row();
  assert.equal(row.attempts, 1);
  assert.equal(row.first_response_category, "http_2xx");
  assert.notEqual(row.acked_at, null);
});
