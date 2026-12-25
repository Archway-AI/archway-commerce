import assert from "node:assert/strict";
import { test } from "node:test";
import type { OpsHealth } from "../src/ops/health.ts";
import { healthAlerts, pollHealth } from "./health-poll.ts";

const now = Date.parse("2026-12-10T12:00:00Z");
const health: OpsHealth = {
  checkedAt: "2026-12-10T12:00:00Z",
  counts: {
    heldOrders: 0,
    staleProviderEvents: 0,
    outboxRowsOutOfAttempts: 0,
    undeliveredOutboxRows: 0,
    openCheckoutsPastExpiry: 0,
    cancelledOrdersWithRefundOwed: 0,
    reconcileDifferences: 0,
    oldestUndeliveredOutboxAgeSeconds: null,
    ordersWithAttention: 0,
    paymentDeclinesLastHour: 0,
    paymentDeclinesLast24h: 0,
  },
  thresholds: {
    staleEventMinutes: 10,
    checkoutGraceMinutes: 10,
    outboxMaxAttempts: 12,
    oldestUndeliveredOutboxAgeSeconds: 600,
    paymentDeclinesLastHour: null,
    paymentDeclinesLast24h: null,
  },
  lastReconcileAt: "2026-12-09T00:00:00Z",
};

type Counts = typeof health.counts;
const cases: { name: string; counts: Partial<Counts>; rule?: keyof Counts }[] = [
  { name: "all counts clear", counts: {} },
  { name: "a stale provider event", counts: { staleProviderEvents: 1 }, rule: "staleProviderEvents" },
  { name: "an exhausted outbox row", counts: { outboxRowsOutOfAttempts: 1 }, rule: "outboxRowsOutOfAttempts" },
  { name: "an overdue checkout", counts: { openCheckoutsPastExpiry: 1 }, rule: "openCheckoutsPastExpiry" },
  { name: "a cancellation with a refund owed", counts: { cancelledOrdersWithRefundOwed: 1 }, rule: "cancelledOrdersWithRefundOwed" },
  { name: "a reconcile difference", counts: { reconcileDifferences: 1 }, rule: "reconcileDifferences" },
  { name: "the oldest outbox age is at its limit", counts: { oldestUndeliveredOutboxAgeSeconds: 600 } },
  { name: "the oldest outbox age is over its limit", counts: { oldestUndeliveredOutboxAgeSeconds: 600.5 }, rule: "oldestUndeliveredOutboxAgeSeconds" },
  { name: "orders with attention are at baseline", counts: { ordersWithAttention: 2 } },
  { name: "orders with attention are above baseline", counts: { ordersWithAttention: 3 }, rule: "ordersWithAttention" },
  { name: "hourly declines are at their limit", counts: { paymentDeclinesLastHour: 5 } },
  { name: "hourly declines are over their limit", counts: { paymentDeclinesLastHour: 6 }, rule: "paymentDeclinesLastHour" },
];

for (const { name, counts, rule } of cases) {
  test(name, () => {
    const alerts = healthAlerts({ ...health, counts: { ...health.counts, ...counts } }, { baseline: 2, declineThreshold: 5 }, now);
    assert.deepEqual(alerts.map((line) => line.split(" ")[0]), rule ? [rule] : []);
  });
}

test("age uses the threshold in the response and hourly declines need a flag", () => {
  const alerts = healthAlerts({
    ...health,
    counts: { ...health.counts, oldestUndeliveredOutboxAgeSeconds: 501, paymentDeclinesLastHour: 99 },
    thresholds: { oldestUndeliveredOutboxAgeSeconds: 500 },
  }, { baseline: 0 }, now);
  assert.deepEqual(alerts.map((line) => line.split(" ")[0]), ["oldestUndeliveredOutboxAgeSeconds"]);
});

for (const lastReconcileAt of [null, "2026-12-08T23:59:59.999Z"]) {
  test(`alerts when lastReconcileAt is ${lastReconcileAt}`, () => {
    const alerts = healthAlerts({ ...health, lastReconcileAt }, { baseline: 0 }, now);
    assert.deepEqual(alerts.map((line) => line.split(" ")[0]), ["lastReconcileAt"]);
  });
}

