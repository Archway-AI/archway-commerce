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
import { SUITES } from "./index.ts";
import { runnableItems, stripeSandbox } from "./stripe-sandbox.ts";

let port = 5000;
const ctx = (suite: string): Context => ({
  repo: fileURLToPath(new URL("../../../", import.meta.url)), out: "/tmp/out", runid: "abc12345", suite, env: {}, port: async () => ++port,
  options: { baseRef: "origin/m1/v1", chromium: "/usr/bin/chromium" },
  db: (part) => ({ name: databaseName(suite, "abc12345", part), url: `postgres://u:p@127.0.0.1/${databaseName(suite, "abc12345", part)}` }),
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

test("fast sets no database for its unit tests", async () => {
  const fast = SUITES.find((s) => s.name === "fast")!;
  const unit = (await fast.plan(ctx("fast"))).find((s) => s.name.startsWith("unit tests without a database"))!;
  assert.ok("DATABASE_URL" in unit.env! && unit.env!.DATABASE_URL === undefined);
  assert.ok(unit.command.includes("scripts/verify/cli.test.ts"), "the CLI's own tests run in fast");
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

test("money runs the provider matrix simulation and writes its evidence under the run's output folder", async () => {
  const money = SUITES.find((s) => s.name === "money")!;
  const step = (await money.plan(ctx("money"))).find((s) => s.name.startsWith("provider matrix simulation"))!;
  assert.deepEqual(step.command, ["node", "scripts/verify/stripe-sandbox-harness.ts", "--simulate", "--out", "/tmp/out/provider-matrix.json"]);
  assert.ok(!step.skip && !step.fail);
});

test("the ui families are main, setx, set2, ful and inv, and each spec file belongs to exactly one", () => {
  assert.deepEqual(FAMILIES.map((f) => f.name), ["main", "setx", "set2", "ful", "inv"]);
  const all = specFiles();
  const owners = all.map((spec) => FAMILIES.filter((f) => f.specs(all).includes(spec)).map((f) => f.name));
  owners.forEach((o, i) => assert.equal(o.length, 1, `${all[i]}: ${o.join(", ")}`));
});
