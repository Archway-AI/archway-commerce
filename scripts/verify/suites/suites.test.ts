// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { databaseName } from "../db-lifecycle.ts";
import type { Context } from "../run.ts";
import { stripeTestKeyProblem } from "../safety.ts";
import { SCENARIOS } from "../stripe-sandbox-harness.ts";
import { FAMILIES, specFiles } from "../ui-family.ts";
import { RELEASE, SUITES } from "./index.ts";
import { pgBackupToolsProblem, resolvePgBackupBinary } from "./db.ts";
import { RELEASE_SAFETY_TESTS } from "./money.ts";
import { runnableItems, stripeSandbox } from "./stripe-sandbox.ts";

let port = 5000;
const ctx = (suite: string, over: Partial<Context> = {}): Context => ({
  repo: fileURLToPath(new URL("../../../", import.meta.url)), out: "/tmp/out", runid: "abc12345", suite, env: {}, port: async () => ++port,
  options: { baseRef: "origin/m1/v1", chromium: "/usr/bin/chromium", strictOracle: false },
  db: (part) => ({ name: databaseName(suite, "abc12345", part), url: `postgres://u:p@127.0.0.1/${databaseName(suite, "abc12345", part)}` }),
  ...over,
});

test("every suite plans steps with unique names, each an existing command, and a database step first when it needs Postgres", async () => {
  for (const suite of SUITES) {
    const steps = await suite.plan(ctx(suite.name));
    assert.ok(steps.length > 0, suite.name);
    assert.equal(new Set(steps.map((s) => s.name)).size, steps.length, `${suite.name} has two steps with one name`);
    for (const s of steps) assert.ok(s.command.length > 0 && s.command[0].length > 0, s.name);
    // db checks migration numbering first; ui's families each reset their own database (scripts/verify/ui-family.ts).
    if (suite.needs.includes("database") && !["db", "ui"].includes(suite.name)) assert.match(steps[0].name, /^create and migrate commerce_t_verify_/, suite.name);
  }
});

test("fast sets no database for its unit, CLI, and DB-free MCP tests", async () => {
  const fast = SUITES.find((s) => s.name === "fast")!;
  const steps = await fast.plan(ctx("fast"));
  const unit = steps.find((s) => s.name.startsWith("unit tests without a database"))!;
  assert.ok("DATABASE_URL" in unit.env! && unit.env!.DATABASE_URL === undefined);
  assert.ok(unit.command.includes("scripts/verify/cli.test.ts"), "the CLI's own tests run in fast");
  assert.ok(unit.command.includes("scripts/lib/pg-tools.test.ts"), "pg-tools tests run in fast");

  const cliStep = steps.find((s) => s.name === "CLI package tests (@archway/commerce-cli)")!;
  assert.ok(cliStep, "fast must include CLI package tests");
  assert.equal(cliStep.required, true);
  assert.deepEqual(cliStep.command, ["pnpm", "--filter", "@archway/commerce-cli", "test"]);
  assert.ok("DATABASE_URL" in cliStep.env! && cliStep.env!.DATABASE_URL === undefined);

  const mcpStep = steps.find((s) => s.name.startsWith("MCP package unit tests (@archway-ai/mcp"))!;
  assert.ok(mcpStep, "fast must include DB-free MCP package unit tests");
  assert.equal(mcpStep.required, true);
  assert.ok("DATABASE_URL" in mcpStep.env! && mcpStep.env!.DATABASE_URL === undefined);
  assert.ok(mcpStep.command.includes("packages/mcp/src/tools.test.ts"));
  assert.ok(mcpStep.command.includes("packages/mcp/src/idempotency.test.ts"));
  assert.equal(mcpStep.command.includes("packages/mcp/src/mcp.test.ts"), false, "DB-backed mcp.test.ts must not run with DATABASE_URL unset");
});

