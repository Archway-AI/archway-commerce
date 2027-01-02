// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { databaseName } from "./db-lifecycle.ts";
import { liveKeyRefusal, makeRunId, parseCli, tryResolveDefaultBase, UsageError } from "./cli.ts";
import { SUITE_NAMES } from "./suites/index.ts";

const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));
const FAKE_LIVE = "sk_live_FAKE0000000000000000";
const FAKE_RESTRICTED = "rk_live_FAKE0000000000000000";

test("parses a suite and its options", () => {
  assert.deepEqual(parseCli(["db", "--out", "/tmp/x", "--keep-db", "--only", "invariants", "--base-ref", "HEAD~1"], {}), {
    kind: "run", suite: "db", out: "/tmp/x", dryRun: false, keepDb: true, only: "invariants", verbose: false, baseRef: "HEAD~1", chromium: "/usr/bin/chromium", strictOracle: false,
  });
  const viaBaseFlag = parseCli(["fast", "--base", "v0.1.0-beta.8"], {});
  assert.equal(viaBaseFlag.kind === "run" && viaBaseFlag.baseRef, "v0.1.0-beta.8");
  const viaEnv = parseCli(["fast"], { VERIFY_BASE: "v0.1.0-beta.9" });
  assert.equal(viaEnv.kind === "run" && viaEnv.baseRef, "v0.1.0-beta.9");
  const run = parseCli(["ui", "--dry-run", "--strict-oracle"], { CHROMIUM_PATH: "/opt/chromium" });
  assert.equal(run.kind === "run" && run.dryRun, true);
  assert.equal(run.kind === "run" && run.strictOracle, true);
  assert.equal(run.kind === "run" && run.chromium, "/opt/chromium");
  const expectedBase = tryResolveDefaultBase(fileURLToPath(new URL("../../", import.meta.url)));
  assert.equal(run.kind === "run" && run.baseRef, expectedBase.ok ? expectedBase.ref : "");
  assert.notEqual(run.kind === "run" && run.baseRef, "origin/m1/v1");
});

test("knows --list, --help and every suite", () => {
  assert.deepEqual(parseCli(["--list"]), { kind: "list" });
  assert.deepEqual(parseCli(["-h"]), { kind: "help" });
  assert.deepEqual(SUITE_NAMES, ["fast", "money", "contract", "ui", "db", "stripe-sandbox", "chaos", "release"]);
  for (const suite of SUITE_NAMES) assert.equal(parseCli([suite]).kind, "run");
});

test("refuses what it does not know", () => {
  for (const argv of [[], ["nope"], ["fast", "db"], ["--list", "fast"], ["fast", "--frobnicate"], ["fast", "--only", " "], ["fast", "--out"], ["fast", "--base", " "], ["fast", "--base", "a", "--base-ref", "b"]]) {
    assert.throws(() => parseCli(argv), UsageError, JSON.stringify(argv));
  }
});

test("a live Stripe key anywhere in the environment is refused by NAME, and its value is never in the message", () => {
  assert.equal(liveKeyRefusal({ STRIPE_SECRET_KEY: "sk_test_123", PATH: "/bin" }), undefined);
  const message = liveKeyRefusal({ OTHER: FAKE_RESTRICTED, STRIPE_SECRET_KEY: FAKE_LIVE, PATH: "/bin" })!;
  assert.match(message, /OTHER, STRIPE_SECRET_KEY/);
  assert.ok(!message.includes("FAKE0000"), message);
});

test("the CLI exits 2 on a live key, for every suite and for --list, without echoing the value", () => {
  for (const argv of [["fast"], ["release", "--dry-run"], ["stripe-sandbox", "--dry-run"], ["--list"]]) {
    const run = spawnSync(process.execPath, [CLI, ...argv], { env: { PATH: process.env.PATH, SOME_KEY: FAKE_LIVE }, encoding: "utf8" });
    assert.equal(run.status, 2, `${argv.join(" ")}: ${run.stderr}`);
    assert.match(run.stderr, /SOME_KEY/);
    assert.ok(!(run.stdout + run.stderr).includes("FAKE0000"));
  }
});

test("--list and the dry run of every suite exit 0 with no database, browser or key", () => {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, CHROMIUM_PATH: "/nonexistent/chromium" };
  const list = spawnSync(process.execPath, [CLI, "--list"], { env, encoding: "utf8" });
  assert.equal(list.status, 0, list.stderr);
  for (const suite of ["fast", "money", "contract", "ui", "db", "stripe-sandbox"]) assert.match(list.stdout, new RegExp(`^${suite}\\n  runs: `, "m"));
  for (const suite of ["ui", "stripe-sandbox", "release"]) {
    const run = spawnSync(process.execPath, [CLI, suite, "--dry-run"], { env, encoding: "utf8" });
    assert.equal(run.status, 0, `${suite}: ${run.stderr}`);
    assert.match(run.stdout, /--dry-run \(run id [a-z0-9]{8}; nothing is created/);
    assert.match(run.stdout, /a real run here would SKIP this suite/);
  }
});

test("run ids keep every database name under Postgres's 63 characters, with room for the test runner's suffix", () => {
  const runid = makeRunId();
  assert.match(runid, /^[a-z0-9]{8}$/);
  // A test database is <DATABASE_URL name>_<tag>_<pid> (src/checkout/test-support.ts), a pid at most 7 digits. money and db run scripts/test.ts,
  // whose longest tag is 22 characters; contract makes one, conformance/admin-graphql's "agql_contract".
  for (const [suite, tag] of [["money", 22], ["db", 22], ["contract", "agql_contract".length]] as const) {
    assert.ok(databaseName(suite, runid).length + 1 + tag + 1 + 7 <= 63, suite);
  }
  for (const part of ["main", "setx", "set2", "ful", "inv"]) assert.ok(databaseName("ui", runid, part).length <= 63);
  assert.ok(databaseName("stripe-sandbox", runid).length <= 63);
});
