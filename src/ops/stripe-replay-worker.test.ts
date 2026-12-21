import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { chargeObject, fakeDeps, FakeStripe, seedShop, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { sealSecret } from "../shop/secrets.ts";
import { providerEvents, shopSecrets } from "../db/schema.ts";
import { cronRoutes } from "./cron.ts";
import { closeServing } from "./workers.ts";
import { shopCronDeadline } from "./shop-schedule.ts";

const path = "/internal/cron/replay-stripe-events";
const headers = { authorization: "Bearer test-secret" };
const empty = { processed: 0, duplicate: 0, failed: 0, skipped: 0, deadLettered: 0 };

test("Stripe cron authenticates, honors the deadline and excludes overlapping drains under RLS", { timeout: 15000 }, async t => {
  const { admin, app } = await restrictedTestDatabase(t, "replay_worker");
  const { orgId } = await seedShop(admin.db);
  const other = await seedShop(admin.db);
  const stripe = new FakeStripe();
  const deps = fakeDeps(stripe, { paymentsShop: orgId });
  const cron = cronRoutes(app.db, deps, "test-secret");
  assert.equal((await cronRoutes(app.db, deps, "").request(path, { headers })).status, 503);
  assert.equal((await cron.request(path)).status, 401);
  const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_missing", orgId, amountRefunded: 100 }));
  for (const id of [orgId, other.orgId]) await admin.db.insert(providerEvents).values({
    orgId: id, provider: "stripe", eventId: event.id, type: event.type, payload: event,
  });
  assert.deepEqual(await (await cron.request(path, { headers }, { [shopCronDeadline]: Date.now() - 1 })).json(), empty);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  stripe.listRefunds = async function* () {
    calls++;
    entered.resolve();
    await release.promise;
  };
  const run = async () => {
    const response = await cron.request(path, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const gate = await admin.pool.connect();
  try {
    await gate.query("begin");
    await gate.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", ["archway:stripe-replay-worker:" + orgId]);
    assert.deepEqual(await run(), { ...empty, busy: true });
    assert.equal(calls, 0);
  } finally {
    await gate.query("rollback");
    gate.release();
  }
  t.mock.timers.enable({ apis: ["setInterval"] });
  const first = run();
  try {
    await Promise.race([entered.promise, first.then(() => assert.fail("expected Stripe read"))]);
    const lease = async () => (await admin.pool.query("select attempted_at::text as token from base.cm__shop_cron_schedule where job = 'stripe-replay-lease'")).rows[0]?.token;
    const token = await lease();
    assert.ok(token);
    t.mock.timers.tick(30_000);
    assert.deepEqual(await run(), { ...empty, busy: true });
    assert.notEqual(await lease(), token);
  } finally { release.resolve(); }
  assert.deepEqual(await first, { ...empty, failed: 1 });
  assert.equal(calls, 1);
  assert.deepEqual(await run(), { ...empty, skipped: 1 });
  const rows = await admin.db.select().from(providerEvents);
  assert.equal(rows.find(r => r.orgId === other.orgId)?.lastError, null);
});

test("the standalone replay interval skips overlapping ticks, drains on stop and respects zero", async t => {
  const { startStripeReplayWorker } = await import("./stripe-replay-worker.ts");
  t.mock.timers.enable({ apis: ["setInterval"] });
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  const tick = async () => { calls++; await gate.promise; };
  const disabled = startStripeReplayWorker(tick, { ARCHWAY_STRIPE_REPLAY_INTERVAL_MS: "0" });
  const worker = startStripeReplayWorker(tick, {});
  t.mock.timers.tick(14999);
  await Promise.resolve();
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(calls, 1);
  t.mock.timers.tick(30000);
  let drained = false;
  const done = worker.stop().then(() => { drained = true; });
  await Promise.resolve();
  assert.equal(drained, false);
  gate.resolve();
  await done;
  t.mock.timers.tick(30000);
  await disabled.stop();
  assert.equal(calls, 1);
});

test("standalone shutdown releases the replay lease and leaves the next event queued while HTTP drains", { timeout: 15000 }, async t => {
  const { drainStripeEvents, startStripeReplayWorker } = await import("./stripe-replay-worker.ts");
  const store = await testDatabase("replay_stop");
  t.after(store.drop);
  const { orgId } = await seedShop(store.db);
  const stripe = new FakeStripe();
  const deps = fakeDeps(stripe, { paymentsShop: orgId });
  for (const paymentIntent of ["pi_first", "pi_second"]) {
    const payload = stripeEvent("charge.refunded", chargeObject({ paymentIntent, orgId, amountRefunded: 100 }));
    await store.db.insert(providerEvents).values({ orgId, provider: "stripe", eventId: payload.id, type: payload.type, payload });
  }
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  stripe.listRefunds = async function* () {
    calls++;
    entered.resolve();
    await release.promise;
  };
  const leases = async () => (await store.pool.query("select 1 from base.cm__shop_cron_schedule where job = 'stripe-replay-lease'")).rowCount;
  t.mock.timers.enable({ apis: ["setInterval"] });
  const finished = Promise.withResolvers<void>();
  const worker = startStripeReplayWorker(async signal => {
    await drainStripeEvents(store.db, deps, orgId, undefined, undefined, signal);
    finished.resolve();
  }, {});
  const request = Promise.withResolvers<ServerResponse>();
  const server = createServer((_, response) => request.resolve(response));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const response = fetch(`http://127.0.0.1:${address.port}/`, { headers: { connection: "close" } });
  const pending = await request.promise;
  t.mock.timers.tick(15_000);
  await entered.promise;
  let drained = false;
  try {
    assert.equal(await leases(), 1);
    const stopped = closeServing({
      server,
      beginStop: worker.beginStop,
      drain: async () => { await worker.stop(); drained = true; },
    }, 5000);
    release.resolve();
    await finished.promise;
    assert.equal(calls, 1);
    assert.equal(await leases(), 0);
    assert.equal(drained, false);
    pending.end("ok");
    assert.equal(await (await response).text(), "ok");
    assert.equal(await stopped, true);
    assert.equal(drained, true);
  } finally {
    if (!pending.writableEnded) pending.end();
    server.close();
    release.resolve();
    await worker.stop();
  }
});

test("node src/server.ts drains a configured shop without a cron secret and shuts down cleanly", { timeout: 30000 }, async t => {
  const store = await testDatabase("replay_standalone");
  t.after(store.drop);
  const { orgId } = await seedShop(store.db);
  const keyring = randomBytes(32).toString("base64");
  const previous = process.env.ARCHWAY_SECRETS_KEY;
  try {
    process.env.ARCHWAY_SECRETS_KEY = keyring;
    const { name, keyId, ciphertext } = sealSecret(orgId, "stripe.secretKey", "sk_test_offline", "fixture");
    await store.db.insert(shopSecrets).values({ orgId, name, keyId, ciphertext });
  } finally {
    if (previous === undefined) delete process.env.ARCHWAY_SECRETS_KEY;
    else process.env.ARCHWAY_SECRETS_KEY = previous;
  }
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    // This empty charge has no payment to look up, so replay needs no provider HTTP.
    const payload = stripeEvent("charge.succeeded", {});
    await store.db.insert(providerEvents).values({ orgId, provider: "stripe", eventId: payload.id, type: payload.type, payload });
    const child = spawn(process.execPath, ["src/server.ts"], {
      env: { PATH: process.env.PATH, DATABASE_URL: store.url, PORT: "0", ARCHWAY_SECRETS_KEY: keyring, ARCHWAY_STRIPE_REPLAY_INTERVAL_MS: "50" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const exited = once(child, "exit");
    let errors = "";
    child.stderr.on("data", chunk => { errors += chunk; });
    try {
      const deadline = Date.now() + 10000;
      while (child.exitCode === null && Date.now() < deadline) {
        const rows = await store.db.select().from(providerEvents);
        if (rows.every(row => row.processedAt)) break;
        await delay(50);
      }
      assert.ok((await store.db.select().from(providerEvents)).every(row => row.processedAt), errors);
      child.kill(signal);
      assert.deepEqual(await exited, [0, null], errors);
    } finally {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
      await exited;
    }
  }
});
