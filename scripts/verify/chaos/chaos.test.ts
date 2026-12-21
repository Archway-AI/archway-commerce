// The chaos harness without Toxiproxy, an engine or a database: the scenario registry and its suite plan, the CLI flag, the verdict mapping of
// "could not run", the loopback-only guard and the refusal of a non-local database. The scenarios themselves are the integration part.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseCli, toxiproxyProblem, UsageError, type CommandRunner } from "../cli.ts";
import { databaseName } from "../db-lifecycle.ts";
import { stepOutcome, type Context, type RunStep } from "../run.ts";
import { CANNOT_RUN_EXIT, chaos } from "../suites/chaos.ts";
import { overallOf } from "../verdict.ts";
import { assertLocalDatabase } from "./fixture.ts";
import { isLoopbackHost, loopbackAddress, proxySpec, redirectOptions } from "./guard.ts";
import { SCENARIOS, scenarioIds } from "./scenarios.ts";
import { errorVerdict, EXIT, isolationCheck, isolationLimit, noDoubleCharge, scenarioVerdict, SetupError } from "./verdict.ts";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const ctx: Context = {
  repo: REPO, out: "/tmp/out", runid: "abc12345", suite: "chaos", env: {}, port: async () => 5000, options: { baseRef: "origin/m1/v1", chromium: "/usr/bin/chromium" },
  db: (part) => ({ name: databaseName("chaos", "abc12345", part), url: `postgres://u:p@127.0.0.1/${databaseName("chaos", "abc12345", part)}` }),
};

test("the registry covers the three families with unique ids and a budget each", () => {
  assert.equal(new Set(scenarioIds()).size, SCENARIOS.length);
  assert.deepEqual([...new Set(SCENARIOS.map((s) => s.family))].sort(), ["postgres", "stripe", "webhooks"]);
  for (const s of SCENARIOS) assert.ok(s.budgetMs > 0 && s.budgetMs <= 300_000 && s.summary.length > 10, s.id);
});

test("the chaos plan migrates its database first, then runs one bounded step per scenario that maps 'could not run' to skipped", async () => {
  const steps = await chaos.plan(ctx);
  assert.match(steps[0].name, /^create and migrate commerce_t_verify_chaos_/);
  const runs = steps.slice(1) as RunStep[];
  assert.deepEqual(runs.map((s) => s.name), scenarioIds().map((id) => `scenario ${id}`));
  for (const s of runs) {
    assert.equal(s.skipExitCode, CANNOT_RUN_EXIT);
    assert.ok(s.timeoutMs && s.timeoutMs > 0);
    assert.equal(s.env?.DATABASE_URL, ctx.db().url);
  }
});

test("--scenario selects one scenario step of the chaos suite and refuses anything else", () => {
  const cmd = parseCli(["chaos", "--scenario", "pg-cold-start"]);
  assert.equal(cmd.kind === "run" && cmd.only, "scenario pg-cold-start");
  assert.throws(() => parseCli(["chaos", "--scenario", "nope"]), UsageError);
  assert.throws(() => parseCli(["db", "--scenario", "pg-cold-start"]), UsageError);
  assert.throws(() => parseCli(["chaos", "--scenario", "pg-cold-start", "--only", "x"]), UsageError);
});

test("a scenario that could not run is skipped, which makes the run incomplete, never a pass", () => {
  const step: RunStep = { kind: "run", name: "scenario x", command: ["node"], skipExitCode: CANNOT_RUN_EXIT };
  const cannot = stepOutcome(step, { exitCode: CANNOT_RUN_EXIT, status: "fail" });
  assert.equal(cannot.status, "skipped");
  assert.equal(stepOutcome(step, { exitCode: 1, status: "fail" }).status, "fail");
  assert.equal(stepOutcome(step, { exitCode: 0, status: "pass" }).status, "pass");
  // A timeout keeps its failure even if the killed process happened to exit 3.
  assert.equal(stepOutcome(step, { exitCode: CANNOT_RUN_EXIT, status: "fail", reason: "timed out after 60 s" }).status, "fail");
  const result = { suite: "chaos", name: "scenario x", command: "", durationMs: 0, required: true, ...cannot };
  assert.equal(overallOf([result]), "incomplete");
});