test("stripe-sandbox runs all nine L4 items, every one tagging its Stripe objects, and passes the run id as the tag", async () => {
  const env = { STRIPE_SECRET_KEY: "sk_test_FAKE0000000000000000" };
  assert.equal(stripeTestKeyProblem(env), undefined, "a sk_test_ key is accepted");
  const steps = await stripeSandbox.plan({ ...ctx("stripe-sandbox"), env });
  const running = steps.filter((s) => !s.skip && !s.fail && !s.gate);
  assert.equal(running.length, 9);
  assert.equal(steps.filter((s) => s.skip).length, 0, "no silent skips");
  assert.deepEqual(running.map((s) => s.name), runnableItems());
  assert.equal(runnableItems().length, 9);
  for (const s of running) {
    assert.equal(s.env?.ARCHWAY_VALIDATION, "abc12345");
    assert.ok("ARCHWAY_ALLOW_LIVE_STRIPE" in s.env! && s.env!.ARCHWAY_ALLOW_LIVE_STRIPE === undefined);
    assert.deepEqual(s.command.slice(0, 3), ["node", "scripts/verify/stripe-sandbox-harness.ts", "--scenario"]);
    assert.ok((SCENARIOS as readonly string[]).includes(s.command[3]), `${s.command[3]} is a harness scenario`);
    assert.ok(existsSync(join(ctx("stripe-sandbox").repo, s.command[1])), s.command[1]);
  }
  assert.deepEqual(running.map((s) => s.command[3]), [...SCENARIOS]);
});

test("money runs the provider matrix simulation, writes its evidence, and includes all release-safety regression tests", async () => {
  assert.ok(RELEASE.parts.includes("money"));
  const money = SUITES.find((s) => s.name === "money")!;
  const steps = await money.plan(ctx("money"));
  const step = steps.find((s) => s.name.startsWith("provider matrix simulation"))!;
  assert.deepEqual(step.command, ["node", "scripts/verify/stripe-sandbox-harness.ts", "--simulate", "--require-postgres", "--out", "/tmp/out/provider-matrix.json"]);
  assert.ok(step.kind === "run" && step.expect instanceof RegExp);
  assert.equal(step.expect.test("22/22 scenarios passed (0 missing, 3 postgres-backed, backing postgres+in-process)"), true);
  assert.equal(step.expect.test("21/21 scenarios passed (0 missing, 0 postgres-backed, backing in-process)"), false);
  assert.ok(!step.skip && !step.fail);

  const testsStep = steps.find((s) => s.name === "money, order, refund, return and subscription tests")!;
  assert.ok(testsStep);
  assert.ok(testsStep.env?.DATABASE_URL, "money release-safety tests must run with DATABASE_URL set");
  const required = [
    "src/checkout/checkout.test.ts",
    "src/checkout/store-credit.test.ts",
    "src/checkout/braintree-3ds.test.ts",
    "src/shop/payments-usable.test.ts",
    "src/shop/payments-admin.test.ts",
    "src/payments/paypal-async-refund.test.ts",
    "src/payments/reconciliation-api.test.ts",
    "src/tax/variant-taxable.test.ts",
    "src/tax/stripe-amount-bounds.test.ts",
    "src/reports/tax-liability.test.ts",
    "scripts/verify/stripe-sandbox-harness.test.ts",
  ];
  assert.deepEqual([...RELEASE_SAFETY_TESTS], required);
  for (const file of required) {
    assert.ok(testsStep.command.includes(file), `money suite must include ${file}`);
    assert.ok(existsSync(join(ctx("money").repo, file)), `${file} must exist`);
  }
  assert.equal(steps.filter((s) => s.fail).length, 0);
});

