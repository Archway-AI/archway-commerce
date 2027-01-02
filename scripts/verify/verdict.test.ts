// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildVerdict } from "./cli.ts";
import { commandLine } from "./run.ts";
import {
  attachNestedTests,
  exitCodeOf,
  overallOf,
  parsePlaywrightSummary,
  renderReport,
  type StepResult,
} from "./verdict.ts";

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

test("parsePlaywrightSummary extracts passed, skipped, failed, and auxiliary counts from Playwright log tails", () => {
  assert.deepEqual(
    parsePlaywrightSummary([
      "  ✓  339 tests/e2e/redirects.spec.ts:203:1 › csv import (1.1s)",
      "",
      "  Slow test file: tests/e2e/adminparity5-platform.spec.ts (6.2m)",
      "  Consider running tests from slow files in parallel. See: https://playwright.dev/docs/test-parallel",
      "  3 skipped",
      "  336 passed (20.6m)",
    ].join("\n")),
    { passed: 336, skipped: 3, failed: 0 },
  );

  assert.deepEqual(
    parsePlaywrightSummary("  ✓  114 tests/e2e/settings-nav.spec.ts:351:1 › 404 (1.0s)\n\n  114 passed (4.6m)\n"),
    { passed: 114, skipped: 0, failed: 0 },
  );

  assert.deepEqual(
    parsePlaywrightSummary([
      "\u001b[31m  2 failed\u001b[39m",
      "\u001b[31m    [chromium] › tests/e2e/a.spec.ts:10:5 › first failure\u001b[39m",
      "\u001b[31m    [chromium] › tests/e2e/b.spec.ts:20:5 › second failure\u001b[39m",
      "\u001b[33m  1 flaky\u001b[39m",
      "\u001b[33m    [chromium] › tests/e2e/c.spec.ts:30:5 › retried test\u001b[39m",
      "\u001b[33m  4 skipped\u001b[39m",
      "\u001b[33m  1 did not run\u001b[39m",
      "\u001b[32m  19 passed\u001b[39m\u001b[2m (1.4m)\u001b[22m",
      "",
      "ELIFECYCLE Command failed with exit code 1.",
    ].join("\n")),
    { passed: 19, skipped: 4, failed: 2, flaky: 1, didNotRun: 1 },
  );

  assert.equal(
    parsePlaywrightSummary(" Test Files  208 passed (208)\n      Tests  2142 passed (2142)\n   Duration  23.20s\n"),
    undefined,
  );
  assert.equal(parsePlaywrightSummary(""), undefined);
});