test("only loopback addresses may be listened on or proxied", () => {
  for (const ok of ["127.0.0.1", "127.3.4.5", "::1", "[::1]", "localhost"]) assert.ok(isLoopbackHost(ok), ok);
  for (const bad of ["0.0.0.0", "::", "10.0.0.1", "192.168.1.2", "api.stripe.com", "127.0.0.1.evil.com", "", undefined]) assert.ok(!isLoopbackHost(bad), String(bad));
  assert.equal(loopbackAddress("127.0.0.1:8474"), "127.0.0.1:8474");
  assert.throws(() => loopbackAddress("0.0.0.0:8474"));
  assert.throws(() => loopbackAddress("db.example.com:5432"));
  assert.throws(() => loopbackAddress("127.0.0.1:0"));
});

test("the harness refuses a database that is not a commerce_t_ database on a loopback server", () => {
  assert.equal(assertLocalDatabase("postgres://u:p@127.0.0.1:5432/commerce_t_chaos1_1"), "commerce_t_chaos1_1");
  assert.throws(() => assertLocalDatabase(undefined));
  assert.throws(() => assertLocalDatabase("postgres://u:p@ep-cool-1.neon.tech/commerce_t_x"));
  assert.throws(() => assertLocalDatabase("postgres://u:p@127.0.0.1:5432/commerce"));
  assert.throws(() => assertLocalDatabase("postgres://u:p@10.1.2.3:5432/commerce_t_x"));
});

test("the scenario runner refuses a non-local database before it starts anything, and says it could not run", async () => {
  const run = (args: string[], env: Record<string, string>) => new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(process.execPath, ["scripts/verify/chaos/run.ts", ...args], { cwd: REPO, env: { PATH: process.env.PATH ?? "", ...env } });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.on("close", (code) => resolve({ code, out }));
  });
  const out = mkdtempSync(join(tmpdir(), "chaos-unit-"));
  const r = await run(["pg-cold-start", "--out", out, "--toxiproxy", "/nonexistent/toxiproxy-server"], { DATABASE_URL: "postgres://u:p@db.example.com:5432/commerce_t_x" });
  rmSync(out, { recursive: true, force: true });
  assert.equal(r.code, CANNOT_RUN_EXIT, r.out);
  assert.match(r.out, /CANNOT RUN chaos refuses this database/);
  assert.doesNotMatch(r.out, /u:p@/);
});

test("the Stripe redirect refuses to load without a loopback target", async () => {
  const r = await new Promise<{ code: number | null; out: string }>((resolve) => {
    const child = spawn(process.execPath, ["--import", "./scripts/verify/chaos/stripe-redirect.ts", "-e", "0"], { cwd: REPO, env: { PATH: process.env.PATH ?? "", CHAOS_STRIPE_TARGET: "api.stripe.com:443" } });
    let out = "";
    child.stderr.on("data", (d) => { out += d; });
    child.on("close", (code) => resolve({ code, out }));
  });
  assert.notEqual(r.code, 0);
  assert.match(r.out, /CHAOS_STRIPE_TARGET must be <loopback host>:<port>/);
});

test("a Toxiproxy proxy is refused unless both its listener and its upstream are loopback", () => {
  assert.deepEqual(proxySpec("p", "127.0.0.1:1000", "127.0.0.1:5432"), { name: "p", listen: "127.0.0.1:1000", upstream: "127.0.0.1:5432", enabled: true });
  assert.throws(() => proxySpec("p", "127.0.0.1:1000", "db.example.com:5432"), /not a loopback/);
  assert.throws(() => proxySpec("p", "127.0.0.1:1000", "10.0.0.5:5432"), /not a loopback/);
  assert.throws(() => proxySpec("p", "0.0.0.0:1000", "127.0.0.1:5432"), /not a loopback/);
});

