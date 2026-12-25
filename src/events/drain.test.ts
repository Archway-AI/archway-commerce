// The cron drain (WAVE-B4-WEBHOOK-DRAIN): one call to /internal/webhooks/deliver claims batch after batch until the queue is empty or the deadline
// passes, sends each batch DELIVERY_CONCURRENCY at a time over real sockets, gives back untried leases at the deadline, stops at once when a
// receiver is down, and never sends one delivery twice when two drains overlap.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { outbox } from "../db/schema.ts";
import { shopCronDeadline } from "../ops/shop-schedule.ts";
import { eventCronRoutes } from "./routes.ts";
import { BATCH, createSubscription, DELIVERY_CONCURRENCY, PER_SUBSCRIPTION_CONCURRENCY, drainWebhooks, fanOut, retryDelayMs, subscriptionInput } from "./webhooks.ts";
import type { DeliverResult, EventsConfig } from "./webhooks.ts";

const CRON = "drain-test-cron-secret";
// A topic with no renderer: the outbox payload is the body, so the test measures the drain and not a resource read.
const TOPIC = "redirects/create";

type Reply = (path: string) => Promise<number> | number;

/** A local receiver: counts every request, the most in flight at once, and the webhook ids whose 2xx reached a sender still waiting for it. */
async function receiver(reply: Reply) {
  const state = { requests: 0, inFlight: 0, maxInFlight: 0, ok: [] as string[] };
  const server = createServer((req, res) => {
    state.requests++;
    state.inFlight++;
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    req.resume();
    req.on("end", async () => {
      const status = await reply(req.url ?? "/");
      state.inFlight--;
      // A sender that gave up (its try timed out) never sees the answer: that try failed and will be retried.
      if (res.destroyed || req.socket.destroyed) return;
      if (status >= 200 && status < 300) state.ok.push(String(req.headers["x-shopify-webhook-id"]));
      res.writeHead(status).end();
    });
  });
  server.keepAliveTimeout = 1;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  const close = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  return { state, url, close };
}

