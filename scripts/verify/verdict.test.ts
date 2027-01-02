// pnpm verify fast: needs no database
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildVerdict } from "./cli.ts";
import { commandLine } from "./run.ts";
import {
  attachComparisons,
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

test("parsePlaywrightSummary aggregates separated footer lines and ignores earlier runs", () => {
  // Blank line separating skipped and passed lines
  assert.deepEqual(
    parsePlaywrightSummary([
      "  ✓  339 tests/e2e/redirects.spec.ts:203:1 › csv import (1.1s)",
      "",
      "  3 skipped",
      "",
      "  336 passed (4.2m)",
    ].join("\n")),
    { passed: 336, skipped: 3, failed: 0 },
  );

  // Blank lines and slow-test timing notice between skipped and passed lines
  assert.deepEqual(
    parsePlaywrightSummary([
      "  ✓  339 tests/e2e/redirects.spec.ts:203:1 › csv import (1.1s)",
      "",
      "  3 skipped",
      "",
      "  Slow test file: tests/e2e/adminparity5-platform.spec.ts (6.2m)",
      "  Consider running tests from slow files in parallel. See: https://playwright.dev/docs/test-parallel",
      "",
      "  336 passed (4.2m)",
    ].join("\n")),
    { passed: 336, skipped: 3, failed: 0 },
  );

  // Earlier Playwright run counts do not bleed past a subsequent run header / test lines
  assert.deepEqual(
    parsePlaywrightSummary([
      "  3 skipped",
      "  10 passed (1.0m)",
      "",
      "Running 13 tests using 1 worker",
      "  ✓  13 tests/e2e/final.spec.ts:10:1 › ok (0.5s)",
      "",
      "  13 passed (12.4s)",
    ].join("\n")),
    { passed: 13, skipped: 0, failed: 0 },
  );

  // Zero-test Playwright footer is parsed explicitly as all zeroes
  assert.deepEqual(parsePlaywrightSummary("  0 passed (0.1s)\n"), { passed: 0, skipped: 0, failed: 0 });
});

test("required browser families fail closed on missing, zero-test, or separated-skip summaries", () => {
  // 1. Required family main exiting 0 with NO parseable summary -> incomplete, exitCode 1
  const missingSummarySteps = attachNestedTests(
    [step("pass", { suite: "ui", name: "family main", log: "logs/04-ui-family-main.log" })],
    () => "Running 0 tests\nNo tests found.\n",
  );
  assert.equal(missingSummarySteps[0].expectsNestedTests, true);
  assert.equal(missingSummarySteps[0].nestedTests, undefined);
  const missingSummaryVerdict = buildVerdict({
    suite: "ui", runid: "ui999010", startedAt: "s", finishedAt: "f", git: { sha: "a4700f1a", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false },
    steps: missingSummarySteps,
  });
  assert.equal(missingSummaryVerdict.overall, "incomplete");
  assert.equal(missingSummaryVerdict.exitCode, 1);
  const missingReport = renderReport(missingSummaryVerdict, new Map());
  assert.match(missingReport, /^# pnpm verify ui: INCOMPLETE/);
  assert.match(missingReport, /- Incomplete reason: required browser family missing parseable Playwright summary in family main/);
  assert.match(missingReport, /logs\/04-ui-family-main\.log \(missing parseable Playwright summary\)/);
  assert.match(missingReport, /Verdict marked INCOMPLETE because required browser steps lacked a parseable Playwright summary \(family main\)\./);

  // 2. Required family main exiting 0 with 0 passed, 0 skipped, 0 failed -> incomplete, exitCode 1
  const emptySteps = attachNestedTests(
    [step("pass", { suite: "ui", name: "family main", log: "logs/04-ui-family-main.log" })],
    () => "\n  0 passed (0.1s)\n",
  );
  assert.deepEqual(emptySteps[0].nestedTests, { passed: 0, skipped: 0, failed: 0 });
  const emptyVerdict = buildVerdict({
    suite: "ui", runid: "ui999011", startedAt: "s", finishedAt: "f", git: { sha: "a4700f1a", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false },
    steps: emptySteps,
  });
  assert.equal(emptyVerdict.overall, "incomplete");
  assert.equal(emptyVerdict.exitCode, 1);
  const emptyReport = renderReport(emptyVerdict, new Map());
  assert.match(emptyReport, /- Incomplete reason: required browser family executed no passing Playwright tests in family main/);
  assert.match(emptyReport, /logs\/04-ui-family-main\.log \(0 passed, 0 skipped, 0 failed; no passing browser tests executed\)/);
  assert.match(emptyReport, /Verdict marked INCOMPLETE because required browser steps executed no passing Playwright tests \(family main\)\./);

  // 3. Separated summary lines (3 skipped then blank line then 336 passed) -> incomplete, exitCode 1
  const separatedSkipSteps = attachNestedTests(
    [step("pass", { suite: "ui", name: "family main", log: "logs/04-ui-family-main.log" })],
    () => "  ✓  339 tests/e2e/a.spec.ts:1:1 › done (1.0s)\n\n  3 skipped\n\n  336 passed (4.2m)\n",
  );
  assert.deepEqual(separatedSkipSteps[0].nestedTests, { passed: 336, skipped: 3, failed: 0 });
  const separatedSkipVerdict = buildVerdict({
    suite: "ui", runid: "ui999012", startedAt: "s", finishedAt: "f", git: { sha: "a4700f1a", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false },
    steps: separatedSkipSteps,
  });
  assert.equal(separatedSkipVerdict.overall, "incomplete");
  assert.equal(separatedSkipVerdict.exitCode, 1);

  // 4. Explicit expectsNestedTests flag enforces the same check on non-family step names
  assert.equal(
    overallOf([step("pass", { suite: "custom", name: "smoke", expectsNestedTests: true })]),
    "incomplete",
  );

  // 5. Valid nonempty zero-skip summary -> pass, exitCode 0
  const validVerdict = buildVerdict({
    suite: "ui", runid: "ui999013", startedAt: "s", finishedAt: "f", git: { sha: "a4700f1a", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false },
    steps: [step("pass", { suite: "ui", name: "family main", nestedTests: { passed: 491, skipped: 0, failed: 0 } })],
  });
  assert.equal(validVerdict.overall, "pass");
  assert.equal(validVerdict.exitCode, 0);
});

test("VERDICT.json and REPORT.md surface optional and strict conformance comparison counts", () => {
  const optionalJson = new Map<string, unknown>([
    ["reference-conformance.json", {
      commit: "dc0e2228",
      timestamp: "2027-01-02T12:49:07.508Z",
      suite: "reference",
      executed: 3,
      passed: 3,
      failed: 0,
      skipped: 0,
      status: "PASS",
      reason: null,
    }],
    ["storefront-conformance-manifest-shop-a.json", {
      schema: "archway.conformance-manifest/v1",
      suite: "storefront",
      commit: "dc0e2228",
      expectedFixtureCount: 96,
      executedCount: 0,
      exactMatches: 0,
      shapeOnly: 0,
      policyAllowances: 0,
      failures: 0,
      skips: 96,
      oracleMode: "optional",
    }],
    ["storefront-conformance-shop-a.json", {
      commit: "dc0e2228",
      suite: "storefront",
      executed: 0,
      passed: 0,
      failed: 0,
      skipped: 96,
      status: "SKIPPED",
      reason: "0 recorded non-cart Storefront fixtures present (set ARCHWAY_ORACLE_DIR to run private oracle suite)",
    }],
    ["storefront-conformance-manifest-shop-b.json", {
      schema: "archway.conformance-manifest/v1",
      suite: "storefront",
      commit: "dc0e2228",
      expectedFixtureCount: 96,
      executedCount: 0,
      exactMatches: 0,
      shapeOnly: 0,
      policyAllowances: 0,
      failures: 0,
      skips: 96,
      oracleMode: "optional",
    }],
    ["events-conformance.json", {
      commit: "dc0e2228",
      timestamp: "2027-01-02T12:49:57.673Z",
      suite: "events",
      executed: 0,
      passed: 0,
      failed: 0,
      skipped: 0,
      status: "SKIPPED",
      reason: "0 recorded events conformance fixtures present (set ARCHWAY_ORACLE_DIR to run private oracle suite)",
    }],
  ]);

  const rawSteps: StepResult[] = [
    step("pass", {
      suite: "contract",
      name: "public reference conformance (no database)",
      command: "node conformance/reference/run.ts --report /tmp/out/reference-conformance.json",
      log: "logs/02-contract-public-reference-conformance-no-database.log",
    }),
    step("pass", {
      suite: "contract",
      name: "storefront conformance, shop A",
      command: "node conformance/run.ts --report /tmp/out/storefront-conformance-shop-a.json --manifest /tmp/out/storefront-conformance-manifest-shop-a.json",
      log: "logs/07-contract-storefront-conformance-shop-a.log",
    }),
    step("pass", {
      suite: "contract",
      name: "storefront conformance, shop B",
      command: "node conformance/run.ts --report /tmp/out/storefront-conformance-shop-b.json --manifest /tmp/out/storefront-conformance-manifest-shop-b.json",
      log: "logs/10-contract-storefront-conformance-shop-b.log",
    }),
    step("pass", {
      suite: "contract",
      name: "events conformance",
      command: "node conformance/events/run.ts --report /tmp/out/events-conformance.json",
      log: "logs/25-contract-events-conformance.log",
    }),
  ];

  const steps = attachComparisons(rawSteps, (file) => optionalJson.get(file));
  const verdict = buildVerdict({
    suite: "contract", runid: "con12345", startedAt: "s", finishedAt: "f", git: { sha: "dc0e2228", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false }, steps,
  });

  assert.equal(verdict.overall, "pass");
  assert.equal(verdict.exitCode, 0);
  assert.deepEqual(verdict.comparisons, [
    { step: "public reference conformance (no database)", kind: "reference", mode: "strict", executed: 3, passed: 3, skipped: 0, failed: 0 },
    {
      step: "storefront conformance, shop A", kind: "storefront", mode: "optional", executed: 0, passed: 0, skipped: 96, failed: 0, expected: 96,
      note: "0 recorded non-cart Storefront fixtures present (set ARCHWAY_ORACLE_DIR to run private oracle suite)",
    },
    {
      step: "storefront conformance, shop B", kind: "storefront", mode: "optional", executed: 0, passed: 0, skipped: 96, failed: 0, expected: 96,
      note: "optional oracle absent",
    },
    {
      step: "events conformance", kind: "events", mode: "optional", executed: 0, passed: 0, skipped: 0, failed: 0,
      note: "0 recorded events conformance fixtures present (set ARCHWAY_ORACLE_DIR to run private oracle suite)",
    },
  ]);

  const report = renderReport(verdict, new Map());
  assert.match(report, /^# pnpm verify contract: PASS/);
  assert.match(report, /- Conformance comparisons: 3 executed \(3 passed, 192 skipped, 0 failed\); 3 optional external oracle step\(s\) had 0 executed/);
  assert.match(report, /logs\/02-contract-public-reference-conformance-no-database\.log \(3 executed, 3 passed\)/);
  assert.match(report, /logs\/07-contract-storefront-conformance-shop-a\.log \(0 executed, 96 skipped; optional oracle absent\)/);
  assert.match(report, /logs\/10-contract-storefront-conformance-shop-b\.log \(0 executed, 96 skipped; optional oracle absent\)/);
  assert.match(report, /logs\/25-contract-events-conformance\.log \(0 executed; optional oracle absent\)/);
  assert.match(
    report,
    /## Conformance comparisons[\s\S]*\| Step \| Executed \| Passed \| Skipped \| Failed \| Mode \|[\s\S]*\| public reference conformance \(no database\) \| 3 \| 3 \| 0 \| 0 \| strict \|[\s\S]*\| storefront conformance, shop A \| 0 \| 0 \| 96 \| 0 \| optional \|[\s\S]*\| storefront conformance, shop B \| 0 \| 0 \| 96 \| 0 \| optional \|[\s\S]*\| events conformance \| 0 \| 0 \| 0 \| 0 \| optional \|/,
  );
  assert.match(report, /Optional external oracle comparisons had 0 executed fixtures in storefront conformance, shop A \(96 skipped\), storefront conformance, shop B \(96 skipped\), events conformance\./);

  // Strict mode with 0 executed fixtures -> incomplete, exitCode 1
  const strictZeroSteps = attachComparisons(
    [step("pass", {
      suite: "contract",
      name: "storefront conformance, shop A",
      command: "node conformance/run.ts --require-oracle --require-complete-corpus --manifest /tmp/out/storefront-conformance-manifest-shop-a.json",
      log: "logs/07-contract-storefront-conformance-shop-a.log",
    })],
    () => ({
      schema: "archway.conformance-manifest/v1",
      suite: "storefront",
      expectedFixtureCount: 96,
      executedCount: 0,
      exactMatches: 0,
      shapeOnly: 0,
      policyAllowances: 0,
      failures: 0,
      skips: 96,
      oracleMode: "required-complete",
    }),
  );
  const strictZeroVerdict = buildVerdict({
    suite: "contract", runid: "con12346", startedAt: "s", finishedAt: "f", git: { sha: "dc0e2228", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false }, steps: strictZeroSteps,
  });
  assert.equal(strictZeroVerdict.overall, "incomplete");
  assert.equal(strictZeroVerdict.exitCode, 1);
  assert.equal(strictZeroVerdict.comparisons?.[0].mode, "strict");
  const strictZeroReport = renderReport(strictZeroVerdict, new Map());
  assert.match(strictZeroReport, /- Incomplete reason: strict conformance comparisons had unexecuted or skipped fixtures in storefront conformance, shop A/);
  assert.match(strictZeroReport, /Verdict marked INCOMPLETE because strict conformance comparisons had unexecuted or skipped fixtures \(storefront conformance, shop A\)\./);

  // Strict mode with partial execution (skipped > 0) -> incomplete, exitCode 1
  const strictPartialVerdict = buildVerdict({
    suite: "contract", runid: "con12347", startedAt: "s", finishedAt: "f", git: { sha: "dc0e2228", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false },
    steps: [step("pass", {
      suite: "contract",
      name: "storefront conformance, shop A",
      comparison: { kind: "storefront", mode: "strict", executed: 50, passed: 50, skipped: 46, failed: 0, expected: 96 },
    })],
  });
  assert.equal(strictPartialVerdict.overall, "incomplete");
  assert.equal(strictPartialVerdict.exitCode, 1);

  // Strict mode with failed > 0 -> fail, exitCode 1
  const strictFailedVerdict = buildVerdict({
    suite: "contract", runid: "con12348", startedAt: "s", finishedAt: "f", git: { sha: "dc0e2228", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false },
    steps: [step("pass", {
      suite: "contract",
      name: "storefront conformance, shop A",
      comparison: { kind: "storefront", mode: "strict", executed: 96, passed: 95, skipped: 0, failed: 1, expected: 96 },
    })],
  });
  assert.equal(strictFailedVerdict.overall, "fail");
  assert.equal(strictFailedVerdict.exitCode, 1);
  assert.match(renderReport(strictFailedVerdict, new Map()), /Failure reason: conformance comparison failures in storefront conformance, shop A/);

  // Strict mode with complete passing corpus -> pass, exitCode 0
  const strictPassSteps = attachComparisons(
    [step("pass", {
      suite: "contract",
      name: "storefront conformance, shop A",
      command: "node conformance/run.ts --require-oracle --require-complete-corpus",
    })],
    () => ({
      schema: "archway.conformance-manifest/v1",
      suite: "storefront",
      expectedFixtureCount: 96,
      executedCount: 96,
      exactMatches: 90,
      shapeOnly: 4,
      policyAllowances: 2,
      failures: 0,
      skips: 0,
      oracleMode: "required-complete",
    }),
  );
  const strictPassVerdict = buildVerdict({
    suite: "contract", runid: "con12349", startedAt: "s", finishedAt: "f", git: { sha: "dc0e2228", dirty: false },
    node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false }, steps: strictPassSteps,
  });
  assert.equal(strictPassVerdict.overall, "pass");
  assert.equal(strictPassVerdict.exitCode, 0);
  assert.deepEqual(strictPassVerdict.comparisons?.[0], {
    step: "storefront conformance, shop A", kind: "storefront", mode: "strict", executed: 96, passed: 96, skipped: 0, failed: 0, expected: 96,
  });

  // Strict step passing with missing or malformed conformance report fails closed as incomplete (exit 1)
  for (const [label, reader] of [
    ["missing report", () => undefined],
    ["malformed report", () => ({ unexpected: true })],
  ] as const) {
    const strictMissingSteps = attachComparisons(
      [step("pass", {
        suite: "contract",
        name: "public reference conformance (no database)",
        command: "node conformance/reference/run.ts --report /tmp/reference-conformance.json",
      })],
      reader,
    );
    const strictMissingVerdict = buildVerdict({
      suite: "contract", runid: "con12350", startedAt: "s", finishedAt: "f", git: { sha: "dc0e2228", dirty: false },
      node: "26.14.0", postgres: "18.7", databases: { created: [], dropped: [], kept: false }, steps: strictMissingSteps,
    });
    assert.equal(strictMissingVerdict.overall, "incomplete", label);
    assert.equal(strictMissingVerdict.exitCode, 1, label);
    assert.equal(strictMissingVerdict.comparisons?.[0]?.mode, "strict", label);
    assert.equal(strictMissingVerdict.comparisons?.[0]?.executed, 0, label);
    assert.equal(strictMissingVerdict.comparisons?.[0]?.note, "missing or malformed conformance report", label);
  }
});