test("the Stripe redirect sends only *.stripe.com to the loopback target, keeps Stripe's name and always verifies the stand-in's certificate", () => {
  const out = redirectOptions({ host: "api.stripe.com", port: 443, rejectUnauthorized: false }, "127.0.0.1:4100", "CA-PEM")!;
  assert.equal(out.host, "127.0.0.1");
  assert.equal(out.port, 4100);
  assert.equal(out.servername, "api.stripe.com");
  assert.equal(out.ca, "CA-PEM");
  assert.equal(out.rejectUnauthorized, true, "a caller's rejectUnauthorized:false must not survive the redirect");
  assert.equal(redirectOptions({ servername: "files.stripe.com", host: "1.2.3.4" }, "127.0.0.1:4100", "CA")!.host, "127.0.0.1");
  assert.equal(redirectOptions({ host: "example.com", port: 443 }, "127.0.0.1:4100", "CA"), null);
  assert.equal(redirectOptions({ host: "notstripe.com" }, "127.0.0.1:4100", "CA"), null);
  assert.throws(() => redirectOptions({ host: "api.stripe.com" }, "api.stripe.com:443", "CA"), /not a loopback/);
});

test("fetch-toxiproxy.sh refuses a cached binary whose sha256 does not match, and keeps one that does", { skip: process.platform !== "linux" || process.arch !== "x64" ? "the pin is linux-amd64 only" : false }, () => {
  const cache = mkdtempSync(join(tmpdir(), "chaos-toxi-"));
  const bin = join(cache, "2.13.0", "toxiproxy-server");
  const script = join(REPO, "scripts/verify/chaos/fetch-toxiproxy.sh");
  try {
    mkdirSync(join(cache, "2.13.0"), { recursive: true });
    writeFileSync(bin, "#!/bin/sh\necho not toxiproxy\n", { mode: 0o755 });
    const bad = spawnSync("sh", [script, "--offline", "--dir", cache], { encoding: "utf8" });
    assert.notEqual(bad.status, 0, "a tampered binary must be refused");
    assert.match(bad.stderr, /does not match the pinned sha256/);
    assert.ok(!existsSync(bin), "the tampered binary is removed, so it is never run");
    const missing = spawnSync("sh", [script, "--offline", "--dir", cache], { encoding: "utf8" });
    assert.notEqual(missing.status, 0);
    const real = join(REPO, ".cache/toxiproxy/2.13.0/toxiproxy-server");
    if (existsSync(real)) {
      copyFileSync(real, bin);
      const good = spawnSync("sh", [script, "--offline", "--dir", cache], { encoding: "utf8" });
      assert.equal(good.status, 0, good.stderr);
      assert.equal(good.stdout.trim(), bin);
    }
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
});

const ok = (name: string) => ({ name, ok: true, detail: "" });
const fired = { fired: true, detail: "first answer 503" };

test("a scenario verdict: failed checks FAIL with exit 1, no checks is not a pass, an unwitnessed fault is incomplete (exit 3)", () => {
  assert.deepEqual(scenarioVerdict([ok("a"), ok("b")], fired).exit, EXIT.pass);
  const failed = scenarioVerdict([ok("a"), { name: "b", ok: false, detail: "x" }], fired);
  assert.equal(failed.status, "fail");
  assert.equal(failed.exit, 1);
  assert.equal(scenarioVerdict([{ name: "b", ok: false, detail: "x" }], { fired: false, detail: "" }).exit, 1, "a finding wins over a missing witness");
  assert.equal(scenarioVerdict([], fired).status, "fail");
  assert.notEqual(scenarioVerdict([], fired).exit, EXIT.pass);
  const unwitnessed = scenarioVerdict([ok("a")], { fired: false, detail: "first answer 200 in 40 ms" });
  assert.equal(unwitnessed.status, "cannot-run");
  assert.equal(unwitnessed.exit, CANNOT_RUN_EXIT);
  assert.equal(EXIT.cannotRun, CANNOT_RUN_EXIT);
});

test("an error before the fault is 'could not run'; an error while the fault is in place is a finding", () => {
  assert.deepEqual(errorVerdict(new SetupError("seed failed")).exit, CANNOT_RUN_EXIT);
  const during = errorVerdict(new Error("engine answered garbage"));
  assert.equal(during.status, "fail");
  assert.equal(during.exit, 1);
});

test("no double charge counts succeeded PaymentIntents per checkout, whatever their attempt or key", () => {
  const pi = (checkout: string, attempt: string, status = "succeeded") => ({ status, metadata: { checkout_id: checkout, attempt_id: attempt } });
  assert.equal(noDoubleCharge([]).ok, true);
  assert.equal(noDoubleCharge([pi("c1", "a1")]).ok, true);
  assert.equal(noDoubleCharge([pi("c1", "a1"), pi("c2", "a2")]).ok, true);
  assert.equal(noDoubleCharge([pi("c1", "a1"), pi("c1", "a1", "canceled")]).ok, true);
  assert.equal(noDoubleCharge([pi("c1", "a1"), pi("c1", "a1")]).ok, false, "two charges under one attempt");
  assert.equal(noDoubleCharge([pi("c1", "a1"), pi("c1", "a2")]).ok, false, "two charges under two attempts of one checkout");
});

test("the isolation check holds B to 3x its baseline with a 1 s floor, and fails on missing or late deliveries", () => {
  assert.equal(isolationLimit(221), 1221);
  assert.equal(isolationLimit(2000), 6000);
  const base = { received: 3, latencyMs: 221 };
  assert.equal(isolationCheck(3, base, { received: 3, latencyMs: 300 }).ok, true);
  assert.equal(isolationCheck(3, base, { received: 3, latencyMs: 1221 }).ok, true);
  assert.equal(isolationCheck(3, base, { received: 3, latencyMs: 5229 }).ok, false, "the round-1 measurement must fail");
  assert.equal(isolationCheck(3, base, { received: 2, latencyMs: 100 }).ok, false);
  assert.equal(isolationCheck(3, base, { received: 3, latencyMs: null }).ok, false);
  assert.equal(isolationCheck(3, { received: 3, latencyMs: null }, { received: 3, latencyMs: 10 }).ok, false);
  assert.equal(isolationCheck(3, { received: 1, latencyMs: 50 }, { received: 3, latencyMs: 10 }).ok, false);
});

test("the scenario runner refuses a live Stripe key in its environment, as the CLI does, without echoing it", () => {
  const live = ["sk", "live", "x".repeat(24)].join("_");
  const r = spawnSync(process.execPath, ["scripts/verify/chaos/run.ts", "pg-cold-start", "--out", tmpdir(), "--toxiproxy", "/x"], { cwd: REPO, env: { PATH: process.env.PATH ?? "", SOME_KEY: live }, encoding: "utf8" });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /SOME_KEY/);
  assert.doesNotMatch(r.stdout + r.stderr, new RegExp(live));
});