/** A shop with one subscription to `url` and `count` queued outbox rows for it. */
async function world(tag: string, url: string, count: number) {
  const t = await testDatabase(tag);
  const { orgId } = await seedShop(t.db);
  const config: EventsConfig = { key: "drain-test-webhook-key", allowInsecure: true, inline: false, onlyOrgId: orgId };
  await withTx(t.db, (tx) => createSubscription(tx, orgId, config, subscriptionInput({ topic: TOPIC, webhookSubscription: { callbackUrl: url } }, config), true));
  await t.db.insert(outbox).values(Array.from({ length: count }, (_, i) => ({ orgId, id: randomUUIDv7(), topic: TOPIC, payload: { id: i + 1, path: `/old-${i}`, target: `/new-${i}` } })));
  const rows = async () => (await t.pool.query<{ attempts: number; delivered: boolean; due_now: boolean; lease_held: boolean }>(`
    select attempts, delivered_at is not null as delivered, next_attempt_at <= clock_timestamp() as due_now,
      next_attempt_at > clock_timestamp() + interval '30 seconds' and attempts = 0 as lease_held
    from base.cm__webhook_deliveries where org_id = $1`, [orgId])).rows;
  return { ...t, orgId, config, rows };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function scheduledDrain(w: Awaited<ReturnType<typeof world>>, budgetMs: number): Promise<DeliverResult> {
  const response = await eventCronRoutes(w.db, w.config, CRON).request("/internal/webhooks/deliver",
    { headers: { authorization: `Bearer ${CRON}` } }, { [shopCronDeadline]: Date.now() + budgetMs });
  assert.equal(response.status, 200);
  return response.json();
}

test("scheduled drain defers a delivery until its full response window fits", async (t) => {
  const r = await receiver(() => 200);
  t.after(r.close);
  const w = await world("drain_window", r.url, 1);
  t.after(() => w.drop());

  const short = await scheduledDrain(w, 4_999);
  assert.equal(short.claimed, 0);
  assert.equal(r.state.requests, 0);
  assert.equal(short.fannedOut, 0);
  assert.deepEqual(await w.rows(), [], "no delivery work starts without time for a request");

  const next = await scheduledDrain(w, 10_000);
  assert.equal(next.fannedOut, 1);
  assert.equal(next.delivered, 1);
  assert.equal(r.state.requests, 1);
});

test("scheduled drain gives back a lease when preparation consumes the response window", async (t) => {
  const r = await receiver(() => 200);
  t.after(r.close);
  const w = await world("drain_window_prep", r.url, 1);
  t.after(() => w.drop());

  // Block the pre-send subscription recheck, then advance the clock while it waits.
  const blocker = await w.pool.connect();
  await blocker.query("begin");
  await blocker.query("select 1 from base.cm__webhook_subscriptions where org_id = $1 for no key update", [w.orgId]);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const started = scheduledDrain(w, 6_000);
  try {
    const end = performance.now() + 5_000;
    while (!(await blocker.query("select 1 from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))")).rowCount) {
      assert.ok(performance.now() < end, "the delivery reached the subscription recheck");
      await sleep(10);
    }
    t.mock.timers.tick(2_000);
  } finally {
    await blocker.query("rollback");
    blocker.release();
  }

  const result = await started;
  assert.equal(result.claimed, 1);
  assert.equal(r.state.requests, 0);
  assert.deepEqual(await w.rows(), [{ attempts: 0, delivered: false, due_now: true, lease_held: false }]);
  const history = await w.pool.query(`
    select last_attempt_at, first_response_category, acked_at
    from base.cm__webhook_deliveries where org_id = $1`, [w.orgId]);
  assert.deepEqual(history.rows, [{ last_attempt_at: null, first_response_category: null, acked_at: null }]);
  assert.equal((await scheduledDrain(w, 10_000)).delivered, 1);
  assert.equal(r.state.requests, 1);
});

test("scheduled drain picks up an event queued during an exactly full batch", async (t) => {
  let queued: Promise<unknown> | undefined;
  const r = await receiver(async (): Promise<number> => {
    queued ??= w.db.insert(outbox).values({ orgId: w.orgId, id: randomUUIDv7(), topic: TOPIC,
      payload: { id: BATCH + 1, path: "/later", target: "/next" } }).execute();
    await queued;
    return 200;
  });
  t.after(r.close);
  const w = await world("drain_full", r.url, BATCH);
  t.after(() => w.drop());

  const result = await scheduledDrain(w, 30_000);
  assert.equal(result.fannedOut, BATCH + 1);
  assert.equal(result.delivered, BATCH + 1);
  assert.equal(r.state.requests, BATCH + 1);
  assert.equal(new Set(r.state.ok).size, BATCH + 1);
  assert.equal((await w.rows()).filter((row) => row.delivered && row.attempts === 1).length, BATCH + 1);
});

test("one cron call delivers 350 queued deliveries, each once, at most DELIVERY_CONCURRENCY in flight", async (t) => {
  // 10 ms per answer, so the batch's sends overlap and the in-flight ceiling is what bounds them.
  const r = await receiver(async () => { await sleep(10); return 200; });
  t.after(r.close);
  const COUNT = 350;
  const w = await world("drain_bulk", r.url, COUNT);
  t.after(() => w.drop());

  const started = performance.now();
  const res = await eventCronRoutes(w.db, w.config, CRON).request("/internal/webhooks/deliver", { method: "POST", headers: { authorization: `Bearer ${CRON}` } });
  const elapsed = performance.now() - started;
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { fannedOut: COUNT, claimed: COUNT, delivered: COUNT, failed: 0, gone: 0, removed: 0, filtered: 0 });
  assert.ok(COUNT > 3 * BATCH, "the queue spans several claims");
  assert.equal(r.state.requests, COUNT);
  assert.equal(new Set(r.state.ok).size, COUNT, "no delivery was sent twice");
  assert.ok(r.state.maxInFlight > 1 && r.state.maxInFlight <= DELIVERY_CONCURRENCY, `in flight at once: ${r.state.maxInFlight}`);
  const rows = await w.rows();
  assert.equal(rows.filter((row) => row.delivered && row.attempts === 1).length, COUNT);
  t.diagnostic(`drain: ${COUNT} deliveries in ${elapsed.toFixed(0)} ms = ${(COUNT / (elapsed / 1000)).toFixed(0)}/s, max in flight ${r.state.maxInFlight}`);
});

