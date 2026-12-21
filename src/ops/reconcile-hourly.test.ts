import assert from "node:assert/strict";
import { randomBytes, randomUUIDv7 } from "node:crypto";
import { EventEmitter } from "node:events";
import https from "node:https";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { eq } from "drizzle-orm";
import { FakeStripe, fakeDeps, seedShop, testDatabase } from "../checkout/test-support.ts";
import { orders, reconcileFindings, reconcileRuns, shops, shopSecrets, shopSettingsRows } from "../db/schema.ts";
import { runReconcile } from "../reconcile/run.ts";
import { createShopApp } from "../server.ts";
import { sealSecret } from "../shop/secrets.ts";
import { setLogSink } from "./log.ts";

const path = "/internal/cron/reconcile-stripe";
const hour = 3_600_000;
const sessionsPath = "/v1/checkout/sessions";

async function fixture(t: TestContext) {
  const database = await testDatabase("cronshops");
  t.after(() => database.drop());
  const restoreLog = setLogSink(() => {});
  t.after(restoreLog);
  const previous = process.env.ARCHWAY_SECRETS_KEY;
  process.env.ARCHWAY_SECRETS_KEY = randomBytes(32).toString("base64");
  t.after(() => {
    if (previous === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = previous;
  });
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-09T06:17:00Z") });

  const { db } = database;
  const cronSecret = randomBytes(24).toString("hex");
  const createApp = () => createShopApp(db, { env: { CRON_SECRET: cronSecret, ARCHWAY_ENV: "test" } });
  const app = await createApp();
  const cron = (target = app) => target.request(path, { headers: { authorization: "Bearer " + cronSecret } });
  const accounts = new Map<string, string>();
  const calls: { account: string; path: string }[] = [];
  const listen = (reply: (account: string, path: string) => { body: unknown; status?: number }) => {
    t.mock.method(https, "request", (options: https.RequestOptions) => {
      assert.equal(options.host, "api.stripe.com");
      assert.equal(options.method, "GET");
      const authorization = new Headers(options.headers as Record<string, string>).get("authorization");
      const account = accounts.get(authorization ?? "");
      assert.ok(account, "Stripe read must use a configured test key");
      const endpoint = new URL(options.path!, "https://api.stripe.com").pathname;
      calls.push({ account, path: endpoint });
      const { body, status = 200 } = reply(account, endpoint);
      const response = Object.assign(Readable.from([JSON.stringify(body)]), { statusCode: status, headers: {}, complete: true });
      const request = new EventEmitter();
      return Object.assign(request, {
        setTimeout() {},
        write() {},
        end() { request.emit("response", response); },
      });
    });
  };
  const connect = async (orgId: string, label: string) => {
    const name = "stripe.secretKey";
    const secretKey = "sk_test_" + randomBytes(16).toString("hex");
    const { keyId, ciphertext } = sealSecret(orgId, name, secretKey, "reconcile-cron-test");
    await db.insert(shopSecrets).values({ orgId, name, keyId, ciphertext });
    accounts.set("Bearer " + secretKey, label);
  };
  const shop = async (label: string, index: number, options: { connected?: boolean; disabled?: boolean } = {}) => {
    const orgId = `00000000-0000-4000-8000-00000000000${index}`;
    await seedShop(db, { orgId });
    const host = `${label}.shop.test`;
    await db.insert(shopSettingsRows).values({ orgId, settings: { "urls.publicUrl": `https://${host}` } });
    if (options.connected !== false) await connect(orgId, label);
    if (options.disabled) await db.update(shops).set({ disabledAt: new Date() }).where(eq(shops.orgId, orgId));
    return { orgId, host };
  };
  return { db, pool: database.pool, app, createApp, cron, calls, listen, shop };
}

const list = (data: unknown[] = []) => ({ body: { object: "list", data, has_more: false } });
const session = (shop: { orgId: string; host: string }, id: string) => ({
  id, object: "checkout.session", status: "complete", payment_status: "paid", amount_total: 1400, currency: "cad",
  created: Math.floor(Date.now() / 1000) - 60,
  metadata: { org_id: shop.orgId, archway_env: "test", archway_host: shop.host },
});

const emptyResult = { shops: 0, skipped: 0, differences: 0, failed: 0, unfinished: 0, noStripe: 0 };
type Counts = typeof emptyResult;
type BaseShopResult = { result?: Counts };

// The base nests multi-shop responses. Compare their counts before and after the scheduler change.
function countsOf(body: Counts | { shops: BaseShopResult[] }): Counts {
  if (!Array.isArray(body.shops)) return body as Counts;
  const counts = { ...emptyResult };
  for (const shop of body.shops) {
    if (!shop.result) {
      counts.failed++;
      continue;
    }
    for (const key of Object.keys(counts) as (keyof Counts)[]) counts[key] += shop.result[key];
  }
  return counts;
}

test("production cron shares the deadline in least-recently-checked order and uses each shop's Stripe key", async (t) => {
  const { db, app, cron, calls, listen, shop } = await fixture(t);
  const a = await shop("a", 1);
  const b = await shop("b", 2);
  const c = await shop("c", 3);
  await shop("disabled", 0, { disabled: true });
  const rows = [a, b, c].map(({ orgId }, i) => ({
    orgId, id: randomUUIDv7(), legacyId: 1n, number: 1, currency: "CAD", subtotalMinor: 1500n, totalMinor: 1500n,
    stripeAmountTotalMinor: 1500n, capturedMinor: 1500n, financialStatus: "paid" as const,
    stripeCheckoutSessionId: `cs_order_${i}`, placedAt: new Date(Date.now() - hour),
  }));
  await db.insert(orders).values(rows);
  const ordersBefore = await db.select().from(orders).orderBy(orders.orgId);
  await db.insert(reconcileRuns).values([a, b, c].map(({ orgId }, i) => {
    const at = new Date(Date.now() - [22, 24, 23][i] * hour);
    return { orgId, id: randomUUIDv7(), ranAt: at, sinceAt: at, untilAt: at, finishedAt: at, status: "complete" as const,
      environment: "test", sessions: 0, charges: 0, orders: 0, differenceCount: 0 };
  }));
  const sessionB = session(b, rows[1].stripeCheckoutSessionId);
  const sessionC = session(c, rows[2].stripeCheckoutSessionId);
  listen((account, endpoint) => {
    if (endpoint === sessionsPath) {
      t.mock.timers.tick(account === "b" ? 49_000 : 2_000);
      return list(account === "a" ? [] : [sessionB, sessionC]);
    }
    if (endpoint === sessionsPath + "/" + sessionB.id && account === "b") return { body: sessionB };
    if (endpoint === sessionsPath + "/" + sessionC.id && account === "c") return { body: sessionC };
    assert.ok(["/v1/charges", "/v1/refunds", "/v1/disputes"].includes(endpoint), "unexpected Stripe read");
    return list();
  });

  assert.equal((await app.request(path)).status, 401);
  assert.equal(calls.length, 0);
  const response = await cron();
  assert.equal(response.status, 200);
  assert.deepEqual(calls.filter(call => call.path === sessionsPath).map(call => call.account), ["b", "c"]);
  assert.deepEqual(calls.filter(call => call.path.startsWith(sessionsPath + "/")), [{ account: "b", path: sessionsPath + "/" + sessionB.id }]);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { differences, ...counts } = await response.json() as Record<string, number>;
  assert.deepEqual(counts, { shops: 2, skipped: 0, failed: 0, unfinished: 2, noStripe: 0 });
  const findings = await db.select({ orgId: reconcileFindings.orgId, orderId: reconcileFindings.orderId }).from(reconcileFindings);
  assert.equal(differences, findings.length);
  assert.ok(findings.length > 0);
  for (const finding of findings) assert.deepEqual(finding, { orgId: b.orgId, orderId: rows[1].id });
  const ordersAfter = await db.select().from(orders).orderBy(orders.orgId);
  assert.deepEqual(ordersAfter[0], ordersBefore[0]);
  assert.match(ordersAfter[1].attentionReason ?? "", /Payments check/);
  assert.deepEqual(ordersAfter[2], ordersBefore[2]);
});

test("production cron gives the next hourly budget to a due shop after a slow shop resumes", async (t) => {
  const { db, createApp, cron, calls, listen, shop } = await fixture(t);
  const a = await shop("a", 1);
  const b = await shop("b", 2);
  const started = new Date(Date.now() - 30 * hour);
  const since = new Date(started.getTime() - 48 * hour);
  const completed = new Date(Date.now() - 21 * hour);
  const counts = { sessions: 0, charges: 0, orders: 0 };
  await db.insert(reconcileRuns).values([
    { orgId: a.orgId, id: randomUUIDv7(), ranAt: started, sinceAt: since, untilAt: started, status: "running",
      environment: "test", ...counts, differenceCount: 0, cursor: { phase: "charges", after: null, fails: 0, counted: counts } },
    { orgId: b.orgId, id: randomUUIDv7(), ranAt: completed, sinceAt: completed, untilAt: completed, finishedAt: completed,
      status: "complete", environment: "test", ...counts, differenceCount: 0 },
  ]);
  listen((account) => {
    if (account === "a") t.mock.timers.tick(51_000);
    return list();
  });

  assert.equal((await cron()).status, 200);
  assert.deepEqual(calls, [{ account: "a", path: "/v1/charges" }]);
  calls.length = 0;
  t.mock.timers.tick(hour - 51_000);
  assert.equal((await cron(await createApp())).status, 200);
  assert.deepEqual(calls[0], { account: "b", path: sessionsPath });
  const windows = await db.select({ ranAt: reconcileRuns.ranAt, sinceAt: reconcileRuns.sinceAt, untilAt: reconcileRuns.untilAt })
    .from(reconcileRuns).where(eq(reconcileRuns.orgId, a.orgId));
  assert.deepEqual(windows, [{ ranAt: started, sinceAt: since, untilAt: started }]);
});

for (const hoursSinceRun of [null, 21, 1]) {
  const history = hoursSinceRun === null ? "no prior run" : `a ${hoursSinceRun}-hour-old completed run`;
  test(`production cron reports unreadable settings with ${history}`, async (t) => {
    const { db, cron, calls, listen, shop } = await fixture(t);
    const a = await shop("a", 1);
    await shop("b", 2, { connected: false });
    if (hoursSinceRun !== null) {
      const at = new Date(Date.now() - hoursSinceRun * hour);
      await db.insert(reconcileRuns).values({
        orgId: a.orgId, id: randomUUIDv7(), ranAt: at, sinceAt: at, untilAt: at, finishedAt: at,
        status: "complete", environment: "test", sessions: 0, charges: 0, orders: 0, differenceCount: 0,
      });
    }
    delete process.env.ARCHWAY_SECRETS_KEY;
    listen(() => list());
    const response = await cron();
    const counts = countsOf(await response.json());
    assert.deepEqual({ status: response.status, counts, reads: calls.length }, {
      status: 503, counts: { shops: 0, skipped: 0, differences: 0, failed: 1, unfinished: 0, noStripe: 1 }, reads: 0,
    });
  });
}

test("production cron skips the shop when its owner finishes during the settings read", async (t) => {
  const { db, pool, calls, cron, shop, listen } = await fixture(t);
  const { orgId } = await shop("a", 1);
  listen(() => list());
  const query = pool.query.bind(pool);
  let ownerRan = false;
  t.mock.method(pool, "query", async (config: string | { text: string }, values: unknown[]) => {
    const sql = typeof config === "string" ? config : config.text;
    if (!ownerRan && sql.includes("cm__shop_settings") && sql.includes("left join")) {
      ownerRan = true;
      const stripe = new FakeStripe();
      const owner = await runReconcile(db, { orgId, stripe, tag: fakeDeps(stripe).tag, startedBy: "owner" });
      assert.equal(owner.status, "complete");
    }
    return query(config, values);
  });
  const response = await cron();
  assert.equal(ownerRan, true);
  assert.equal(response.status, 200);
  const counts = await response.json();
  const runs = await db.select({ startedBy: reconcileRuns.startedBy }).from(reconcileRuns).where(eq(reconcileRuns.orgId, orgId));
  assert.deepEqual({ runs, counts, reads: calls.length }, {
    runs: [{ startedBy: "owner" }], counts: { shops: 0, skipped: 1, differences: 0, failed: 0, unfinished: 0, noStripe: 0 }, reads: 0,
  });
});

test("a sole shop reports its removed Stripe key during a failed run", async (t) => {
  const { db, cron, calls, listen, shop } = await fixture(t);
  const { orgId } = await shop("only", 1);
  listen(() => ({ status: 400, body: { error: { type: "invalid_request_error", message: "Unusable account" } } }));

  const first = await cron();
  assert.equal(first.status, 200);
  assert.equal((await first.json()).failed, 1);
  const firstRows = await db.select().from(reconcileRuns);
  assert.equal(firstRows.length, 1);
  assert.equal(firstRows[0].status, "failed");
  assert.equal(calls.length, 1);

  await db.delete(shopSecrets).where(eq(shopSecrets.orgId, orgId));
  calls.length = 0;
  t.mock.timers.tick(hour);
  const response = await cron();
  const rows = await db.select().from(reconcileRuns).orderBy(reconcileRuns.ranAt);
  assert.deepEqual({
    status: response.status,
    counts: await response.json(),
    stripeReads: calls.length,
    rows: rows.map(({ status, differences }) => ({ status, kind: differences[0]?.kind ?? null })),
  }, {
    status: 200,
    counts: { shops: 0, skipped: 0, differences: 0, failed: 0, unfinished: 0, noStripe: 1 },
    stripeReads: 0,
    rows: [{ status: "failed", kind: null }, { status: "failed", kind: "skipped" }],
  });
});

test("a due cron check can record a finding opened during the settings read", async (t) => {
  const { db, pool, calls, cron, shop, listen } = await fixture(t);
  const only = await shop("only", 1);
  const { orgId } = only;
  const orphan = { ...session(only, "cs_overlap_orphan"), created: Math.floor((Date.now() - 31 * hour) / 1000) };
  const started = new Date(Date.now() - 30 * hour);
  const sinceAt = new Date(started.getTime() - 48 * hour);
  const counts = { sessions: 0, charges: 0, orders: 0 };
  await db.insert(reconcileRuns).values({
    orgId, id: randomUUIDv7(), ranAt: started, sinceAt, untilAt: started, status: "running",
    environment: "test", ...counts, differenceCount: 0, cursor: { phase: "sessions", after: null, fails: 0, counted: counts },
  });
  listen((_account, endpoint) => list(endpoint === sessionsPath ? [orphan] : []));
  const query = pool.query.bind(pool);
  let ownerRan = false;
  t.mock.method(pool, "query", async (config: string | { text: string }, values: unknown[]) => {
    const sql = typeof config === "string" ? config : config.text;
    if (!ownerRan && sql.includes("cm__shop_settings") && sql.includes("left join")) {
      ownerRan = true;
      t.mock.timers.tick(1_000);
      const stripe = new FakeStripe();
      stripe.listedSessions = [orphan];
      const tag = { ...fakeDeps(stripe).tag, host: only.host };
      const owner = await runReconcile(db, { orgId, stripe, tag, startedBy: "owner" });
      assert.equal(owner.status, "complete");
      assert.equal(owner.open, 1);
    }
    return query(config, values);
  });
  const response = await cron();
  assert.equal(ownerRan, true);
  const rows = await db.select().from(reconcileRuns).orderBy(reconcileRuns.ranAt);
  const [finding] = await db.select().from(reconcileFindings);
  assert.deepEqual({
    status: response.status, counts: await response.json(), stripeReads: calls.length,
    runStates: rows.map(({ status }) => status),
    seenByCron: finding?.lastRunId === rows[1]?.id,
  }, {
    status: 200,
    counts: { shops: 1, skipped: 0, differences: 1, failed: 0, unfinished: 0, noStripe: 0 },
    stripeReads: 4,
    runStates: ["complete", "complete"], seenByCron: true,
  });
});

test("a held lease reports unfinished and an expired lease resumes the same legacy cursor", async (t) => {
  const { db, calls, cron, shop, listen } = await fixture(t);
  const { orgId } = await shop("only", 1);
  const id = randomUUIDv7();
  const now = Date.now();
  const ranAt = new Date(now - 30 * hour);
  const sinceAt = new Date(ranAt.getTime() - 48 * hour);
  const counted = { sessions: 0, charges: 0, orders: 0 };
  const cursor = { phase: "charges", after: "ch_saved", fails: 0, counted } as const;
  await db.insert(reconcileRuns).values({
    orgId, id, ranAt, sinceAt, untilAt: ranAt, status: "running", leasedUntil: new Date(now + 1_000),
    environment: "test", ...counted, differenceCount: 0, cursor,
  });
  const [held] = await db.select().from(reconcileRuns);
  listen(() => list());

  const busy = await cron();
  assert.equal(busy.status, 200);
  assert.deepEqual(await busy.json(), { ...emptyResult, unfinished: 1 });
  assert.deepEqual(await db.select().from(reconcileRuns), [held]);
  assert.deepEqual(calls, []);

  t.mock.timers.tick(1_001);
  const resumed = await cron();
  assert.equal(resumed.status, 200);
  assert.deepEqual(await resumed.json(), { ...emptyResult, shops: 1 });
  assert.deepEqual(calls.map(({ path }) => path), ["/v1/charges", "/v1/refunds", "/v1/disputes"]);
  const [completed] = await db.select().from(reconcileRuns);
  assert.deepEqual(
    [completed.id, completed.ranAt, completed.sinceAt, completed.untilAt, completed.status, completed.leasedUntil],
    [id, ranAt, sinceAt, ranAt, "complete", null],
  );
});

test("a stale run is abandoned and restarted in the same call", async (t) => {
  const { db, calls, cron, shop, listen } = await fixture(t);
  const { orgId } = await shop("only", 1);
  const id = randomUUIDv7();
  const ranAt = new Date(Date.now() - 73 * hour);
  const counted = { sessions: 0, charges: 0, orders: 0 };
  await db.insert(reconcileRuns).values({
    orgId, id, ranAt, sinceAt: new Date(ranAt.getTime() - 48 * hour), untilAt: ranAt, status: "running",
    environment: "test", ...counted, differenceCount: 0, cursor: { phase: "charges", after: null, fails: 0, counted },
  });
  listen(() => list());

  const response = await cron();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ...emptyResult, shops: 1 });
  assert.equal(calls[0]?.path, sessionsPath);
  const rows = await db.select().from(reconcileRuns).orderBy(reconcileRuns.ranAt);
  assert.deepEqual(rows.map((run) => run.status), ["failed", "complete"]);
  assert.equal(rows[0].id, id);
});

