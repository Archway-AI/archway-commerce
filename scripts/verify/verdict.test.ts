// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildVerdict } from "./cli.ts";
import { commandLine } from "./run.ts";
import { exitCodeOf, overallOf, renderReport, type StepResult } from "./verdict.ts";

const step = (status: StepResult["status"], extra: Partial<StepResult> = {}): StepResult =>
  ({ suite: "db", name: `step ${status}`, command: "node x.ts", exitCode: status === "skipped" ? null : status === "pass" ? 0 : 1, durationMs: 1500, status, required: true, ...extra });

test("overall: fail beats incomplete beats pass; an optional skip does not count; no steps is incomplete", () => {
  assert.equal(overallOf([step("pass"), step("pass")]), "pass");
  assert.equal(overallOf([step("pass"), step("skipped", { required: false })]), "pass");
  assert.equal(overallOf([step("pass"), step("skipped")]), "incomplete");
  assert.equal(overallOf([step("skipped"), step("fail")]), "fail");
  assert.equal(overallOf([]), "incomplete");
  assert.equal(exitCodeOf("pass"), 0);
  assert.equal(exitCodeOf("incomplete"), 1);
  assert.equal(exitCodeOf("fail"), 1);
});

test("VERDICT.json has the agreed shape", () => {
  const verdict = buildVerdict({
    suite: "release", runid: "abc12345", startedAt: "2026-12-10T00:00:00.000Z", finishedAt: "2026-12-10T00:01:00.000Z", git: { sha: "a4700f1a", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: ["commerce_t_verify_db_abc12345"], dropped: ["commerce_t_verify_db_abc12345"], kept: false },
    steps: [step("pass"), step("skipped", { suite: "ui", name: "ui suite", reason: "cannot run here: no Chromium" })],
  });
  assert.deepEqual(Object.keys(verdict), ["schema", "suite", "runid", "startedAt", "finishedAt", "git", "node", "postgres", "databases", "steps", "overall", "exitCode"]);
  assert.equal(verdict.overall, "incomplete");
  assert.equal(verdict.exitCode, 1);
  for (const s of verdict.steps) for (const key of ["suite", "name", "command", "exitCode", "durationMs", "status", "required"]) assert.ok(key in s, key);
  assert.equal(JSON.parse(JSON.stringify(verdict)).steps[1].reason, "cannot run here: no Chromium");
});

test("REPORT.md shows the failing step's tail, how to rerun, and no secret", () => {
  const failing = step("fail", { name: "invariants", log: "logs/03-db-invariants.log", command: "DATABASE_URL=postgres://postgres:dev@127.0.0.1:5432/x node scripts/check-invariants.ts" });
  const verdict = buildVerdict({
    suite: "db", runid: "abc12345", startedAt: "s", finishedAt: "f", git: { sha: "a4700f1a", dirty: true }, node: "26", postgres: null,
    databases: { created: [], dropped: [], kept: true }, steps: [step("pass"), failing],
  });
  const report = renderReport(verdict, new Map([["logs/03-db-invariants.log", "on_hand_equals_ledger ...\nkey sk_live_FAKE0000000000000000\n1 violation(s)"]]));
  assert.match(report, /^# pnpm verify db: FAIL/);
  assert.match(report, /## Failing steps[\s\S]*### db: invariants[\s\S]*1 violation\(s\)/);
  assert.match(report, /pnpm verify db --only "invariants"/);
  assert.match(report, /KEPT \(--keep-db\)/);
  assert.ok(!report.includes("FAKE0000") && !report.includes(":dev@"), report);
});

test("a step's command line hides values of secret-named variables and URL passwords", () => {
  const line = commandLine({ kind: "run", name: "x", command: ["node", "a b.ts"], env: { ARCHWAY_CUSTOMER_SECRET: "s3cr3t-value", DATABASE_URL: "postgres://u:pw@127.0.0.1/x", GONE: undefined } });
  assert.equal(line, "ARCHWAY_CUSTOMER_SECRET=[redacted] DATABASE_URL=postgres://u:[redacted]@127.0.0.1/x GONE= node 'a b.ts'");
});