test("a slow receiver and a tight deadline: the drain stops on time and gives every untried lease back", async (t) => {
  const r = await receiver(async () => { await sleep(250); return 200; });
  t.after(r.close);
  const COUNT = 100;
  const w = await world("drain_deadline", r.url, COUNT);
  t.after(() => w.drop());

  const started = Date.now();
  const deadline = started + 600;
  const result = await drainWebhooks(w.db, w.config, { deadline });
  const overrun = Date.now() - deadline;
  // A send that starts before the deadline waits at most until it; the writes after it are all that may follow.
  assert.ok(overrun < 1_000, `overran the deadline by ${overrun} ms`);
  assert.equal(result.claimed, COUNT);
  assert.ok(result.delivered >= PER_SUBSCRIPTION_CONCURRENCY && result.delivered < COUNT, `delivered ${result.delivered}`);

  const rows = await w.rows();
  const released = rows.filter((row) => row.attempts === 0 && !row.delivered);
  assert.ok(released.length > 0, "some deliveries were never tried");
  assert.equal(result.delivered + result.failed + released.length, COUNT, "every claimed row was sent, failed or given back");
  assert.ok(released.every((row) => row.due_now), "a given-back lease is due again at once");
  assert.equal(rows.filter((row) => row.lease_held).length, 0, "no untried row is left leased");

  // The next run takes what was given back; the timed-out tries wait for their retry, and nothing delivered is sent again.
  await sleep(300);
  const before = r.state.ok.length;
  const next = await drainWebhooks(w.db, w.config, { deadline: Date.now() + 10_000 });
  assert.equal(next.delivered, released.length);
  assert.equal(r.state.ok.length - before, released.length);
  assert.equal(new Set(r.state.ok).size, r.state.ok.length, "no delivery was answered 2xx twice");
});

test("preparation that stalls past the deadline sends nothing, counts no try, and gives the lease back due at once", async (t) => {
  const r = await receiver(() => 200);
  t.after(r.close);
  const w = await world("drain_stalled_prep", r.url, 1);
  t.after(() => w.drop());

  // Another session holds the subscription row so the pre-send recheck (claimStillHolds, `for share`) waits until after the deadline. No key update
  // lets the fan-out's foreign key check (`for key share`) through, so the row is fanned out and claimed before the stall.
  const blocker = await w.pool.connect();
  await blocker.query("begin");
  await blocker.query("select 1 from base.cm__webhook_subscriptions where org_id = $1 for no key update", [w.orgId]);
  const deadline = Date.now() + 300;
  const unblock = sleep(700).then(() => blocker.query("commit")).finally(() => blocker.release());
  const stalled = await drainWebhooks(w.db, w.config, { deadline });
  await unblock;
  assert.ok(Date.now() > deadline, "the recheck resolved after the deadline");
  assert.equal(stalled.claimed, 1);
  assert.equal(stalled.delivered + stalled.failed + stalled.gone + stalled.filtered, 0);
  assert.equal(r.state.requests, 0, "no request was sent after the deadline");
  assert.deepEqual(await w.rows(), [{ attempts: 0, delivered: false, due_now: true, lease_held: false }], "the untried lease is given back, due at once");

  const next = await drainWebhooks(w.db, w.config, { deadline: Date.now() + 10_000 });
  assert.equal(next.delivered, 1);
  assert.equal(r.state.requests, 1, "the delivery is sent exactly once");
  assert.deepEqual((await w.rows()).map(({ attempts, delivered }) => ({ attempts, delivered })), [{ attempts: 1, delivered: true }]);
});