const env = {
  HEALTH_URL: "https://preview.example/internal/ops/health",
  CRON_SECRET: "test-bearer",
  VERCEL_AUTOMATION_BYPASS_SECRET_API: "test-bypass",
};

test("the poller returns 0 when healthy and uses the authenticated route", async () => {
  const result = await pollHealth([], env, async (url, init) => {
    assert.equal(String(url), env.HEALTH_URL);
    const headers = new Headers(init?.headers);
    assert.ok(headers.get("authorization") === `Bearer ${env.CRON_SECRET}`);
    assert.ok(headers.get("x-vercel-protection-bypass") === env.VERCEL_AUTOMATION_BYPASS_SECRET_API);
    assert.equal(init?.redirect, "manual");
    assert.ok(init?.signal instanceof AbortSignal);
    return Response.json({ ...health, lastReconcileAt: new Date().toISOString() });
  });
  assert.deepEqual(result, { exitCode: 0, lines: [] });
});

const paths = [
  ...Object.keys(health).map((key) => [key]),
  ...Object.keys(health.counts).map((key) => ["counts", key]),
  ...Object.keys(health.thresholds).map((key) => ["thresholds", key]),
];

for (const [key, child] of paths) {
  const path = child === undefined ? key : `${key}.${child}`;
  for (const change of ["missing", "mistyped"] as const) {
    test(`the poller returns 2 when ${path} is ${change}`, async () => {
      const body: Record<string, unknown> = structuredClone({ ...health, lastReconcileAt: new Date().toISOString() });
      const target = child === undefined ? body : body[key] as Record<string, unknown>;
      const field = child ?? key;
      if (change === "missing") delete target[field];
      else target[field] = typeof target[field] === "string" ? 1 : env.CRON_SECRET;

      const result = await pollHealth([], env, async () => Response.json(body));
      assert.deepEqual(result, { exitCode: 2, lines: [`Health route returned invalid field ${path}`] });
    });
  }
}

test("the poller returns 2 on a nonfinite report-only count", async () => {
  const body = JSON.stringify({
    ...health,
    lastReconcileAt: new Date().toISOString(),
    counts: { ...health.counts, paymentDeclinesLast24h: 1 },
  });
  const result = await pollHealth([], env, async () => new Response(body.replace('"paymentDeclinesLast24h":1', '"paymentDeclinesLast24h":1e400')));
  assert.deepEqual(result, { exitCode: 2, lines: ["Health route returned invalid field counts.paymentDeclinesLast24h"] });
});

test("the poller allows extra response fields", async () => {
  const result = await pollHealth([], env, async () => Response.json({
    ...health,
    lastReconcileAt: new Date().toISOString(),
    counts: { ...health.counts, oldestUndeliveredOutboxAgeSeconds: 0.5, futureCount: 1 },
    thresholds: { ...health.thresholds, futureLimit: 10 },
    futureSection: {},
  }));
  assert.deepEqual(result, { exitCode: 0, lines: [] });
});

test("the poller alerts on a valid null lastReconcileAt", async () => {
  const result = await pollHealth([], env, async () => Response.json({ ...health, lastReconcileAt: null }));
  assert.deepEqual(result, { exitCode: 1, lines: ["lastReconcileAt is missing"] });
});

test("--allow-unreconciled permits null lastReconcileAt while still alerting on stale lastReconcileAt and error counts", async () => {
  const clean = await pollHealth(["--allow-unreconciled"], env, async () => Response.json({ ...health, lastReconcileAt: null }));
  assert.deepEqual(clean, { exitCode: 0, lines: [] });

  const stale = await pollHealth(["--allow-unreconciled"], env, async () => Response.json({ ...health, lastReconcileAt: "2020-01-01T00:00:00Z" }));
  assert.deepEqual(stale, { exitCode: 1, lines: ["lastReconcileAt is older than 36 hours"] });

  const breached = await pollHealth(["--allow-unreconciled"], env, async () => Response.json({
    ...health,
    lastReconcileAt: null,
    counts: { ...health.counts, staleProviderEvents: 1 },
  }));
  assert.deepEqual(breached, { exitCode: 1, lines: ["staleProviderEvents is 1 (limit 0)"] });
});

