import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkCronHealthFile,
  createCronScheduler,
  DEFAULT_HEALTH_FILE,
  DEFAULT_INTERVAL_SECONDS,
  DEFAULT_MAX_CONSECUTIVE_FAILURES,
  evaluateCronHealth,
  inspectCronResponseBody,
  isDue,
  parseCronArgs,
  parseCronRoutes,
  parseCronSchedule,
  readCronConfig,
  readCronHealthSettings,
  type CronLog,
  type CronStatusSnapshot,
} from "./docker-cron.ts";

const SCRIPT = fileURLToPath(new URL("docker-cron.ts", import.meta.url));
const VERCEL_JSON = readFileSync(new URL("../vercel.json", import.meta.url), "utf8");
const SECRET = "docker-cron-test-value";

const due = (expression: string, at: string) => isDue(parseCronSchedule(expression), new Date(at));

async function listen(t: TestContext, handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Runs the real script with only the given environment. */
function launch(t: TestContext, args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, [SCRIPT, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { child.kill("SIGKILL"); });
  const output = { stdout: "", stderr: "" };
  child.stdout.on("data", (chunk) => { output.stdout += chunk; });
  child.stderr.on("data", (chunk) => { output.stderr += chunk; });
  const closed = once(child, "close").then(([code, signal]) => ({ code, signal, ...output }));
  return { child, closed };
}

function recorder() {
  const lines: { level: string; entry: Record<string, unknown> }[] = [];
  const log: CronLog = (level, entry) => { lines.push({ level, entry }); };
  return { lines, log };
}

const route = (path: string, schedule = "* * * * *") => ({ path, schedule: parseCronSchedule(schedule) });
const configFor = (apiUrl: string, timeoutMs = 5_000) => ({ apiUrl, secret: SECRET, timeoutMs });

describe("cron schedules", () => {
  for (const [expression, at, expected] of [
    ["* * * * *", "2026-03-04T05:06:00Z", true],
    ["*/5 * * * *", "2026-03-04T05:10:00Z", true],
    ["*/5 * * * *", "2026-03-04T05:11:00Z", false],
    ["*/15 * * * *", "2026-03-04T05:45:00Z", true],
    ["*/15 * * * *", "2026-03-04T05:50:00Z", false],
    ["17 * * * *", "2026-03-04T23:17:00Z", true],
    ["17 * * * *", "2026-03-04T23:18:00Z", false],
    ["0,30 9-17 * * *", "2026-03-04T17:30:00Z", true],
    ["0,30 9-17 * * *", "2026-03-04T18:30:00Z", false],
    ["10-20/5 * * * *", "2026-03-04T05:15:00Z", true],
    ["10-20/5 * * * *", "2026-03-04T05:25:00Z", false],
    ["0 0 1 1 *", "2026-01-01T00:00:00Z", true],
    ["0 0 1 1 *", "2026-02-01T00:00:00Z", false],
    // 2026-03-01 is a Sunday.
    ["0 0 * * 0", "2026-03-01T00:00:00Z", true],
    ["0 0 * * 7", "2026-03-01T00:00:00Z", true],
    ["0 0 * * 1-5", "2026-03-01T00:00:00Z", false],
    // Both day fields restricted: either one is enough.
    ["0 0 13 * 0", "2026-03-01T00:00:00Z", true],
    ["0 0 13 * 0", "2026-03-13T00:00:00Z", true],
    ["0 0 13 * 0", "2026-03-14T00:00:00Z", false],
  ] as const) {
    test(`"${expression}" is ${expected ? "" : "not "}due at ${at}`, () => assert.equal(due(expression, at), expected));
  }

  for (const expression of ["", "* * * *", "* * * * * *", "60 * * * *", "* 24 * * *", "* * 0 * *", "* * * 13 *", "* * * * 8", "*/0 * * * *", "5/10 * * * *", "9-5 * * * *", "1,,2 * * * *", "-1 * * * *", "@hourly", "a * * * *"]) {
    test(`refuses "${expression}"`, () => assert.throws(() => parseCronSchedule(expression), /Invalid cron/));
  }
});

describe("vercel.json", () => {
  test("all 16 routes parse, and each hour runs them as often as their schedules say", () => {
    const routes = parseCronRoutes(VERCEL_JSON);
    assert.equal(routes.length, 16);
    assert.equal(new Set(routes.map(({ path }) => path)).size, 16);
    const runs = (path: string) => {
      const { schedule } = routes.find((entry) => entry.path === path)!;
      return Array.from({ length: 60 }, (_, minute) => new Date(Date.UTC(2026, 2, 4, 5, minute))).filter((at) => isDue(schedule, at)).length;
    };
    assert.equal(runs("/internal/outbox/deliver"), 60);
    assert.equal(runs("/internal/cron/bulk-operations"), 60);
    assert.equal(runs("/internal/cron/sweep-checkouts"), 12);
    assert.equal(runs("/internal/cron/sweep-tax"), 4);
    assert.equal(runs("/internal/cron/reconcile-stripe"), 1);
    assert.equal(runs("/internal/cron/store-backups"), 1);
  });

  test("refuses a file with no crons, a path that could leave the engine, or a bad schedule", () => {
    assert.throws(() => parseCronRoutes("{}"), /no crons/);
    for (const path of ["//other.example/x", "https://other.example/x", "internal/x", "/a/../b"]) {
      assert.throws(() => parseCronRoutes(JSON.stringify({ crons: [{ path, schedule: "* * * * *" }] })), /Invalid cron path/);
    }
    assert.throws(() => parseCronRoutes(JSON.stringify({ crons: [{ path: "/x", schedule: "nope" }] })), /Invalid cron schedule/);
  });
});

describe("configuration", () => {
  test("defaults to the Compose engine and holds the timeout to a safe range", () => {
    assert.deepEqual(readCronConfig({ CRON_SECRET: SECRET }), { apiUrl: "http://app:4318", secret: SECRET, timeoutMs: 55_000 });
    assert.equal(readCronConfig({ CRON_SECRET: SECRET, CRON_TIMEOUT_MS: "1" }).timeoutMs, 1_000);
    assert.equal(readCronConfig({ CRON_SECRET: SECRET, CRON_TIMEOUT_MS: "99999999" }).timeoutMs, 240_000);
    assert.equal(readCronConfig({ CRON_SECRET: SECRET, COMMERCE_API_URL: "https://shop.example/engine/" }).apiUrl, "https://shop.example/engine");
    assert.throws(() => readCronConfig({ CRON_SECRET: SECRET, CRON_TIMEOUT_MS: "soon" }), /CRON_TIMEOUT_MS/);
  });

  test("refuses an unusable URL or secret without repeating it", () => {
    for (const url of ["app:4318", "ftp://app/", "not a url", "http://user:hunter2@app:4318", "http://app:4318/?token=hunter2"]) {
      assert.throws(() => readCronConfig({ CRON_SECRET: SECRET, COMMERCE_API_URL: url }), (error: Error) =>
        error.message.startsWith("COMMERCE_API_URL") && !error.message.includes("hunter2"));
    }
    for (const secret of ["two words", "a,b", "line\nbreak"]) {
      assert.throws(() => readCronConfig({ CRON_SECRET: secret }), (error: Error) => error.message.startsWith("CRON_SECRET") && !error.message.includes(secret));
    }
  });

  for (const [name, env] of [["unset", {}], ["empty", { NODE_ENV: "development", CRON_SECRET: "" }]] as const) {
    test(`disables local cron when CRON_SECRET is ${name}`, async (t) => {
      const { code, stdout, stderr } = await launch(t, [], env).closed;
      assert.equal(code, 0, stderr);
      assert.equal(stderr, "");
      assert.deepEqual(JSON.parse(stdout), {
        event: "cron.disabled",
        message: "CRON_SECRET is unset; cron runner disabled in non-production",
      });
    });
  }

  for (const [name, args, env] of [
    ["empty in production", [], { NODE_ENV: "production", CRON_SECRET: "" }],
    ["empty with --once", ["--once"], { CRON_SECRET: "" }],
    ["blank", [], { CRON_SECRET: "  " }],
  ] as const) {
    test(`exits 1 when CRON_SECRET is ${name}`, async (t) => {
      const { code, stdout, stderr } = await launch(t, [...args], env).closed;
      assert.equal(code, 1);
      assert.equal(stdout, "");
      assert.match(stderr, /^docker-cron: CRON_SECRET is not set/);
    });
  }
});

describe("--once", () => {
  test("posts to all 16 routes with the bearer secret and logs only the result of each", async (t) => {
    const seen: string[] = [];
    const url = await listen(t, (req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization}`);
      res.end(JSON.stringify({ email: "shopper@example.com" }));
    });
    const { code, stdout, stderr } = await launch(t, ["--once"], { CRON_SECRET: SECRET, COMMERCE_API_URL: url }).closed;

    assert.equal(code, 0, stderr);
    const paths = parseCronRoutes(VERCEL_JSON).map(({ path }) => path);
    assert.deepEqual(seen.sort(), paths.map((path) => `POST ${path} Bearer ${SECRET}`).sort());
    const lines = stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(lines.map((line) => line.route).sort(), [...paths].sort());
    for (const line of lines) {
      assert.deepEqual(Object.keys(line).sort(), ["durationMs", "ok", "route", "status"]);
      assert.deepEqual([line.status, line.ok], [200, true]);
    }
    assert.equal(stderr, "");
  });

  test("exits 1 when a call fails, and prints neither the secret nor the answer", async (t) => {
    const url = await listen(t, (req, res) => {
      res.statusCode = req.url === "/internal/email/deliver" ? 500 : 200;
      res.end(`shopper@example.com ${req.headers.authorization}`);
    });
    const { code, stdout, stderr } = await launch(t, ["--once"], { CRON_SECRET: SECRET, COMMERCE_API_URL: url }).closed;
    assert.equal(code, 1);
    const failure = JSON.parse(stderr);
    assert.deepEqual([failure.route, failure.status, failure.ok], ["/internal/email/deliver", 500, false]);
    assert.doesNotMatch(stdout + stderr, new RegExp(`${SECRET}|shopper@example.com`));
  });

  test("logs unconfigured 503 on optional delivery routes at info level with skipped=not_configured and exits 0", async (t) => {
    const url = await listen(t, (req, res) => {
      if (req.url === "/internal/webhooks/deliver") {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "Set ARCHWAY_WEBHOOK_KEY" }));
        return;
      }
      if (req.url === "/internal/outbox/deliver") {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "Set ARCHWAY_STOREFRONT_WEBHOOK_URL and SHOPIFY_WEBHOOK_SECRET" }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    const { code, stdout, stderr } = await launch(t, ["--once"], { CRON_SECRET: SECRET, COMMERCE_API_URL: url }).closed;
    assert.equal(code, 0, stderr);
    assert.equal(stderr, "");
    const lines = stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const byRoute = new Map(lines.map((line) => [String(line.route), line]));
    for (const optionalRoute of ["/internal/webhooks/deliver", "/internal/outbox/deliver"]) {
      const entry = byRoute.get(optionalRoute)!;
      assert.deepEqual(Object.keys(entry).sort(), ["durationMs", "ok", "route", "skipped", "status"]);
      assert.deepEqual([entry.status, entry.skipped, entry.ok], [503, "not_configured", true]);
    }
    assert.doesNotMatch(stdout + stderr, /ARCHWAY_WEBHOOK_KEY|SHOPIFY_WEBHOOK_SECRET/);
  });

  test("treats real 503 failures on optional delivery routes and 503 on other routes as errors", async (t) => {
    const url = await listen(t, (req, res) => {
      if (req.url === "/internal/webhooks/deliver") {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "Shop configuration unavailable", secret: SECRET }));
        return;
      }
      if (req.url === "/internal/outbox/deliver") {
        res.statusCode = 503;
        res.end("Service Unavailable");
        return;
      }
      if (req.url === "/internal/email/deliver") {
        res.statusCode = 503;
        res.end(JSON.stringify({ error: "not_configured" }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    const { code, stdout, stderr } = await launch(t, ["--once"], { CRON_SECRET: SECRET, COMMERCE_API_URL: url }).closed;
    assert.equal(code, 1);
    const errors = stderr.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(errors.map((e) => e.route).sort(), ["/internal/email/deliver", "/internal/outbox/deliver", "/internal/webhooks/deliver"]);
    for (const err of errors) {
      assert.deepEqual([err.status, err.ok, err.skipped], [503, false, undefined]);
    }
    assert.doesNotMatch(stdout + stderr, new RegExp(`${SECRET}|Shop configuration unavailable|Service Unavailable`));
  });

  test("v4 audit repro: HTTP 200 JSON with failed > 0 (sweep-tax) fails --once with non-zero exit and zero leaked body text", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "docker-cron-status-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const statusFile = join(dir, "status.json");
    const url = await listen(t, (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/internal/cron/sweep-tax") {
        res.end(JSON.stringify({ failed: 1, recorded: 0, note: `secret=${SECRET} shopper@example.com` }));
        return;
      }
      res.end(JSON.stringify({ ok: true, failed: 0 }));
    });
    const { code, stdout, stderr } = await launch(
      t,
      ["--once", "--status-file", statusFile],
      { CRON_SECRET: SECRET, COMMERCE_API_URL: url },
    ).closed;
    assert.equal(code, 1);
    const errLines = stderr.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.equal(errLines.length, 1);
    assert.deepEqual(
      [errLines[0]!.route, errLines[0]!.status, errLines[0]!.ok, errLines[0]!.failure],
      ["/internal/cron/sweep-tax", 200, false, "failed=1"],
    );
    assert.doesNotMatch(stdout + stderr, new RegExp(`${SECRET}|shopper@example.com`));

    const snap = JSON.parse(readFileSync(statusFile, "utf8")) as CronStatusSnapshot;
    assert.equal(snap.ok, false);
    assert.equal(snap.jobs["/internal/cron/sweep-tax"]?.consecutiveFailures, 1);
    assert.equal(snap.jobs["/internal/cron/sweep-tax"]?.lastError, "failed=1");
    assert.equal(snap.jobs["/internal/cron/sweep-tax"]?.lastSuccessAt, null);
    assert.ok(snap.jobs["/internal/cron/sweep-tax"]?.lastRunAt);
    assert.equal(snap.jobs["/internal/cron/sweep-checkouts"]?.consecutiveFailures, 0);
    assert.ok(snap.jobs["/internal/cron/sweep-checkouts"]?.lastSuccessAt);
  });

  test("detects ok=false, errors count/array, error string, differences > 0, nested summary, multi-shop failures, and malformed JSON", () => {
    const enc = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value)).buffer;

    assert.deepEqual(inspectCronResponseBody(enc({ failed: 0, errors: 0, ok: true })), { ok: true });
    assert.deepEqual(inspectCronResponseBody(enc({ failed: 1, recorded: 0 })), { ok: false, reason: "failed=1" });
    assert.deepEqual(inspectCronResponseBody(enc({ ok: false })), { ok: false, reason: "ok=false" });
    assert.deepEqual(inspectCronResponseBody(enc({ errors: 3 })), { ok: false, reason: "errors=3" });
    assert.deepEqual(inspectCronResponseBody(enc({ errors: ["boom"] })), { ok: false, reason: "errors=1" });
    assert.deepEqual(inspectCronResponseBody(enc({ error: "db down with secret" })), { ok: false, reason: "error" });
    assert.deepEqual(inspectCronResponseBody(enc({ differences: 2, failed: 0 })), { ok: false, reason: "differences=2" });
    assert.deepEqual(inspectCronResponseBody(enc({ summary: { failed: 4 } })), { ok: false, reason: "nested:failed=4" });
    assert.deepEqual(
      inspectCronResponseBody(enc({
        shops: [
          { orgId: "org-1", status: 200, result: { failed: 0, recorded: 1 } },
          { orgId: "org-2", status: 200, result: { failed: 2, recorded: 0 } },
        ],
      })),
      { ok: false, reason: "shops:failed=2" },
    );
    assert.deepEqual(
      inspectCronResponseBody(enc({
        shops: [
          { orgId: "org-1", status: 503, result: { error: "Set ARCHWAY_WEBHOOK_KEY" } },
          { orgId: "org-2", status: 200, result: { failed: 0 } },
        ],
      }), { route: "/internal/webhooks/deliver" }),
      { ok: true },
    );
    assert.deepEqual(
      inspectCronResponseBody(enc({
        shops: [
          { orgId: "org-1", status: 503, result: { error: "unexpected" } },
        ],
      }), { route: "/internal/webhooks/deliver" }),
      { ok: false, reason: "shops:status=503" },
    );
    assert.deepEqual(
      inspectCronResponseBody(enc("not-json"), { contentType: "application/json; charset=utf-8" }),
      { ok: false, reason: "invalid_json" },
    );
    assert.deepEqual(
      inspectCronResponseBody(enc("plain text"), { contentType: "text/plain" }),
      { ok: true },
    );
    assert.deepEqual(parseCronArgs(["--once", "--status-file=/tmp/s.json"]), { once: true, statusFile: "/tmp/s.json" });
    assert.throws(() => parseCronArgs(["--status-file"]), /--status-file needs a file path/);
    assert.throws(() => parseCronArgs(["--unknown"]), /Usage:/);
  });

  test("daemon mode tracks consecutive failures, resets on recovery, writes status snapshot, and continues running", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "docker-cron-daemon-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const statusFile = join(dir, "health.json");
    let attempt = 0;
    const url = await listen(t, (_req, res) => {
      attempt++;
      res.setHeader("content-type", "application/json");
      if (attempt <= 2) {
        res.end(JSON.stringify({ failed: attempt, recorded: 0 }));
      } else {
        res.end(JSON.stringify({ failed: 0, recorded: 1 }));
      }
    });
    const { lines, log } = recorder();
    const scheduler = createCronScheduler({ ...configFor(url), statusFile }, [route("/internal/cron/sweep-tax")], log);

    await scheduler.runAll();
    assert.equal(scheduler.status().ok, false);
    assert.equal(scheduler.status().jobs["/internal/cron/sweep-tax"]?.consecutiveFailures, 1);
    assert.equal(scheduler.status().jobs["/internal/cron/sweep-tax"]?.lastError, "failed=1");
    assert.equal(scheduler.status().jobs["/internal/cron/sweep-tax"]?.lastSuccessAt, null);

    await scheduler.runAll();
    assert.equal(scheduler.status().jobs["/internal/cron/sweep-tax"]?.consecutiveFailures, 2);
    assert.equal(scheduler.status().jobs["/internal/cron/sweep-tax"]?.lastError, "failed=2");

    await scheduler.runAll();
    const finalSnap = JSON.parse(readFileSync(statusFile, "utf8")) as CronStatusSnapshot;
    assert.equal(finalSnap.ok, true);
    assert.equal(finalSnap.jobs["/internal/cron/sweep-tax"]?.consecutiveFailures, 0);
    assert.equal(finalSnap.jobs["/internal/cron/sweep-tax"]?.lastError, null);
    assert.ok(finalSnap.jobs["/internal/cron/sweep-tax"]?.lastSuccessAt);
    assert.deepEqual(lines.map((l) => [l.level, l.entry.ok]), [["error", false], ["error", false], ["info", true]]);
  });
});

describe("calls", () => {
  test("a route that is still running is skipped, others are not, and it runs again once it ends", async (t) => {
    const held: (() => void)[] = [];
    let arrived = Promise.withResolvers<void>();
    const counts: Record<string, number> = {};
    const url = await listen(t, (req, res) => {
      counts[req.url!] = (counts[req.url!] ?? 0) + 1;
      if (req.url === "/slow") held.push(() => res.end()); else res.end();
      if (counts["/slow"] && counts["/fast"]) arrived.resolve();
    });
    const { lines, log } = recorder();
    const scheduler = createCronScheduler(configFor(url), [route("/slow"), route("/fast")], log);
    const minute = (n: number) => new Date(Date.UTC(2026, 2, 4, 5, n));
    const settled = async (path: string, n: number) => {
      while (lines.filter(({ entry }) => entry.route === path && "ok" in entry).length < n) await new Promise((resolve) => setTimeout(resolve, 5));
    };

    scheduler.runDue(minute(0));
    await arrived.promise;
    await settled("/fast", 1);
    scheduler.runDue(minute(1));
    await settled("/fast", 2);
    assert.deepEqual(counts, { "/slow": 1, "/fast": 2 });
    assert.deepEqual(lines.filter(({ level }) => level === "warn").map(({ entry }) => entry), [{ route: "/slow", skipped: "previous call still running" }]);

    held.shift()!();
    await settled("/slow", 1);
    arrived = Promise.withResolvers<void>();
    scheduler.runDue(minute(2));
    await arrived.promise;
    assert.equal(counts["/slow"], 2);
    held.shift()!();
    await scheduler.stop();
  });

  test("only due routes are called", async (t) => {
    const seen: string[] = [];
    const url = await listen(t, (req, res) => { seen.push(req.url!); res.end(); });
    const scheduler = createCronScheduler(configFor(url), [route("/every"), route("/hourly", "17 * * * *")], recorder().log);
    scheduler.runDue(new Date("2026-03-04T05:16:00Z"));
    await scheduler.stop();
    assert.deepEqual(seen, ["/every"]);
  });

  test("a redirect is not followed, and a timeout or a refused connection is reported without a status", async (t) => {
    const seen: string[] = [];
    const url = await listen(t, (req, res) => {
      seen.push(req.url!);
      if (req.url === "/redirect") res.writeHead(302, { location: "/elsewhere" }).end();
    });
    const { lines, log } = recorder();
    await createCronScheduler(configFor(url, 200), [route("/redirect"), route("/hangs")], log).runAll();
    await createCronScheduler(configFor("http://127.0.0.1:1"), [route("/refused")], log).runAll();
    assert.deepEqual(seen.sort(), ["/hangs", "/redirect"]);
    assert.deepEqual(Object.fromEntries(lines.map(({ entry }) => [entry.route, [entry.status, entry.ok]])),
      { "/redirect": [302, false], "/hangs": [null, false], "/refused": [null, false] });
  });
});

describe("the minute timer and shutdown", () => {
  test("calls start on the minute boundary, each minute, and stop after stop()", async (t) => {
    const minutes: number[] = [];
    const url = await listen(t, (_req, res) => res.end());
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 2, 4, 5, 0, 42) });
    const scheduler = createCronScheduler(configFor(url), [route("/tick")], () => {});
    t.mock.method(globalThis, "fetch", async () => { minutes.push(Date.now()); return new Response(); });
    const flush = () => new Promise((resolve) => setImmediate(resolve));

    scheduler.start();
    t.mock.timers.tick(17_999);
    await flush();
    assert.deepEqual(minutes, []);
    t.mock.timers.tick(1);
    await flush();
    t.mock.timers.tick(60_000);
    await flush();
    assert.deepEqual(minutes, [Date.UTC(2026, 2, 4, 5, 1), Date.UTC(2026, 2, 4, 5, 2)]);

    await scheduler.stop();
    t.mock.timers.tick(180_000);
    await flush();
    assert.equal(minutes.length, 2);
  });

  test("stop waits for a running call", async (t) => {
    const arrived = Promise.withResolvers<() => void>();
    const url = await listen(t, (_req, res) => arrived.resolve(() => res.end()));
    const { lines, log } = recorder();
    const scheduler = createCronScheduler(configFor(url), [route("/slow")], log);
    scheduler.runDue(new Date());
    const finish = await arrived.promise;
    const stopped = scheduler.stop(5_000);
    assert.equal(lines.length, 0);
    finish();
    await stopped;
    assert.equal(lines[0]!.entry.ok, true);
  });

  test("stop gives up on a call that outlasts the grace window", async (t) => {
    const arrived = Promise.withResolvers<void>();
    const url = await listen(t, () => arrived.resolve());
    const { lines, log } = recorder();
    const scheduler = createCronScheduler(configFor(url, 60_000), [route("/hangs")], log);
    scheduler.runDue(new Date());
    await arrived.promise;
    await scheduler.stop(50);
    assert.deepEqual([lines[0]!.entry.status, lines[0]!.entry.ok], [null, false]);
  });

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    test(`the process exits 0 on ${signal}`, async (t) => {
      const { child, closed } = launch(t, [], { CRON_SECRET: SECRET, COMMERCE_API_URL: "http://127.0.0.1:1" });
      await once(child.stdout, "data");
      child.kill(signal);
      const result = await closed;
      assert.deepEqual([result.code, result.signal], [0, null], result.stderr);
    });
  }
});

describe("health snapshot and --check-health", () => {
  test("readCronHealthSettings and parseCronArgs validate boundaries", () => {
    assert.deepEqual(readCronHealthSettings({}), {
      healthFile: DEFAULT_HEALTH_FILE,
      maxConsecutiveFailures: DEFAULT_MAX_CONSECUTIVE_FAILURES,
      maxConsecutiveFailuresFromEnv: false,
    });
    assert.deepEqual(
      readCronHealthSettings({ CRON_HEALTH_FILE: " /var/run/cron.json ", CRON_MAX_CONSECUTIVE_FAILURES: "5" }),
      { healthFile: "/var/run/cron.json", maxConsecutiveFailures: 5, maxConsecutiveFailuresFromEnv: true },
    );
    for (const bad of ["0", "-1", "1.5", "three"]) {
      assert.throws(
        () => readCronHealthSettings({ CRON_MAX_CONSECUTIVE_FAILURES: bad }),
        /CRON_MAX_CONSECUTIVE_FAILURES/,
      );
    }

    assert.deepEqual(
      parseCronArgs(["--check-health", "--health-file", "/tmp/h.json", "--max-stale-seconds", "90"]),
      { once: false, checkHealth: true, healthFile: "/tmp/h.json", maxStaleSeconds: 90 },
    );
    assert.deepEqual(
      parseCronArgs(["--check-health", "--health-file=/tmp/h2.json", "--max-stale-seconds=45"]),
      { once: false, checkHealth: true, healthFile: "/tmp/h2.json", maxStaleSeconds: 45 },
    );
    assert.throws(() => parseCronArgs(["--once", "--check-health"]), /cannot be combined/);
    assert.throws(() => parseCronArgs(["--health-file"]), /--health-file needs a file path/);
    assert.throws(() => parseCronArgs(["--max-stale-seconds", "0"]), /--max-stale-seconds must be a positive integer/);
    assert.throws(() => parseCronArgs(["--max-stale-seconds=abc"]), /--max-stale-seconds must be a positive integer/);
  });

  test("atomic health file creation records all required fields without leaking secrets and passes --check-health", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "docker-cron-health-ok-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const healthFile = join(dir, "health.json");

    const url = await listen(t, (_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true, leaked: `${SECRET} shopper@example.com` }));
    });
    const run = await launch(
      t,
      ["--once", "--health-file", healthFile],
      { CRON_SECRET: SECRET, COMMERCE_API_URL: url },
    ).closed;
    assert.equal(run.code, 0, run.stderr);

    // No temp file left behind after atomic renameSync.
    assert.deepEqual(readdirSync(dir), ["health.json"]);
    const raw = readFileSync(healthFile, "utf8");
    assert.doesNotMatch(raw, new RegExp(`${SECRET}|shopper@example.com`));

    const snap = JSON.parse(raw) as CronStatusSnapshot;
    assert.equal(snap.ok, true);
    assert.ok(snap.updatedAt && Number.isFinite(Date.parse(snap.updatedAt)));
    assert.ok(snap.lastTickAt && Number.isFinite(Date.parse(snap.lastTickAt)));
    assert.equal(snap.lastSuccessAt, snap.lastTickAt);
    assert.equal(snap.consecutiveFailures, 0);
    assert.equal(snap.maxConsecutiveFailures, DEFAULT_MAX_CONSECUTIVE_FAILURES);
    assert.equal(snap.intervalSeconds, DEFAULT_INTERVAL_SECONDS);
    assert.equal(snap.lastError, null);
    assert.deepEqual(snap.failedJobs, []);

    // --check-health succeeds without CRON_SECRET via CRON_HEALTH_FILE and --health-file.
    const checkViaEnv = await launch(t, ["--check-health"], { CRON_HEALTH_FILE: healthFile }).closed;
    assert.equal(checkViaEnv.code, 0, checkViaEnv.stderr);
    assert.equal(checkViaEnv.stderr, "");

    const checkViaFlag = await launch(t, ["--check-health", "--health-file", healthFile], {}).closed;
    assert.equal(checkViaFlag.code, 0, checkViaFlag.stderr);
    assert.equal(checkViaFlag.stderr, "");
  });

  test("single transient failure stays under threshold and recovers to consecutiveFailures=0 on next clean tick", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "docker-cron-transient-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const healthFile = join(dir, "health.json");

    let mode: "ok" | "fail" = "ok";
    const url = await listen(t, (req, res) => {
      res.setHeader("content-type", "application/json");
      if (mode === "fail" && req.url === "/internal/cron/sweep-tax") {
        res.end(JSON.stringify({ failed: 2, note: SECRET }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    const scheduler = createCronScheduler(
      { ...configFor(url), healthFile, maxConsecutiveFailures: 3 },
      [route("/internal/cron/sweep-tax"), route("/internal/cron/sweep-checkouts")],
      recorder().log,
    );

    // Tick 1: healthy baseline.
    await scheduler.runAll();
    const baseline = JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot;
    assert.equal(baseline.ok, true);
    assert.equal(baseline.consecutiveFailures, 0);
    assert.ok(baseline.lastSuccessAt);

    // Tick 2: single transient failure -> consecutiveFailures=1 < 3, health check still exits 0.
    mode = "fail";
    await scheduler.runAll();
    const afterOneFail = JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot;
    assert.equal(afterOneFail.ok, false);
    assert.equal(afterOneFail.consecutiveFailures, 1);
    assert.equal(afterOneFail.lastSuccessAt, baseline.lastSuccessAt);
    assert.deepEqual(afterOneFail.failedJobs, ["/internal/cron/sweep-tax"]);
    assert.equal(afterOneFail.lastError, "/internal/cron/sweep-tax:failed=2");

    const checkTransient = await launch(t, ["--check-health", "--health-file", healthFile], {}).closed;
    assert.equal(checkTransient.code, 0, checkTransient.stderr);

    // Tick 3: recovery -> consecutiveFailures resets to 0 and failedJobs clears.
    mode = "ok";
    await scheduler.runAll();
    const recovered = JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot;
    assert.equal(recovered.ok, true);
    assert.equal(recovered.consecutiveFailures, 0);
    assert.equal(recovered.lastError, null);
    assert.deepEqual(recovered.failedJobs, []);
    assert.ok(recovered.lastSuccessAt && Date.parse(recovered.lastSuccessAt) >= Date.parse(baseline.lastSuccessAt));

    const checkRecovered = await launch(t, ["--check-health", "--health-file", healthFile], {}).closed;
    assert.equal(checkRecovered.code, 0, checkRecovered.stderr);
  });

  test("sustained failures at or above threshold fail --check-health with concise stderr diagnostic", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "docker-cron-sustained-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const healthFile = join(dir, "health.json");

    let fail = false;
    const url = await listen(t, (req, res) => {
      res.setHeader("content-type", "application/json");
      if (fail && req.url === "/internal/cron/sweep-tax") {
        res.statusCode = 500;
        res.end(`secret=${SECRET}`);
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
    const scheduler = createCronScheduler(
      { ...configFor(url), healthFile, maxConsecutiveFailures: 3 },
      [route("/internal/cron/sweep-tax", "*/15 * * * *"), route("/internal/cron/sweep-checkouts", "*/5 * * * *")],
      recorder().log,
    );

    // Initial clean tick so lastSuccessAt is recorded.
    await scheduler.runAll();
    const firstSuccessAt = (JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot).lastSuccessAt!;
    assert.ok(firstSuccessAt);

    // Three consecutive failed ticks reach threshold=3.
    fail = true;
    await scheduler.runAll();
    await scheduler.runAll();
    assert.equal(checkCronHealthFile({ filePath: healthFile }).ok, true);
    // An env override of CRON_MAX_CONSECUTIVE_FAILURES=2 fails immediately at 2 consecutive failures.
    const checkOverride = await launch(
      t,
      ["--check-health", "--health-file", healthFile],
      { CRON_MAX_CONSECUTIVE_FAILURES: "2" },
    ).closed;
    assert.equal(checkOverride.code, 1);
    assert.match(checkOverride.stderr, /consecutiveFailures=2\/2/);
    assert.match(checkOverride.stderr, new RegExp(`lastSuccessAt=${firstSuccessAt.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    assert.match(checkOverride.stderr, /failedJobs=\/internal\/cron\/sweep-tax/);

    // A tick where zero routes are due updates lastTickAt without clearing consecutiveFailures.
    await scheduler.runDue(new Date("2026-03-04T05:01:00Z"));
    assert.equal((JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot).consecutiveFailures, 2);

    // Third failed tick hits default threshold=3.
    await scheduler.runAll();
    const checkFailed = await launch(t, ["--check-health", "--health-file", healthFile], {}).closed;
    assert.equal(checkFailed.code, 1);
    assert.match(checkFailed.stderr, /consecutiveFailures=3\/3/);
    assert.match(checkFailed.stderr, /failedJobs=\/internal\/cron\/sweep-tax/);
    assert.match(checkFailed.stderr, /lastSuccessAt=/);
    assert.doesNotMatch(checkFailed.stderr, new RegExp(SECRET));
  });

  test("stale tick timestamp fails --check-health under default and --max-stale-seconds thresholds", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "docker-cron-stale-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const healthFile = join(dir, "health.json");

    const nowMs = Date.now();
    const staleIso = new Date(nowMs - 240_000).toISOString();
    writeFileSync(
      healthFile,
      JSON.stringify({
        ok: true,
        updatedAt: staleIso,
        lastTickAt: staleIso,
        lastSuccessAt: staleIso,
        consecutiveFailures: 0,
        maxConsecutiveFailures: 3,
        intervalSeconds: 60,
        lastError: null,
        failedJobs: [],
        jobs: {},
      }),
    );

    const staleRun = await launch(t, ["--check-health", "--health-file", healthFile], {}).closed;
    assert.equal(staleRun.code, 1);
    assert.match(staleRun.stderr, /stale/);
    assert.match(staleRun.stderr, /consecutiveFailures=0\/3/);
    assert.match(staleRun.stderr, /lastSuccessAt=/);
    assert.match(staleRun.stderr, /failedJobs=none/);

    // Recent tick (30s ago) passes default 180s window, but fails --max-stale-seconds 10.
    const recentIso = new Date(nowMs - 30_000).toISOString();
    writeFileSync(
      healthFile,
      JSON.stringify({
        ok: true,
        updatedAt: recentIso,
        lastTickAt: recentIso,
        lastSuccessAt: recentIso,
        consecutiveFailures: 0,
        maxConsecutiveFailures: 3,
        intervalSeconds: 60,
        lastError: null,
        failedJobs: [],
        jobs: {},
      }),
    );
    const okDefault = await launch(t, ["--check-health", "--health-file", healthFile], {}).closed;
    assert.equal(okDefault.code, 0, okDefault.stderr);

    const failTight = await launch(t, ["--check-health", "--health-file", healthFile, "--max-stale-seconds", "10"], {}).closed;
    assert.equal(failTight.code, 1);
    assert.match(failTight.stderr, /max=10s/);
  });

  test("missing, corrupt, and schema-invalid health files fail --check-health with clear diagnostics", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "docker-cron-invalid-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const missingFile = join(dir, "does-not-exist.json");
    const missingRun = await launch(t, ["--check-health", "--health-file", missingFile], {}).closed;
    assert.equal(missingRun.code, 1);
    assert.match(missingRun.stderr, /missing or unreadable/);
    assert.match(missingRun.stderr, /consecutiveFailures=unknown/);

    const corruptFile = join(dir, "corrupt.json");
    writeFileSync(corruptFile, "{truncated-json");
    const corruptRun = await launch(t, ["--check-health", "--health-file", corruptFile], {}).closed;
    assert.equal(corruptRun.code, 1);
    assert.match(corruptRun.stderr, /corrupt JSON/);

    assert.equal(evaluateCronHealth("[]", { filePath: "/tmp/x" }).ok, false);
    assert.equal(evaluateCronHealth(JSON.stringify({ consecutiveFailures: -1, lastTickAt: new Date().toISOString() }), { filePath: "/tmp/x" }).ok, false);
    assert.equal(evaluateCronHealth(JSON.stringify({ consecutiveFailures: 0, lastTickAt: null }), { filePath: "/tmp/x" }).ok, false);
    assert.equal(evaluateCronHealth(JSON.stringify({ consecutiveFailures: 0, lastTickAt: "not-a-date" }), { filePath: "/tmp/x" }).ok, false);
  });

  test("multi-cadence failure masking: 5m route failing 3x interleaved with clean 1m ticks still fails --check-health and preserves failedJobs/lastError", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "docker-cron-multicadence-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const healthFile = join(dir, "health.json");

    let failFiveMin = true;
    const url = await listen(t, (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/internal/cron/sweep-checkouts" && failFiveMin) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: `db timeout ${SECRET}` }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });

    const scheduler = createCronScheduler(
      { ...configFor(url), healthFile, maxConsecutiveFailures: 3 },
      [
        route("/internal/outbox/deliver", "* * * * *"),
        route("/internal/cron/sweep-checkouts", "*/5 * * * *"),
      ],
      recorder().log,
    );

    // 05:00: 1m succeeds, 5m fails (1st failure).
    await scheduler.runDue(new Date("2026-03-04T05:00:00Z"));
    // 05:01: clean 1m tick MUST NOT wipe failedJobs or lastError for the failing 5m route.
    await scheduler.runDue(new Date("2026-03-04T05:01:00Z"));
    const afterOne = JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot;
    assert.equal(afterOne.ok, false);
    assert.equal(afterOne.consecutiveFailures, 0);
    assert.deepEqual(afterOne.failedJobs, ["/internal/cron/sweep-checkouts"]);
    assert.equal(afterOne.lastError, "/internal/cron/sweep-checkouts:http_500");
    assert.equal(afterOne.jobs["/internal/cron/sweep-checkouts"]?.consecutiveFailures, 1);
    assert.equal(checkCronHealthFile({ filePath: healthFile }).ok, true);

    // 05:05 & 05:06: 2nd failure on 5m route interleaved with clean 1m tick.
    await scheduler.runDue(new Date("2026-03-04T05:05:00Z"));
    await scheduler.runDue(new Date("2026-03-04T05:06:00Z"));
    assert.equal((JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot).jobs["/internal/cron/sweep-checkouts"]?.consecutiveFailures, 2);
    assert.equal(checkCronHealthFile({ filePath: healthFile }).ok, true);

    // 05:10 & 05:11: 3rd failure on 5m route followed by clean 1m tick (top-level consecutiveFailures=0, per-job=3).
    await scheduler.runDue(new Date("2026-03-04T05:10:00Z"));
    await scheduler.runDue(new Date("2026-03-04T05:11:00Z"));
    const afterThree = JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot;
    assert.equal(afterThree.ok, false);
    assert.equal(afterThree.consecutiveFailures, 0);
    assert.deepEqual(afterThree.failedJobs, ["/internal/cron/sweep-checkouts"]);
    assert.equal(afterThree.lastError, "/internal/cron/sweep-checkouts:http_500");
    assert.equal(afterThree.jobs["/internal/cron/sweep-checkouts"]?.consecutiveFailures, 3);

    const checkFailed = await launch(t, ["--check-health", "--health-file", healthFile], {}).closed;
    assert.equal(checkFailed.code, 1);
    assert.match(checkFailed.stderr, /\/internal\/cron\/sweep-checkouts=3\/3/);
    assert.match(checkFailed.stderr, /failedJobs=\/internal\/cron\/sweep-checkouts/);
    assert.doesNotMatch(checkFailed.stderr, new RegExp(SECRET));

    // 05:15: 5m route recovers -> failedJobs and lastError clear, --check-health exits 0.
    failFiveMin = false;
    await scheduler.runDue(new Date("2026-03-04T05:15:00Z"));
    const recovered = JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot;
    assert.equal(recovered.ok, true);
    assert.deepEqual(recovered.failedJobs, []);
    assert.equal(recovered.lastError, null);
    assert.equal(recovered.jobs["/internal/cron/sweep-checkouts"]?.consecutiveFailures, 0);

    const checkRecovered = await launch(t, ["--check-health", "--health-file", healthFile], {}).closed;
    assert.equal(checkRecovered.code, 0, checkRecovered.stderr);
  });

  test("all-skipped wedged ticks do not advance lastTickAt, while genuinely idle minutes still advance it", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "docker-cron-wedged-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const healthFile = join(dir, "health.json");

    let holdSlow = false;
    let releaseSlow: (() => void) | null = null;
    const arrived = Promise.withResolvers<void>();
    const url = await listen(t, (_req, res) => {
      if (holdSlow) {
        arrived.resolve();
        releaseSlow = () => {
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ ok: true }));
        };
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });

    const { lines, log } = recorder();
    const scheduler = createCronScheduler(
      { ...configFor(url, 30_000), healthFile },
      [route("/internal/cron/slow-job", "*/5 * * * *")],
      log,
    );

    // 05:00: initial healthy tick records lastTickAt.
    await scheduler.runDue(new Date("2026-03-04T05:00:00Z"));
    const firstTickAt = (JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot).lastTickAt!;
    assert.ok(firstTickAt);

    // Wait a tiny bit so any subsequent timestamp would be distinct.
    await new Promise((resolve) => setTimeout(resolve, 15));

    // 05:01: genuinely idle minute (zero due routes) DOES advance lastTickAt.
    await scheduler.runDue(new Date("2026-03-04T05:01:00Z"));
    const idleTickAt = (JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot).lastTickAt!;
    assert.ok(Date.parse(idleTickAt) > Date.parse(firstTickAt), "genuinely idle minute advances lastTickAt");

    // 05:05: start a wedged call that stays in-flight.
    holdSlow = true;
    const hungTick = scheduler.runDue(new Date("2026-03-04T05:05:00Z"));
    await arrived.promise;
    await new Promise((resolve) => setTimeout(resolve, 15));

    // 05:10: due route is skipped because previous call is still in-flight -> lastTickAt MUST NOT advance.
    const skippedResults = await scheduler.runDue(new Date("2026-03-04T05:10:00Z"));
    assert.deepEqual(skippedResults, []);
    const afterSkipped = JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot;
    assert.equal(afterSkipped.lastTickAt, idleTickAt);
    assert.ok(lines.some((l) => l.level === "warn" && l.entry.skipped === "previous call still running"));

    // Once stale window passes without any completed tick, evaluateCronHealth fails with stale.
    const staleEval = evaluateCronHealth(readFileSync(healthFile, "utf8"), {
      filePath: healthFile,
      nowMs: Date.parse(idleTickAt) + 200_000,
    });
    assert.equal(staleEval.ok, false);
    if (!staleEval.ok) assert.match(staleEval.reason, /stale/);

    releaseSlow!();
    await hungTick;
    await scheduler.stop();
  });

  test("--once without --health-file or --status-file leaves CRON_HEALTH_FILE untouched", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "docker-cron-once-no-clobber-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const existingDaemonFile = join(dir, "daemon-health.json");
    const absentDaemonFile = join(dir, "absent-health.json");

    const sentinel = JSON.stringify({
      ok: false,
      updatedAt: "2026-04-01T09:00:00.000Z",
      lastTickAt: "2026-04-01T09:00:00.000Z",
      lastSuccessAt: "2026-04-01T08:50:00.000Z",
      consecutiveFailures: 2,
      maxConsecutiveFailures: 3,
      intervalSeconds: 60,
      lastError: "/internal/cron/sweep-tax:http_500",
      failedJobs: ["/internal/cron/sweep-tax"],
      jobs: {
        "/internal/cron/sweep-tax": {
          route: "/internal/cron/sweep-tax",
          lastRunAt: "2026-04-01T09:00:00.000Z",
          lastSuccessAt: "2026-04-01T08:50:00.000Z",
          consecutiveFailures: 2,
          lastStatus: 500,
          lastError: "http_500",
        },
      },
    }, null, 2) + "\n";
    writeFileSync(existingDaemonFile, sentinel);

    const url = await listen(t, (_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    });

    const runExisting = await launch(
      t,
      ["--once"],
      { CRON_SECRET: SECRET, COMMERCE_API_URL: url, CRON_HEALTH_FILE: existingDaemonFile },
    ).closed;
    assert.equal(runExisting.code, 0, runExisting.stderr);
    assert.equal(readFileSync(existingDaemonFile, "utf8"), sentinel, "--once must not overwrite existing CRON_HEALTH_FILE");

    const runAbsent = await launch(
      t,
      ["--once"],
      { CRON_SECRET: SECRET, COMMERCE_API_URL: url, CRON_HEALTH_FILE: absentDaemonFile },
    ).closed;
    assert.equal(runAbsent.code, 0, runAbsent.stderr);
    assert.deepEqual(readdirSync(dir), ["daemon-health.json"], "--once must not create CRON_HEALTH_FILE when no explicit flag is passed");
  });

  test("loop mode writes a fresh atomic boot snapshot immediately so --check-health passes without waiting for :00", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "docker-cron-boot-ok-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const healthFile = join(dir, "health.json");

    const { child, closed } = launch(
      t,
      ["--health-file", healthFile],
      { CRON_SECRET: SECRET, COMMERCE_API_URL: "http://127.0.0.1:1" },
    );

    // Wait for cron.started log line (written right after scheduler.start() writes the boot snapshot).
    let startedLine = "";
    while (!startedLine.includes("cron.started")) {
      const [chunk] = await once(child.stdout, "data") as [Buffer];
      startedLine += chunk.toString("utf8");
    }

    assert.deepEqual(readdirSync(dir), ["health.json"]);
    const raw = readFileSync(healthFile, "utf8");
    assert.doesNotMatch(raw, new RegExp(SECRET));

    const snap = JSON.parse(raw) as CronStatusSnapshot;
    assert.equal(snap.ok, true);
    assert.equal(snap.status, "starting");
    assert.equal(snap.bootOnly, true);
    assert.ok(snap.bootedAt && Number.isFinite(Date.parse(snap.bootedAt)));
    assert.equal(snap.lastTickAt, null);
    assert.equal(snap.lastSuccessAt, null);
    assert.equal(snap.consecutiveFailures, 0);

    const check = await launch(t, ["--check-health", "--health-file", healthFile], {}).closed;
    assert.equal(check.code, 0, check.stderr);
    assert.equal(check.stderr, "");

    child.kill("SIGTERM");
    const result = await closed;
    assert.deepEqual([result.code, result.signal], [0, null], result.stderr);
  });

  test("stale boot snapshot fails --check-health and subsequent failing ticks still fail --check-health", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "docker-cron-boot-stale-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const healthFile = join(dir, "health.json");

    const nowMs = Date.now();
    const staleBootIso = new Date(nowMs - 200_000).toISOString();
    writeFileSync(
      healthFile,
      JSON.stringify({
        ok: true,
        status: "starting",
        bootOnly: true,
        bootedAt: staleBootIso,
        updatedAt: staleBootIso,
        lastTickAt: null,
        lastSuccessAt: null,
        consecutiveFailures: 0,
        maxConsecutiveFailures: 3,
        intervalSeconds: 60,
        lastError: null,
        failedJobs: [],
        jobs: {},
      }),
    );

    const staleBoot = await launch(t, ["--check-health", "--health-file", healthFile], {}).closed;
    assert.equal(staleBoot.code, 1);
    assert.match(staleBoot.stderr, /stale/);

    // Tight --max-stale-seconds catches a stalled boot snapshot even sooner.
    const recentBootIso = new Date(nowMs - 25_000).toISOString();
    writeFileSync(
      healthFile,
      JSON.stringify({
        ok: true,
        status: "ok",
        bootOnly: true,
        startedAt: recentBootIso,
        updatedAt: recentBootIso,
        consecutiveFailures: 0,
        maxConsecutiveFailures: 3,
        intervalSeconds: 60,
        jobs: {},
      }),
    );
    const freshBoot = await launch(t, ["--check-health", "--health-file", healthFile], {}).closed;
    assert.equal(freshBoot.code, 0, freshBoot.stderr);

    const tightFail = await launch(t, ["--check-health", "--health-file", healthFile, "--max-stale-seconds", "10"], {}).closed;
    assert.equal(tightFail.code, 1);
    assert.match(tightFail.stderr, /max=10s/);

    // Boot snapshot with invalid timestamp or exceeded consecutiveFailures must fail.
    assert.equal(
      evaluateCronHealth(JSON.stringify({ bootOnly: true, bootedAt: "not-a-date", consecutiveFailures: 0, jobs: {} }), { filePath: "/tmp/x" }).ok,
      false,
    );
    assert.equal(
      evaluateCronHealth(JSON.stringify({ bootOnly: true, bootedAt: new Date(nowMs).toISOString(), consecutiveFailures: 3, maxConsecutiveFailures: 3, jobs: {} }), { filePath: "/tmp/x", nowMs }).ok,
      false,
    );

    // Boot snapshot transitions to real tick state and failing ticks still trip --check-health.
    const url = await listen(t, (_req, res) => {
      res.statusCode = 500;
      res.end("boom");
    });
    const scheduler = createCronScheduler(
      { ...configFor(url), healthFile, maxConsecutiveFailures: 2 },
      [route("/internal/cron/sweep-tax")],
      recorder().log,
    );
    scheduler.start();
    try {
      const booted = JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot;
      assert.equal(booted.bootOnly, true);
      assert.equal(checkCronHealthFile({ filePath: healthFile }).ok, true);

      await scheduler.runAll();
      const afterFirstFail = JSON.parse(readFileSync(healthFile, "utf8")) as CronStatusSnapshot;
      assert.equal(afterFirstFail.bootOnly, undefined);
      assert.ok(afterFirstFail.lastTickAt);
      assert.equal(afterFirstFail.consecutiveFailures, 1);
      assert.equal(checkCronHealthFile({ filePath: healthFile }).ok, true);

      await scheduler.runAll();
      const afterSecondFail = await launch(t, ["--check-health", "--health-file", healthFile], {}).closed;
      assert.equal(afterSecondFail.code, 1);
      assert.match(afterSecondFail.stderr, /consecutiveFailures=2\/2/);
      assert.match(afterSecondFail.stderr, /failedJobs=\/internal\/cron\/sweep-tax/);
    } finally {
      await scheduler.stop();
    }
  });
});