test("a give-back write that fails once counts no try, marks nothing failing, and the row is sent once after its lease runs out", async (t) => {
  const r = await receiver(() => 200);
  t.after(r.close);
  const w = await world("drain_release_fails", r.url, 1);
  t.after(() => w.drop());

  // The pre-send give-back's UPDATE fails once with a transient error; every other statement runs as usual.
  const dialect = new PgDialect();
  let thrown = 0;
  const db = new Proxy(w.db, {
    get(target, prop, receiver) {
      if (prop !== "execute") return Reflect.get(target, prop, receiver);
      return (query: SQL) => {
        if (!thrown && dialect.sqlToQuery(query).sql.includes("least(next_attempt_at, clock_timestamp())")) {
          thrown++;
          return Promise.reject(new Error("terminating connection due to administrator command"));
        }
        return target.execute(query);
      };
    },
  });

  // As in the stalled-preparation test: the pre-send recheck waits on a locked subscription row until after the deadline.
  const blocker = await w.pool.connect();
  await blocker.query("begin");
  await blocker.query("select 1 from base.cm__webhook_subscriptions where org_id = $1 for no key update", [w.orgId]);
  const deadline = Date.now() + 300;
  const unblock = sleep(700).then(() => blocker.query("commit")).finally(() => blocker.release());
  const stalled = await drainWebhooks(db, w.config, { deadline });
  await unblock;
  assert.equal(thrown, 1, "the give-back write failed once");
  assert.equal(stalled.claimed, 1);
  assert.equal(stalled.failed, 0);
  assert.equal(stalled.delivered + stalled.gone + stalled.removed + stalled.filtered, 0);
  assert.equal(r.state.requests, 0, "nothing was sent");
  const { rows: [held] } = await w.pool.query<{ attempts: number; failing_since: Date | null; last_error: string | null; lease_until: Date; subs: number }>(`
    select d.attempts, s.failing_since, d.last_error, d.next_attempt_at as lease_until,
      (select count(*)::int from base.cm__webhook_subscriptions where org_id = $1) as subs
    from base.cm__webhook_deliveries d join base.cm__webhook_subscriptions s on s.org_id = d.org_id and s.id = d.subscription_id where d.org_id = $1`, [w.orgId]);
  assert.equal(held!.attempts, 0, "no try was counted");
  assert.equal(held!.failing_since, null, "the subscription is not marked failing");
  assert.equal(held!.last_error, null);
  assert.equal(held!.subs, 1, "the subscription still exists");
  assert.deepEqual((await w.rows()).map(({ lease_held }) => lease_held), [true], "the row keeps its lease until it runs out");

  // Once the lease has run out, one ordinary run sends it exactly once.
  const next = await drainWebhooks(w.db, w.config, { now: new Date(new Date(held!.lease_until).getTime() + 1000), deadline: Date.now() + 10_000 });
  assert.equal(next.delivered, 1);
  assert.equal(next.failed, 0);
  assert.equal(r.state.requests, 1, "the delivery is sent exactly once");
  assert.deepEqual((await w.rows()).map(({ attempts, delivered }) => ({ attempts, delivered })), [{ attempts: 1, delivered: true }]);
});

test("a receiver that is down: one claim fails, the rows back off, and the drain does not spin", async (t) => {
  const r = await receiver(() => 503);
  t.after(r.close);
  const COUNT = 150;
  const LIMIT = 50;
  const w = await world("drain_down", r.url, COUNT);
  t.after(() => w.drop());

  const started = performance.now();
  const result = await drainWebhooks(w.db, w.config, { limit: LIMIT, deadline: Date.now() + 30_000 });
  const elapsed = performance.now() - started;
  assert.deepEqual(result, { fannedOut: COUNT, claimed: LIMIT, delivered: 0, failed: LIMIT, gone: 0, removed: 0, filtered: 0 });
  assert.equal(r.state.requests, LIMIT, "only the first claim was sent");
  assert.ok(elapsed < 5_000, `took ${elapsed.toFixed(0)} ms`);

  const { rows: tried } = await w.pool.query<{ waits_ms: number }>(`
    select extract(epoch from next_attempt_at - clock_timestamp()) * 1000 as waits_ms
    from base.cm__webhook_deliveries where org_id = $1 and attempts = 1`, [w.orgId]);
  assert.equal(tried.length, LIMIT);
  assert.ok(tried.every((row) => row.waits_ms > retryDelayMs(1) - 10_000), "each failed try waits for its first retry");
  assert.equal((await w.rows()).filter((row) => row.attempts === 0 && row.due_now).length, COUNT - LIMIT, "the rest stay queued for the next run");
});