test("a failed shop stays eligible on the next hourly call", async (t) => {
  const { db, calls, cron, shop, listen } = await fixture(t);
  await shop("only", 1);
  listen(() => ({ status: 400, body: { error: { type: "invalid_request_error", message: "Unusable account" } } }));
  for (let tick = 0; tick < 2; tick++) {
    const response = await cron();
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ...emptyResult, failed: 1 });
    t.mock.timers.tick(hour);
  }
  assert.deepEqual(calls.map(({ path }) => path), [sessionsPath, sessionsPath]);
  assert.deepEqual(await db.select({ status: reconcileRuns.status }).from(reconcileRuns), [{ status: "failed" }, { status: "failed" }]);
});

test("settings that spend the budget yield to the next shop on the next hourly call", async (t) => {
  const { db, pool, createApp, calls, cron, shop, listen } = await fixture(t);
  await shop("slow", 1);
  await shop("next", 2);
  listen(() => list());
  const query = pool.query.bind(pool);
  let delaySettings = true;
  t.mock.method(pool, "query", async (config: string | { text: string }, values: unknown[]) => {
    const sql = typeof config === "string" ? config : config.text;
    if (delaySettings && sql.includes("cm__shop_settings") && sql.includes("left join")) {
      delaySettings = false;
      t.mock.timers.tick(50_000);
    }
    return query(config, values);
  });

  const first = await cron();
  assert.equal(first.status, 200);
  assert.deepEqual(await first.json(), { ...emptyResult, unfinished: 2 });
  assert.deepEqual(calls, []);
  assert.deepEqual(await db.select().from(reconcileRuns), []);

  t.mock.timers.tick(hour - 50_000);
  const second = await cron(await createApp());
  assert.equal(second.status, 200);
  assert.deepEqual(await second.json(), { ...emptyResult, shops: 2 });
  assert.deepEqual(calls[0], { account: "next", path: sessionsPath });
});