test("the poller returns 1 and one line per breach", async () => {
  const result = await pollHealth(["--baseline", "2", "--decline-threshold", "5"], env, async () => Response.json({
    ...health,
    lastReconcileAt: new Date().toISOString(),
    counts: { ...health.counts, ordersWithAttention: 3, paymentDeclinesLastHour: 6 },
  }));
  assert.equal(result.exitCode, 1);
  assert.deepEqual(result.lines.map((line) => line.split(" ")[0]), ["ordersWithAttention", "paymentDeclinesLastHour"]);
  assert.ok(result.lines.every((line) => !line.includes("\n")));
});

const failures: [string, typeof fetch][] = [
  ["transport failure", async () => { throw new Error(env.CRON_SECRET); }],
  ["401 response", async () => new Response(env.CRON_SECRET, { status: 401 })],
  ["302 response", async () => new Response(null, { status: 302 })],
  ["invalid JSON response", async () => new Response(env.CRON_SECRET)],
  ["missing health fields", async () => Response.json({ counts: {} })],
];

for (const [name, request] of failures) {
  test(`the poller returns 2 on ${name}`, async () => {
    const result = await pollHealth([], env, request);
    assert.equal(result.exitCode, 2);
    assert.equal(result.lines.length, 1);
    assert.ok(!result.lines.join().includes(env.CRON_SECRET));
  });
}

test("the poller returns 2 for malformed flags and missing configuration", async () => {
  const unexpectedRequest = async () => assert.fail("must validate configuration before the request");
  for (const args of [["--baseline", "-1"], ["--decline-threshold", "2.2"], ["--unknown"]]) {
    const result = await pollHealth(args, env, unexpectedRequest);
    assert.equal(result.exitCode, 2);
    assert.match(result.lines[0], /--baseline/);
  }
  assert.equal((await pollHealth([], {}, unexpectedRequest)).exitCode, 2);
});

test("the poller sends a redacted ops alert on breach or failure (not on 0) and keeps its exit code if alerting fails", async () => {
  const alertPayloads: { url: string; body: string }[] = [];
  const alertFetch: typeof fetch = async (input, init) => {
    alertPayloads.push({ url: String(input), body: String(init?.body ?? "") });
    return new Response("ok", { status: 200 });
  };
  const alertEnv = { ...env, ARCHWAY_OPS_ALERT_WEBHOOK_URL: "https://hooks.example.com/ops" };

  const healthy = await pollHealth(["--alert-label", "commerce-prod"], alertEnv, async () => Response.json({ ...health, lastReconcileAt: new Date().toISOString() }), alertFetch);
  assert.equal(healthy.exitCode, 0);
  assert.equal(alertPayloads.length, 0, "no alert on healthy poll");

  const breached = await pollHealth(
    ["--alert-label", "commerce-prod"],
    alertEnv,
    async () => Response.json({ ...health, lastReconcileAt: new Date().toISOString(), counts: { ...health.counts, staleProviderEvents: 2 } }),
    alertFetch,
  );
  assert.equal(breached.exitCode, 1);
  assert.equal(alertPayloads.length, 1);
  assert.equal(alertPayloads[0]?.url, "https://hooks.example.com/ops");
  assert.match(alertPayloads[0]!.body, /commerce-prod/);
  assert.match(alertPayloads[0]!.body, /staleProviderEvents is 2/);
  assert.ok(!alertPayloads[0]!.body.includes(env.CRON_SECRET));

  const failedAlert = await pollHealth(
    [],
    alertEnv,
    async () => { throw new Error(env.CRON_SECRET); },
    async () => { throw new Error("webhook down"); },
  );
  assert.equal(failedAlert.exitCode, 2);
});