test("two overlapping drains send every delivery exactly once", async (t) => {
  const r = await receiver(async () => { await sleep(2); return 200; });
  t.after(r.close);
  const COUNT = 400;
  const w = await world("drain_twice", r.url, COUNT);
  t.after(() => w.drop());

  const deadline = Date.now() + 30_000;
  const [a, b] = await Promise.all([drainWebhooks(w.db, w.config, { limit: 50, deadline }), drainWebhooks(w.db, w.config, { limit: 50, deadline })]);
  assert.equal(a.fannedOut + b.fannedOut, COUNT, "fan-out inserts each delivery once");
  assert.equal(a.delivered + b.delivered, COUNT);
  assert.equal(a.failed + b.failed, 0);
  assert.equal(r.state.requests, COUNT);
  assert.equal(new Set(r.state.ok).size, COUNT, "no delivery was sent twice");
  assert.equal((await w.rows()).filter((row) => row.delivered && row.attempts === 1).length, COUNT);
  t.diagnostic(`overlap: a delivered ${a.delivered}, b delivered ${b.delivered}`);
});

for (const workers of [1, 2]) {
  test(`a full claim of slow failures leaves capacity for another subscription with ${workers} drain(s)`, async (t) => {
    const gate = Promise.withResolvers<void>();
    const slow = await receiver(async () => { await gate.promise; return 500; });
    const healthy = await receiver(() => 200);
    t.after(slow.close);
    t.after(healthy.close);
    const count = workers * BATCH;
    const w = await world("drain_isolation", slow.url, count);
    t.after(() => w.drop());
    await withTx(w.db, (tx) => createSubscription(tx, w.orgId, w.config,
      subscriptionInput({ topic: TOPIC, webhookSubscription: { callbackUrl: healthy.url } }, w.config), true));
    await w.db.insert(outbox).values({ orgId: w.orgId, id: randomUUIDv7(), topic: TOPIC, payload: { id: count + 1 } });

    const drains = Promise.all(Array.from({ length: workers }, () => drainWebhooks(w.db, w.config)));
    const until = performance.now() + 5_000;
    while ((!healthy.state.ok.length || slow.state.maxInFlight < 25) && performance.now() < until) await sleep(10);
    const early = healthy.state.ok.length;
    gate.resolve();
    const results = await drains;
    assert.equal(early, 1, "healthy delivery finishes before any slow reply");
    assert.equal(slow.state.maxInFlight, 25, "the cap is shared across drains");
    assert.equal(results.reduce((sum, r) => sum + r.delivered, 0), 1);
    assert.equal(results.reduce((sum, r) => sum + r.failed, 0), slow.state.requests);
  });
}

test("a retry that becomes due while the previous claim settles is sent during this drain", async (t) => {
  const w = await world("drain_due", "http://127.0.0.1:12345/hook", 3);
  t.after(() => w.drop());
  assert.equal(await fanOut(w.db, new Date(), w.orgId), 3);
  await w.pool.query(`
    update base.cm__webhook_deliveries set attempts = 1, next_attempt_at = now() + interval '1 hour'
    where org_id = $1 and outbox_id = (
      select outbox_id from base.cm__webhook_deliveries where org_id = $1 order by outbox_id limit 1)
  `, [w.orgId]);

  const prior = Promise.withResolvers<void>();
  const unblock = setTimeout(prior.resolve, 4_000);
  t.after(() => clearTimeout(unblock));
  let requests = 0;
  const fetch: typeof globalThis.fetch = async () => {
    if (++requests === 2) await prior.promise;
    return new Response(null, { status: 204 });
  };
  let claims = 0;
  const dialect = new PgDialect();
  const db = new Proxy(w.db, {
    get(target, prop, receiver) {
      if (prop !== "execute") return Reflect.get(target, prop, receiver);
      return async (query: SQL) => {
        const result = await target.execute(query);
        if (dialect.sqlToQuery(query).sql.includes("with picked as materialized") && ++claims === 2) {
          assert.equal(result.rows.length, 0);
          await w.pool.query("update base.cm__webhook_deliveries set next_attempt_at = now() where org_id = $1 and attempts = 1 and delivered_at is null", [w.orgId]);
          prior.resolve();
        }
        return result;
      };
    },
  });
  const result = await drainWebhooks(db, w.config, { fetch, limit: 2, maxBatches: 3, deadline: Date.now() + 15_000, reserveRequestWindow: true });
  assert.equal(result.delivered, 3);
  assert.equal(result.fannedOut, 0);
  assert.equal(requests, 3);
  assert.equal(claims, 3);
  assert.deepEqual((await w.rows()).map(row => row.attempts).sort(), [1, 1, 2]);
});