test("the CLI runs the re-hashing fetch script before every chaos run, also when a binary is already cached", () => {
  const repo = mkdtempSync(join(tmpdir(), "chaos-cli-"));
  try {
    mkdirSync(join(repo, ".cache/toxiproxy/2.13.0"), { recursive: true });
    writeFileSync(join(repo, ".cache/toxiproxy/2.13.0/toxiproxy-server"), "cached, maybe tampered", { mode: 0o755 });
    const calls: string[][] = [];
    const record: CommandRunner = (command, args) => { calls.push([command, ...args]); };
    const script = join(repo, "scripts/verify/chaos/fetch-toxiproxy.sh");
    assert.equal(toxiproxyProblem(false, record, repo), undefined);
    assert.ok(calls.some((c) => c[0] === "sh" && c[1] === script && c.length === 2), `a real run must call the fetch script without --offline: ${JSON.stringify(calls)}`);
    const shAt = calls.findIndex((c) => c[0] === "sh");
    const binAt = calls.findIndex((c) => c[0].endsWith("toxiproxy-server"));
    assert.ok(shAt !== -1 && shAt < binAt, "the hash check runs before the binary is ever started");
    calls.length = 0;
    toxiproxyProblem(true, record, repo);
    assert.ok(calls.some((c) => c[0] === "sh" && c[1] === script && c[2] === "--offline"), "a dry run checks with --offline");
    const refusing: CommandRunner = (command) => { if (command === "sh") throw Object.assign(new Error("exit 1"), { stderr: Buffer.from("does not match the pinned sha256") }); };
    assert.match(toxiproxyProblem(false, refusing, repo) ?? "", /cannot run here: does not match the pinned sha256/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
