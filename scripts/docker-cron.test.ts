import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { createCronScheduler, isDue, parseCronRoutes, parseCronSchedule, readCronConfig, type CronLog } from "./docker-cron.ts";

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