test("a lost acknowledgement write stops queued sends, releases untried leases and settles started requests", async (t) => {
  const count = PER_SUBSCRIPTION_CONCURRENCY + 1;
  const w = await world("drain_ack", "http://127.0.0.1:12345/hook", count);
  t.after(() => w.drop());
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const unblock = setTimeout(() => { started.resolve(); release.resolve(); }, 4_000);
  t.after(() => clearTimeout(unblock));
  let requests = 0;
  const fetch: typeof globalThis.fetch = async () => {
    const request = ++requests;
    if (requests === PER_SUBSCRIPTION_CONCURRENCY) started.resolve();
    await (request === 1 ? started : release).promise;
    return new Response(null, { status: 204 });
  };
  const dialect = new PgDialect();
  const failure = new Error("acknowledgement write failed");
  let injected = false;
  const db = new Proxy(w.db, {
    get(target, prop, receiver) {
      if (prop !== "execute") return Reflect.get(target, prop, receiver);
      return (query: SQL) => {
        if (!injected && dialect.sqlToQuery(query).sql.includes("acked_at =")) {
          injected = true;
          setImmediate(release.resolve);
          return Promise.reject(failure);
        }
        return target.execute(query);
      };
    },
  });
  await assert.rejects(drainWebhooks(db, w.config, { fetch, deadline: Date.now() + 15_000, reserveRequestWindow: true }), failure);
  assert.equal(requests, PER_SUBSCRIPTION_CONCURRENCY);
  const rows = await w.rows();
  assert.equal(rows.filter(row => row.delivered && row.attempts === 1).length, requests - 1);
  assert.equal(rows.filter(row => row.due_now && !row.attempts).length, 1);
  assert.equal(rows.filter(row => row.lease_held).length, 1, "do not release the lease for the uncertain send");
});

test("a two-claim budget leaves its last claim available to the same subscription", async (t) => {
  const count = PER_SUBSCRIPTION_CONCURRENCY + 1;
  const w = await world("drain_two", "http://127.0.0.1:12345/hook", count);
  t.after(() => w.drop());

  const result = await drainWebhooks(w.db, w.config, {
    fetch: async () => new Response(null, { status: 204 }),
    limit: PER_SUBSCRIPTION_CONCURRENCY,
    maxBatches: 2,
  });
  assert.equal(result.claimed, count);
  assert.equal(result.delivered, count);
});

test("a periodic fan-out failure waits for both overlapping claims before rejecting", async (t) => {
  const w = await world("drain_scan_failure", "http://127.0.0.1:12345/hook", 3);
  t.after(() => w.drop());
  const prior = Promise.withResolvers<void>();
  const unblock = setTimeout(prior.resolve, 4_000);
  t.after(() => clearTimeout(unblock));
  let requests = 0;
  let priorFinished = false;
  const fetch: typeof globalThis.fetch = async () => {
    if (++requests === 2) {
      await prior.promise;
      priorFinished = true;
    }
    return new Response(null, { status: 204 });
  };
  const dialect = new PgDialect();
  const failure = new Error("periodic fan-out failed");
  const db = new Proxy(w.db, {
    get(target, prop, receiver) {
      if (prop !== "execute") return Reflect.get(target, prop, receiver);
      return (query: SQL) => {
        if (requests === 3 && dialect.sqlToQuery(query).sql.includes("insert into base.cm__webhook_deliveries")) {
          setImmediate(prior.resolve);
          return Promise.reject(failure);
        }
        return target.execute(query);
      };
    },
  });
  const drain = drainWebhooks(db, w.config, { fetch, limit: 2, deadline: Date.now() + 5_000 });
  await assert.rejects(drain, failure);
  assert.ok(priorFinished);
  assert.equal((await w.rows()).filter(row => row.delivered && row.attempts === 1).length, 3);
});

