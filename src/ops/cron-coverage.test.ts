// Every queue that has to be drained on a schedule is called by the production scheduler (vercel.json) and by the preview one
// (.github/scripts/preview-cron.sh), and each route they call exists and refuses a call without the cron secret. A new /internal route
// that is in neither list fails here, so a queue cannot be added without a schedule.
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { FakeStripe, fakeDeps, testDatabase } from "../checkout/test-support.ts";
import { createApp, opsDepsFromEnv } from "../server.ts";

/** What each scheduled route drains. */
const QUEUES = {
  "/internal/outbox/deliver": "outbox delivery (the storefront's revalidation webhooks)",
  "/internal/webhooks/deliver": "webhook delivery to apps (subscriptions, retries and removal)",
  "/internal/serverevents/dispatch": "the server events dispatcher (paid, refund and fulfilment reports to ad platforms)",
  "/internal/abandoned/queue": "abandoned-checkout reminders",
  "/internal/cron/sync-tracking": "poll active shipments with each shop’s carrier account",
  "/internal/cron/replay-stripe-events": "failed Stripe webhook receipts",
  "/internal/cron/sweep-checkouts": "the hold sweeper (checkout stock holds and Stripe sessions)",
  "/internal/cron/sweep-tax": "Stripe Tax catch-up (gift card sales to record and refunds to reverse)",
  "/internal/cron/publish-scheduled": "scheduled publishing (storefront cache revalidation when an item goes live)",
  "/internal/cron/deliver-modules": "module outbox delivery",
  "/internal/cron/bulk-operations": "Admin GraphQL bulk queries and mutations (one claimed operation at a time, under a lease)",
  "/internal/cron/reconcile-stripe": "the daily Stripe reconcile (sessions, charges and refunds against the order tables)",
  "/internal/cron/store-backups": "scheduled store backups (one snapshot per shop whose daily or weekly schedule is due; expired snapshots pruned)",
  "/internal/email/deliver": "email delivery and its retries",
  "/internal/markets/refresh-rates": "exchange rates of the shops' markets (stored only when the newest rate is over six hours old)",
  "/internal/governance/deliver-outcomes": "the outcomes of governed actions that Base has not been told yet (base mode; retried with backoff)",
} as const;
/**
 * Routes that run once an hour, not every few minutes: each one skips a shop it compared in the last 20 hours, so a scheduler that calls it more often does no harm,
 * and a check too large for one call is carried on by the next hour's call (a daily call never finished a mid-size shop: RECON2).
 */
// The store backups route is hourly too: each shop's schedule row is its claim (one snapshot per daily or weekly window), and a shop the call ran out of time for is the next call's.
const HOURLY = new Set(["/internal/cron/reconcile-stripe", "/internal/cron/store-backups"]);
/** Routes under /internal that are read by an alert, not run on a schedule. */
const MONITORS = ["/internal/ops/health"];
/** Routes under /internal that the deployment's TLS proxy calls on demand, never a scheduler: the on-demand certificate ask (docs/custom-domains.md). */
const ON_DEMAND = ["/internal/tls/ask"];

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const expected = Object.keys(QUEUES).sort();

/** The /internal paths a shell script calls, comments left out. */
const scriptRoutes = (text: string) => [...new Set(text.split("\n").filter((l) => !l.trim().startsWith("#")).flatMap((l) => l.match(/\/internal\/[a-z/-]+/g) ?? []))].sort();

function sources(dir = new URL("../", import.meta.url)): string[] {
  return readdirSync(dir).flatMap((name) => {
    const url = new URL(name, dir);
    if (statSync(url).isDirectory()) return name === "node_modules" ? [] : sources(new URL(`${name}/`, dir));
    return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith("test-support.ts") ? [readFileSync(url, "utf8")] : [];
  });
}

describe("cron coverage", () => {
  test("vercel.json schedules exactly the routes that drain the queues, each at least every 15 minutes (the hourly ones once an hour), none twice", () => {
    const crons: { path: string; schedule: string }[] = JSON.parse(read("../../vercel.json")).crons;
    assert.deepEqual(crons.map((c) => c.path).sort(), expected);
    for (const c of crons) {
      if (HOURLY.has(c.path)) assert.match(c.schedule, /^([0-5]?\d) \* \* \* \*$/, `${c.path} runs once an hour (${c.schedule})`);
      else assert.match(c.schedule, /^(\*|\*\/([1-9]|1[0-5])) \* \* \* \*$/, `${c.path} runs at least every 15 minutes (${c.schedule})`);
    }
  });

  test("the preview scheduler script calls the same routes", () => {
    assert.deepEqual(scriptRoutes(read("../../.github/scripts/preview-cron.sh")), expected);
  });

  test("every /internal route the server registers is scheduled, a named monitor or a named on-demand route", () => {
    const registered = [...new Set(sources().flatMap((text) => text.match(/["'`](\/internal\/[a-z/-]+)["'`]/g) ?? []).map((m) => m.slice(1, -1)))].sort();
    assert.deepEqual(registered, [...expected, ...MONITORS, ...ON_DEMAND].sort(), "a route is registered that no scheduler calls (or a scheduled route is not registered)");
  });

  describe("on the real app", () => {
    let t: Awaited<ReturnType<typeof testDatabase>>;
    let app: Awaited<ReturnType<typeof createApp>>;
    const SECRET = "cron-secret-for-the-coverage-test-0123456789";
    const before_ = process.env.CRON_SECRET;
    before(async () => {
      t = await testDatabase("cron_cov");
      // The sweep route reads the secret from the process environment, the others from the ops settings.
      process.env.CRON_SECRET = SECRET;
      app = await createApp(t.db, fakeDeps(new FakeStripe()), opsDepsFromEnv({ CRON_SECRET: SECRET }, t.db));
    });
    after(async () => { if (before_ === undefined) delete process.env.CRON_SECRET; else process.env.CRON_SECRET = before_; await t.drop(); });

    // Vercel Cron and preview-cron.sh send GET. scripts/docker-cron.ts sends POST.
    for (const method of ["GET", "POST"]) {
      test(`each scheduled route answers ${method} and wants the cron secret`, async () => {
        for (const path of expected) {
          const res = await app.request(path, { method });
          assert.equal(res.status, 401, `${path}: ${QUEUES[path as keyof typeof QUEUES]}`);
          const wrong = await app.request(path, { method, headers: { authorization: "Bearer not-the-secret" } });
          assert.equal(wrong.status, 401, path);
          const right = await app.request(path, { method, headers: { authorization: `Bearer ${SECRET}` } });
          assert.ok(![401, 404, 405].includes(right.status), `${method} ${path} answered ${right.status}`);
        }
      });
    }

    test("the dispatcher route runs with the secret, and reports no platform configured", async () => {
      const res = await app.request("/internal/serverevents/dispatch", { method: "POST", headers: { authorization: `Bearer ${SECRET}` } });
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { configured: 0, examined: 0, sent: 0, skipped: 0, failed: 0 });
    });
  });
});