test("VERDICT.json and REPORT.md surface nested Playwright counts and highlight browser skips", () => {
  const logs = new Map<string, string>([
    ["logs/03-ui-admin-unit-tests.log", " Test Files  208 passed (208)\n      Tests  2142 passed (2142)\n"],
    ["logs/04-ui-family-main.log", "\n  3 skipped\n  336 passed (20.6m)\n"],
    ["logs/05-ui-family-setx.log", "\n  114 passed (4.6m)\n"],
  ]);
  const rawSteps: StepResult[] = [
    step("pass", { suite: "ui", name: "admin unit tests", log: "logs/03-ui-admin-unit-tests.log" }),
    step("pass", { suite: "ui", name: "family main", log: "logs/04-ui-family-main.log" }),
    step("pass", { suite: "ui", name: "family setx", log: "logs/05-ui-family-setx.log" }),
  ];
  const steps = attachNestedTests(rawSteps, (log) => logs.get(log) ?? "");
  assert.equal(steps[0].nestedTests, undefined, "vitest step must not be parsed as Playwright");
  assert.deepEqual(steps[1].nestedTests, { passed: 336, skipped: 3, failed: 0 });
  assert.deepEqual(steps[2].nestedTests, { passed: 114, skipped: 0, failed: 0 });

  const verdict = buildVerdict({
    suite: "ui", runid: "ui123456", startedAt: "s", finishedAt: "f", git: { sha: "a4700f1a", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false }, steps,
  });
  assert.deepEqual(verdict.nestedTests, { passed: 450, skipped: 3, failed: 0 });
  assert.equal(verdict.overall, "incomplete");
  assert.equal(verdict.exitCode, 1);

  const report = renderReport(verdict, new Map());
  assert.match(report, /^# pnpm verify ui: INCOMPLETE/);
  assert.match(report, /- Browser tests \(Playwright\): 453 total \(450 passed, 3 skipped, 0 failed\)/);
  assert.match(report, /- Incomplete reason: nested browser tests skipped, interrupted, or did not run in family main/);
  assert.match(report, /\| ui \| family main \| pass \| 0 \| 1\.5 s \| logs\/04-ui-family-main\.log \(336 passed, 3 skipped, 0 failed\) \|/);
  assert.match(report, /## Browser tests[\s\S]*\| family main \| 339 \| 336 \| 3 \| 0 \|[\s\S]*\| family setx \| 114 \| 114 \| 0 \| 0 \|[\s\S]*\| Total \| 453 \| 450 \| 3 \| 0 \|/);
  assert.match(report, /Nested browser skips detected: 3 skipped across ui steps\./);
  assert.match(report, /Verdict marked INCOMPLETE because required browser steps had incomplete nested tests \(family main\)\./);

  const zeroSkipSteps = attachNestedTests(
    [step("pass", { suite: "ui", name: "family setx", log: "logs/05-ui-family-setx.log" })],
    (log) => logs.get(log) ?? "",
  );
  const zeroSkipVerdict = buildVerdict({
    suite: "ui", runid: "ui123457", startedAt: "s", finishedAt: "f", git: { sha: "a4700f1a", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false }, steps: zeroSkipSteps,
  });
  assert.equal(zeroSkipVerdict.overall, "pass");
  assert.equal(zeroSkipVerdict.exitCode, 0);
  const zeroSkipReport = renderReport(zeroSkipVerdict, new Map());
  assert.match(zeroSkipReport, /- Browser tests \(Playwright\): 114 total \(114 passed, 0 skipped, 0 failed\)/);
  assert.doesNotMatch(zeroSkipReport, /Nested browser skips detected/);
});

test("multi-suite release rerun example pairs the same step's suite and name, and nested browser outcomes gate overall verdict", () => {
  const multiSuiteVerdict = buildVerdict({
    suite: "release", runid: "rel12345", startedAt: "s", finishedAt: "f", git: { sha: "a4700f1a", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false },
    steps: [
      step("pass", { suite: "fast", name: "typecheck (tsconfig.ci.json)" }),
      step("pass", { suite: "ui", name: "family inv", nestedTests: { passed: 491, skipped: 0, failed: 0 } }),
    ],
  });
  assert.equal(multiSuiteVerdict.overall, "pass");
  assert.equal(multiSuiteVerdict.exitCode, 0);
  const multiReport = renderReport(multiSuiteVerdict, new Map());
  assert.match(multiReport, /pnpm verify ui --only "family inv"/);
  assert.doesNotMatch(multiReport, /pnpm verify fast --only "family inv"/);

  const skippedNested = buildVerdict({
    suite: "ui", runid: "ui999001", startedAt: "s", finishedAt: "f", git: { sha: "a4700f1a", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false },
    steps: [step("pass", { suite: "ui", name: "family main", nestedTests: { passed: 336, skipped: 3, failed: 0 } })],
  });
  assert.equal(skippedNested.overall, "incomplete");
  assert.equal(skippedNested.exitCode, 1);

  const interruptedNested = buildVerdict({
    suite: "ui", runid: "ui999002", startedAt: "s", finishedAt: "f", git: { sha: "a4700f1a", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false },
    steps: [step("pass", { suite: "ui", name: "family main", nestedTests: { passed: 330, skipped: 0, failed: 0, interrupted: 1 } })],
  });
  assert.equal(interruptedNested.overall, "incomplete");
  assert.equal(interruptedNested.exitCode, 1);

  const didNotRunNested = buildVerdict({
    suite: "ui", runid: "ui999003", startedAt: "s", finishedAt: "f", git: { sha: "a4700f1a", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false },
    steps: [step("pass", { suite: "ui", name: "family main", nestedTests: { passed: 330, skipped: 0, failed: 0, didNotRun: 2 } })],
  });
  assert.equal(didNotRunNested.overall, "incomplete");
  assert.equal(didNotRunNested.exitCode, 1);

  const failedNested = buildVerdict({
    suite: "ui", runid: "ui999004", startedAt: "s", finishedAt: "f", git: { sha: "a4700f1a", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false },
    steps: [step("pass", { suite: "ui", name: "family main", nestedTests: { passed: 338, skipped: 0, failed: 1 } })],
  });
  assert.equal(failedNested.overall, "fail");
  assert.equal(failedNested.exitCode, 1);
  assert.match(renderReport(failedNested, new Map()), /Failure reason: nested browser test failures in family main/);

  const optionalSkipNested = buildVerdict({
    suite: "ui", runid: "ui999005", startedAt: "s", finishedAt: "f", git: { sha: "a4700f1a", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false },
    steps: [
      step("pass", { suite: "ui", name: "family main", nestedTests: { passed: 491, skipped: 0, failed: 0 } }),
      step("pass", { suite: "ui", name: "optional smoke", required: false, nestedTests: { passed: 5, skipped: 1, failed: 0 } }),
    ],
  });
  assert.equal(optionalSkipNested.overall, "pass");
  assert.equal(optionalSkipNested.exitCode, 0);
});