test("periodic fan-out queues recent arrivals and the final scan catches older events", async (t) => {
  const gate = Promise.withResolvers<void>();
  const r = await receiver(async () => { await gate.promise; return 200; });
  t.after(r.close);
  const w = await world("drain_periodic", r.url, BATCH);
  t.after(() => w.drop());
  const now = new Date(Date.now() + 120_000);
  const drain = drainWebhooks(w.db, w.config, { now, deadline: Date.now() + 20_000 });
  const until = performance.now() + 3_000;
  while (!r.state.requests && performance.now() < until) await sleep(10);
  await w.db.insert(outbox).values([
    { orgId: w.orgId, id: randomUUIDv7(), topic: TOPIC, payload: { id: BATCH + 1 }, createdAt: now },
    { orgId: w.orgId, id: randomUUIDv7(), topic: TOPIC, payload: { id: BATCH + 2 } },
  ]);
  while ((await w.rows()).length === BATCH && performance.now() < until) await sleep(20);
  const visible = (await w.rows()).length;
  gate.resolve();
  const result = await drain;
  assert.equal(visible, BATCH + 1);
  assert.equal(result.delivered, BATCH + 2);
  assert.equal(result.fannedOut, BATCH + 2);
});

test("a claim one millisecond short of the request timeout plus clock skew returns the original due time untried", async (t) => {
  const w = await world("drain_expiry", "http://127.0.0.1:12345/hook", PER_SUBSCRIPTION_CONCURRENCY + 1);
  t.after(() => w.drop());
  await fanOut(w.db, new Date(), w.orgId);
  const due = new Date(Date.now() - 30_000);
  await w.pool.query("update base.cm__webhook_deliveries set next_attempt_at = $1 where org_id = $2", [due, w.orgId]);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const gate = Promise.withResolvers<void>();
  let requests = 0;
  const fetch: typeof globalThis.fetch = async () => {
    if (++requests === PER_SUBSCRIPTION_CONCURRENCY) {
      t.mock.timers.tick(45_001);
      gate.resolve();
    }
    await gate.promise;
    return new Response(null, { status: 204 });
  };
  const result = await drainWebhooks(w.db, w.config, { fetch, maxBatches: 1, deadline: Date.now() + 120_000 });
  assert.equal(requests, PER_SUBSCRIPTION_CONCURRENCY);
  assert.equal(result.delivered, requests);
  const untried = await w.pool.query("select next_attempt_at from base.cm__webhook_deliveries where org_id = $1 and attempts = 0", [w.orgId]);
  assert.deepEqual(untried.rows, [{ next_attempt_at: due }]);
});

test("a large fan-out shares the first claim and the drain stays within its global limit", async (t) => {
  const url = "http://127.0.0.1:12345/";
  const w = await world("drain_width", url + "0", 1);
  t.after(() => w.drop());
  for (const i of [1, 2, 3]) {
    await withTx(w.db, (tx) => createSubscription(tx, w.orgId, w.config,
      subscriptionInput({ topic: TOPIC, webhookSubscription: { callbackUrl: url + i } }, w.config), true));
  }
  await w.db.insert(outbox).values(Array.from({ length: BATCH }, (_, i) => ({
    orgId: w.orgId, id: randomUUIDv7(), topic: TOPIC, payload: { id: i + 2 },
  })));
  const destinations = new Set<string>();
  const gate = Promise.withResolvers<void>();
  let active = 0;
  let peak = 0;
  const fetch: typeof globalThis.fetch = async (input) => {
    destinations.add(String(input));
    peak = Math.max(peak, ++active);
    await gate.promise;
    active--;
    return new Response(null, { status: 204 });
  };
  const drain = drainWebhooks(w.db, w.config, { fetch, maxBatches: 1 });
  const until = performance.now() + 3_000;
  while (active < DELIVERY_CONCURRENCY && performance.now() < until) await sleep(10);
  gate.resolve();
  assert.equal((await drain).delivered, BATCH);
  assert.equal(destinations.size, 4);
  assert.equal(peak, 50);
});