test("contract runs public reference conformance and enforces --require-oracle under --strict-oracle, ARCHWAY_RELEASE_QUALIFICATION=1, or ARCHWAY_ORACLE_DIR", async () => {
  assert.ok(RELEASE.parts.includes("contract"));
  const contract = SUITES.find((s) => s.name === "contract")!;

  for (const normalCtx of [
    ctx("contract"),
    ctx("contract", { env: { ARCHWAY_RELEASE_QUALIFICATION: "0" } }),
  ]) {
    const normalSteps = await contract.plan(normalCtx);
    const refStep = normalSteps.find((s) => s.command.includes("conformance/reference/run.ts"));
    assert.ok(refStep, "contract must include conformance/reference/run.ts");
    for (const s of normalSteps.filter((st) => st.command.includes("conformance/run.ts"))) {
      assert.ok(s.command.includes("--manifest"), `${s.name} must emit a deterministic conformance manifest`);
      assert.equal(s.command.includes("--require-complete-corpus"), false, `${s.name} should not require complete corpus by default`);
    }
    for (const s of normalSteps.filter((st) => st.command.includes("conformance/run.ts") || st.command.includes("conformance/events/run.ts"))) {
      assert.equal(s.command.includes("--require-oracle"), false, `${s.name} should not require oracle by default`);
    }
  }

  for (const strictCtx of [
    ctx("contract", { env: { ARCHWAY_ORACLE_DIR: "/tmp/oracle" } }),
    ctx("contract", { env: { ARCHWAY_RELEASE_QUALIFICATION: "1" } }),
    ctx("contract", { env: { CONFORMANCE_REQUIRE_COMPLETE: "1" } }),
    ctx("contract", { options: { baseRef: "v0.1.0-beta.9", chromium: "/usr/bin/chromium", strictOracle: true } }),
  ]) {
    const strictSteps = await contract.plan(strictCtx);
    const oracleRunners = strictSteps.filter((st) => st.command.includes("conformance/run.ts") || st.command.includes("conformance/events/run.ts"));
    assert.equal(oracleRunners.length, 3, "two storefront shops plus events");
    for (const s of oracleRunners) {
      assert.ok(s.command.includes("--require-oracle"), `${s.name} must pass --require-oracle`);
      assert.ok(s.kind === "run" && s.expect instanceof RegExp, `${s.name} must assert PASS output`);
    }
    const expectsComplete = strictCtx.options.strictOracle === true
      || strictCtx.env.ARCHWAY_RELEASE_QUALIFICATION === "1"
      || strictCtx.env.CONFORMANCE_REQUIRE_COMPLETE === "1";
    for (const s of strictSteps.filter((st) => st.command.includes("conformance/run.ts"))) {
      assert.equal(s.command.includes("--require-complete-corpus"), expectsComplete, `${s.name} complete-corpus flag mismatch`);
    }
  }
});

test("db suite plans populated upgrade, pg_dump/pg_restore, and MCP integration tests and detects missing backup binaries cleanly", async () => {
  const dbSuite = SUITES.find((s) => s.name === "db")!;
  const steps = await dbSuite.plan(ctx("db"));
  const upgradeStep = steps.find((s) => s.name === "populated upgrade, pg_dump/pg_restore, tenant RLS and invariants");
  assert.ok(upgradeStep, "db suite must include populated upgrade + backup-restore step");
  assert.ok(upgradeStep.command.includes("--run-upgrade-restore"));
  const mcpDbStep = steps.find((s) => s.name === "MCP integration tests (@archway-ai/mcp)");
  assert.ok(mcpDbStep, "db suite must include DB-backed MCP integration tests");
  assert.equal(mcpDbStep.required, true);
  assert.deepEqual(mcpDbStep.command, ["node", "--test", "packages/mcp/src/mcp.test.ts"]);
  assert.ok(mcpDbStep.env?.DATABASE_URL, "MCP integration tests must run with DATABASE_URL set");
  assert.equal(pgBackupToolsProblem(() => ({ ok: true })), undefined);
  assert.match(pgBackupToolsProblem((cmd) => ({ ok: !cmd.endsWith("pg_restore") })) ?? "", /pg_restore not found in PATH/);
  assert.match(pgBackupToolsProblem(() => ({ ok: false })) ?? "", /pg_dump and pg_restore not found in PATH/);
  assert.equal(
    resolvePgBackupBinary("pg_dump", 18, (cmd) => (
      cmd === "pg_dump"
        ? { ok: true, stdout: "pg_dump (PostgreSQL) 17.5\n" }
        : cmd === "/opt/homebrew/opt/postgresql@18/bin/pg_dump"
          ? { ok: true, stdout: "pg_dump (PostgreSQL) 18.7\n" }
          : { ok: false }
    )),
    "/opt/homebrew/opt/postgresql@18/bin/pg_dump",
  );
});

test("the ui families are main, setx, set2, ful and inv, and each spec file belongs to exactly one", () => {
  assert.deepEqual(FAMILIES.map((f) => f.name), ["main", "setx", "set2", "ful", "inv"]);
  const all = specFiles();
  const owners = all.map((spec) => FAMILIES.filter((f) => f.specs(all).includes(spec)).map((f) => f.name));
  owners.forEach((o, i) => assert.equal(o.length, 1, `${all[i]}: ${o.join(", ")}`));
});