test("a run inserted at the deadline releases its lease without starting a Stripe page", async (t) => {
  const { db, pool, calls, cron, shop, listen } = await fixture(t);
  await shop("only", 1);
  listen(() => list());
  const query = pool.query.bind(pool);
  t.mock.method(pool, "query", async (config: string | { text: string }, values: unknown[]) => {
    const result = await query(config, values);
    const sql = typeof config === "string" ? config : config.text;
    if (sql.startsWith('insert into "base"."cm__reconcile_runs"')) t.mock.timers.tick(50_000);
    return result;
  });

  const response = await cron();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ...emptyResult, shops: 1, unfinished: 1 });
  assert.deepEqual(calls, []);
  const [run] = await db.select().from(reconcileRuns);
  assert.equal(run.status, "running");
  assert.equal(run.leasedUntil, null);
});

test("a sole shop keeps the 503 response when its settings are unreadable", async (t) => {
  const { calls, cron, shop, listen } = await fixture(t);
  const { orgId } = await shop("only", 1);
  delete process.env.ARCHWAY_SECRETS_KEY;
  listen(() => list());

  const response = await cron();
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { shops: [{ orgId, status: 503, error: "Shop configuration unavailable" }] });
  assert.deepEqual(calls, []);
});

test("a sole shop keeps the 500 response from its cron route", async (t) => {
  const { pool, calls, cron, shop, listen } = await fixture(t);
  await shop("only", 1);
  listen(() => list());
  const query = pool.query.bind(pool);
  t.mock.method(pool, "query", async (config: string | { text: string }, values: unknown[]) => {
    const sql = typeof config === "string" ? config : config.text;
    if (sql.startsWith('select "org_id" from "base"."cm__shops" where')) throw new Error("Cannot select shop for reconciliation");
    return query(config, values);
  });

  const response = await cron();
  assert.equal(response.status, 500);
  const { error, requestId } = await response.json();
  assert.equal(error, "Internal error");
  assert.equal(typeof requestId, "string");
  assert.deepEqual(calls, []);
});
