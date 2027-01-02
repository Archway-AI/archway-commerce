// What a `pnpm verify` run hands back: VERDICT.json (for machines) and REPORT.md (for people), both in the run's output directory.
// overall is pass only when every step ran and passed with nonempty, parseable nested browser results for required browser families, no nested
// browser failures/skips/interruptions, and no strict conformance comparison failures/skips/zero-executed runs; any failed step (or required step with
// nested browser or conformance failures) makes it fail; a required step that was skipped, lacks a parseable/nonempty browser summary, has nested
// browser skips/interruptions/unrun tests, or has an unexecuted/skipped strict conformance comparison makes it incomplete. The exit code is 0 for
// pass and 1 for anything else.
import { redact } from "./safety.ts";

export type StepStatus = "pass" | "fail" | "skipped";
export type Overall = "pass" | "fail" | "incomplete";

export type NestedTestCounts = {
  passed: number;
  skipped: number;
  failed: number;
  flaky?: number;
  interrupted?: number;
  didNotRun?: number;
};

export type ComparisonKind = "reference" | "storefront" | "events";
export type ComparisonMode = "optional" | "strict";

export type ComparisonCounts = {
  kind: ComparisonKind;
  mode: ComparisonMode;
  executed: number;
  passed: number;
  skipped: number;
  failed: number;
  expected?: number;
  note?: string;
};

export type VerdictComparison = ComparisonCounts & {
  step: string;
};

export type StepResult = {
  suite: string;
  name: string;
  /** The command as a shell would run it from the repository root, with the environment variables it sets (values redacted). */
  command: string;
  exitCode: number | null;
  durationMs: number;
  status: StepStatus;
  /** Why a step was skipped or failed without an exit code (a timeout, a service that never became ready). */
  reason?: string;
  /** A skipped step that is not required (an optional extra) does not make the run incomplete. */
  required: boolean;
  /** The step's output, relative to the output directory. */
  log?: string;
  /** Whether this step must emit a nonempty, parseable nested browser test summary to pass. */
  expectsNestedTests?: boolean;
  /** Parsed nested browser test counts (Playwright) for ui steps when present in the step log. */
  nestedTests?: NestedTestCounts;
  /** Parsed conformance comparison counts (reference, storefront, events) when the step emits a conformance report/manifest. */
  comparison?: ComparisonCounts;
};

export type Verdict = {
  schema: 1;
  suite: string;
  runid: string;
  startedAt: string;
  finishedAt: string;
  git: { sha: string; dirty: boolean };
  node: string;
  postgres: string | null;
  databases: { created: string[]; dropped: string[]; kept: boolean };
  steps: StepResult[];
  /** Aggregate nested browser test counts across ui steps when any step reports Playwright counts. */
  nestedTests?: NestedTestCounts;
  /** Conformance comparison counts across steps that emit conformance reports or manifests. */
  comparisons?: readonly VerdictComparison[];
  overall: Overall;
  /** 0 pass, 1 fail or incomplete, 130 interrupted. */
  exitCode: 0 | 1 | 130;
};

const ANSI_ESCAPE = /\u001b\[[0-9;]*[A-Za-z]/g;
const PLAYWRIGHT_SUMMARY_LINE = /^\s*(\d+)\s+(passed|skipped|failed|flaky|interrupted|did not run)(?:\s+\([^)]+\))?\s*$/;
// Lines that precede Playwright's final summary footer (run banner, per-test progress lines, detailed failure headers, stack frames).
const PLAYWRIGHT_PRE_SUMMARY_LINE = /^\s*(?:Running\s+\d+\s+tests?\s+using\s+\d+\s+workers?\b|[✓✘×°±]\s+|[x-]\s+\d+\s+|\[\d+\/\d+\]\s+|\d+\)\s+|(?:Error|AssertionError|TimeoutError):|\[ui-family\]\s+)|^\s{2,}at\s+\S+/;

const STOREFRONT_STEP = /^storefront conformance,\s+shop\s+([A-Za-z0-9_-]+)$/i;
const STRICT_ORACLE_FLAG = /(?:^|\s)--(?:require-oracle|require-complete-corpus|strict-oracle)(?:\s|$)/;

type ComparisonTarget = {
  kind: ComparisonKind;
  manifestFile?: string;
  reportFile: string;
  defaultMode: ComparisonMode;
};

export function expectsNestedTests(step: StepResult): boolean {
  return step.expectsNestedTests === true || (step.suite === "ui" && step.name.startsWith("family "));
}

/** Parses Playwright's final summary footer from a log tail (or full log), including summary counts separated by blank or timing lines. */
export function parsePlaywrightSummary(output: string): NestedTestCounts | undefined {
  const clean = output.replace(ANSI_ESCAPE, "").replaceAll("\r", "").trimEnd();
  if (!clean) return undefined;
  const lines = clean.split("\n");
  let footerStart = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (PLAYWRIGHT_PRE_SUMMARY_LINE.test(lines[i])) {
      footerStart = i + 1;
      break;
    }
  }
  let matched = false;
  let passed = 0;
  let skipped = 0;
  let failed = 0;
  let flaky = 0;
  let interrupted = 0;
  let didNotRun = 0;
  for (let i = footerStart; i < lines.length; i++) {
    const m = PLAYWRIGHT_SUMMARY_LINE.exec(lines[i]);
    if (!m) continue;
    matched = true;
    const n = Number(m[1]);
    switch (m[2]) {
      case "passed": passed = n; break;
      case "skipped": skipped = n; break;
      case "failed": failed = n; break;
      case "flaky": flaky = n; break;
      case "interrupted": interrupted = n; break;
      case "did not run": didNotRun = n; break;
    }
  }
  if (!matched) return undefined;
  return {
    passed,
    skipped,
    failed,
    ...(flaky > 0 ? { flaky } : {}),
    ...(interrupted > 0 ? { interrupted } : {}),
    ...(didNotRun > 0 ? { didNotRun } : {}),
  };
}

export function attachNestedTests(steps: readonly StepResult[], readLogTail: (log: string) => string): StepResult[] {
  return steps.map((step) => {
    const expects = expectsNestedTests(step);
    if ((step.suite !== "ui" && !expects) || !step.log || step.nestedTests) {
      return expects && step.expectsNestedTests === undefined ? { ...step, expectsNestedTests: true } : step;
    }
    const nestedTests = parsePlaywrightSummary(readLogTail(step.log));
    return {
      ...step,
      ...(expects ? { expectsNestedTests: true } : {}),
      ...(nestedTests ? { nestedTests } : {}),
    };
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function comparisonTargetFor(step: StepResult): ComparisonTarget | undefined {
  if (step.suite !== "contract") return undefined;
  if (step.name === "public reference conformance (no database)") {
    return { kind: "reference", reportFile: "reference-conformance.json", defaultMode: "strict" };
  }
  const storefront = STOREFRONT_STEP.exec(step.name);
  if (storefront) {
    const slug = `shop-${storefront[1].toLowerCase()}`;
    return {
      kind: "storefront",
      manifestFile: `storefront-conformance-manifest-${slug}.json`,
      reportFile: `storefront-conformance-${slug}.json`,
      defaultMode: "optional",
    };
  }
  if (step.name === "events conformance") {
    return { kind: "events", reportFile: "events-conformance.json", defaultMode: "optional" };
  }
  return undefined;
}

/** Parses conformance manifest (`archway.conformance-manifest/v1`) and/or evidence report JSON into typed comparison counts. */
export function parseConformanceComparison(
  kind: ComparisonKind,
  defaultMode: ComparisonMode,
  command: string,
  sources: { manifest?: unknown; report?: unknown },
): ComparisonCounts | undefined {
  const commandStrict = defaultMode === "strict" || STRICT_ORACLE_FLAG.test(command);
  const { manifest, report } = sources;
  const reportObj = isRecord(report) ? report : undefined;
  const reportReason = reportObj ? nonEmptyString(reportObj.reason) : undefined;
  const reasonStrict = reportReason !== undefined && /--require-oracle\b/.test(reportReason);

  if (isRecord(manifest) && manifest.schema === "archway.conformance-manifest/v1") {
    const executed = nonNegInt(manifest.executedCount);
    const failed = nonNegInt(manifest.failures);
    const skipped = nonNegInt(manifest.skips);
    const expected = nonNegInt(manifest.expectedFixtureCount);
    if (executed !== undefined && failed !== undefined && skipped !== undefined) {
      const exactMatches = nonNegInt(manifest.exactMatches);
      const shapeOnly = nonNegInt(manifest.shapeOnly);
      const policyAllowances = nonNegInt(manifest.policyAllowances);
      const reportPassed = reportObj ? nonNegInt(reportObj.passed) : undefined;
      const passed = exactMatches !== undefined && shapeOnly !== undefined && policyAllowances !== undefined
        ? exactMatches + shapeOnly + policyAllowances
        : reportPassed ?? Math.max(0, executed - failed);
      const manifestStrict = manifest.oracleMode === "required" || manifest.oracleMode === "required-complete";
      const mode: ComparisonMode = commandStrict || manifestStrict || reasonStrict ? "strict" : "optional";
      const note = reportReason ?? (mode === "optional" && executed === 0 ? "optional oracle absent" : undefined);
      return {
        kind,
        mode,
        executed,
        passed,
        skipped,
        failed,
        ...(expected !== undefined ? { expected } : {}),
        ...(note ? { note } : {}),
      };
    }
  }

  if (reportObj) {
    const executed = nonNegInt(reportObj.executed);
    const passed = nonNegInt(reportObj.passed);
    const skipped = nonNegInt(reportObj.skipped);
    const failed = nonNegInt(reportObj.failed);
    if (executed !== undefined && passed !== undefined && skipped !== undefined && failed !== undefined) {
      const mode: ComparisonMode = commandStrict || reasonStrict ? "strict" : "optional";
      const note = reportReason ?? (mode === "optional" && executed === 0 ? "optional oracle absent" : undefined);
      return {
        kind,
        mode,
        executed,
        passed,
        skipped,
        failed,
        ...(note ? { note } : {}),
      };
    }
  }

  return undefined;
}

export function attachComparisons(
  steps: readonly StepResult[],
  readJson: (relativeFile: string) => unknown | undefined,
): StepResult[] {
  return steps.map((step) => {
    if (step.comparison || step.status === "skipped") return step;
    const target = comparisonTargetFor(step);
    if (!target) return step;
    const manifest = target.manifestFile ? readJson(target.manifestFile) : undefined;
    const report = readJson(target.reportFile);
    const comparison = parseConformanceComparison(target.kind, target.defaultMode, step.command, { manifest, report });
    if (comparison) return { ...step, comparison };
    const strict = target.defaultMode === "strict" || step.command.includes("--require-oracle");
    if (strict && step.required && step.status === "pass") {
      return {
        ...step,
        comparison: {
          kind: target.kind,
          mode: "strict",
          executed: 0,
          passed: 0,
          skipped: 0,
          failed: 0,
          note: "missing or malformed conformance report",
        },
      };
    }
    return step;
  });
}

export function summarizeComparisons(steps: readonly StepResult[]): VerdictComparison[] | undefined {
  const list: VerdictComparison[] = [];
  for (const s of steps) {
    if (!s.comparison) continue;
    list.push({ step: s.name, ...s.comparison });
  }
  return list.length ? list : undefined;
}

export function formatComparisonCounts(c: ComparisonCounts): string {
  if (c.executed === 0) {
    const base = c.skipped > 0 ? `0 executed, ${c.skipped} skipped` : "0 executed";
    const failPart = c.failed > 0 ? `, ${c.failed} failed` : "";
    const modeNote = c.mode === "optional" ? "optional oracle absent" : "strict mode";
    return `${base}${failPart}; ${modeNote}`;
  }
  const parts = [`${c.executed} executed`, `${c.passed} passed`];
  if (c.skipped > 0) parts.push(`${c.skipped} skipped`);
  if (c.failed > 0) parts.push(`${c.failed} failed`);
  return parts.join(", ");
}

export function summarizeNestedTests(steps: readonly StepResult[]): NestedTestCounts | undefined {
  let found = false;
  let passed = 0;
  let skipped = 0;
  let failed = 0;
  let flaky = 0;
  let interrupted = 0;
  let didNotRun = 0;
  for (const s of steps) {
    if (!s.nestedTests) continue;
    found = true;
    passed += s.nestedTests.passed;
    skipped += s.nestedTests.skipped;
    failed += s.nestedTests.failed;
    flaky += s.nestedTests.flaky ?? 0;
    interrupted += s.nestedTests.interrupted ?? 0;
    didNotRun += s.nestedTests.didNotRun ?? 0;
  }
  if (!found) return undefined;
  return {
    passed,
    skipped,
    failed,
    ...(flaky > 0 ? { flaky } : {}),
    ...(interrupted > 0 ? { interrupted } : {}),
    ...(didNotRun > 0 ? { didNotRun } : {}),
  };
}

export function nestedTestTotal(counts: NestedTestCounts): number {
  return counts.passed + counts.skipped + counts.failed + (counts.flaky ?? 0) + (counts.interrupted ?? 0) + (counts.didNotRun ?? 0);
}

export function formatNestedTestCounts(counts: NestedTestCounts): string {
  const parts = [`${counts.passed} passed`, `${counts.skipped} skipped`, `${counts.failed} failed`];
  if (counts.flaky) parts.push(`${counts.flaky} flaky`);
  if (counts.interrupted) parts.push(`${counts.interrupted} interrupted`);
  if (counts.didNotRun) parts.push(`${counts.didNotRun} did not run`);
  return parts.join(", ");
}

export function overallOf(steps: readonly StepResult[]): Overall {
  if (steps.some((s) =>
    s.status === "fail"
    || (s.required && (s.nestedTests?.failed ?? 0) > 0)
    || (s.required && (s.comparison?.failed ?? 0) > 0)
  )) return "fail";
  if (
    !steps.length
    || steps.some((s) => {
      if (!s.required) return false;
      if (s.status === "skipped") return true;
      if (
        (s.nestedTests?.skipped ?? 0) > 0
        || (s.nestedTests?.interrupted ?? 0) > 0
        || (s.nestedTests?.didNotRun ?? 0) > 0
      ) return true;
      if (expectsNestedTests(s)) {
        if (!s.nestedTests) return true;
        if (nestedTestTotal(s.nestedTests) === 0 || s.nestedTests.passed === 0) return true;
      }
      if (s.comparison?.mode === "strict" && (s.comparison.executed === 0 || s.comparison.skipped > 0)) {
        return true;
      }
      return false;
    })
  ) return "incomplete";
  return "pass";
}

export const exitCodeOf = (overall: Overall): 0 | 1 => (overall === "pass" ? 0 : 1);

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");

/** REPORT.md. `tails` maps a failed step's log path to its last lines. Every line passes through redact(). */
export function renderReport(v: Verdict, tails: ReadonlyMap<string, string>): string {
  const count = (status: StepStatus) => v.steps.filter((s) => s.status === status).length;
  const total = v.steps.reduce((sum, s) => sum + s.durationMs, 0);
  const nestedSteps = v.steps.filter((s): s is StepResult & { nestedTests: NestedTestCounts } => s.nestedTests !== undefined);
  const nestedSummary = v.nestedTests ?? summarizeNestedTests(v.steps);
  const missingNestedSteps = v.steps.filter((s) => s.required && s.status === "pass" && expectsNestedTests(s) && !s.nestedTests);
  const emptyNestedSteps = v.steps.filter(
    (s) => s.required && s.status === "pass" && expectsNestedTests(s) && s.nestedTests !== undefined && s.nestedTests.failed === 0
      && (nestedTestTotal(s.nestedTests) === 0 || s.nestedTests.passed === 0),
  );
  const nestedIncompleteSteps = v.steps.filter(
    (s) => s.required && s.nestedTests && (s.nestedTests.skipped > 0 || (s.nestedTests.interrupted ?? 0) > 0 || (s.nestedTests.didNotRun ?? 0) > 0),
  );
  const nestedFailedSteps = v.steps.filter((s) => s.required && s.nestedTests && s.nestedTests.failed > 0);

  const comparisons = v.comparisons ?? summarizeComparisons(v.steps) ?? [];
  const unexecutedOptionalComparisons = comparisons.filter((c) => c.mode === "optional" && c.executed === 0);
  const strictIncompleteComparisons = v.steps.filter(
    (s) => s.required && s.comparison?.mode === "strict" && (s.comparison.executed === 0 || s.comparison.skipped > 0),
  );
  const comparisonFailedSteps = v.steps.filter((s) => s.required && (s.comparison?.failed ?? 0) > 0);
  const comparisonTotals = comparisons.reduce(
    (acc, c) => ({
      executed: acc.executed + c.executed,
      passed: acc.passed + c.passed,
      skipped: acc.skipped + c.skipped,
      failed: acc.failed + c.failed,
    }),
    { executed: 0, passed: 0, skipped: 0, failed: 0 },
  );

  const stepDetail = (s: StepResult) => {
    const base = s.reason ?? s.log ?? "";
    const annotations: string[] = [];
    if (s.nestedTests) {
      const emptyNested = s.required && s.status === "pass" && expectsNestedTests(s)
        && s.nestedTests.failed === 0 && (nestedTestTotal(s.nestedTests) === 0 || s.nestedTests.passed === 0);
      annotations.push(
        emptyNested
          ? `${formatNestedTestCounts(s.nestedTests)}; no passing browser tests executed`
          : formatNestedTestCounts(s.nestedTests),
      );
    } else if (s.required && s.status === "pass" && expectsNestedTests(s)) {
      annotations.push("missing parseable Playwright summary");
    }
    if (s.comparison) {
      annotations.push(formatComparisonCounts(s.comparison));
    }
    if (!annotations.length) return base;
    const summary = annotations.join("; ");
    return base ? `${base} (${summary})` : summary;
  };
  const lines = [
    `# pnpm verify ${v.suite}: ${v.overall.toUpperCase()}`,
    "",
    `${count("pass")} passed, ${count("fail")} failed, ${count("skipped")} skipped, in ${seconds(total)}. Exit code ${v.exitCode}.`,
    "",
    `- Run id: ${v.runid}, ${v.startedAt} to ${v.finishedAt}`,
    `- Git: ${v.git.sha}${v.git.dirty ? " (working tree has uncommitted changes)" : ""}`,
    `- Node ${v.node}, Postgres ${v.postgres ?? "not reached"}`,
    `- Databases: created ${v.databases.created.length ? v.databases.created.join(", ") : "none"}; ${v.databases.kept ? "KEPT (--keep-db)" : `dropped ${v.databases.dropped.length}`}`,
    ...(nestedSummary ? [`- Browser tests (Playwright): ${nestedTestTotal(nestedSummary)} total (${formatNestedTestCounts(nestedSummary)})`] : []),
    ...(comparisons.length
      ? [`- Conformance comparisons: ${comparisonTotals.executed} executed (${comparisonTotals.passed} passed, ${comparisonTotals.skipped} skipped, ${comparisonTotals.failed} failed)${unexecutedOptionalComparisons.length ? `; ${unexecutedOptionalComparisons.length} optional external oracle step(s) had 0 executed` : ""}`]
      : []),
    ...(v.overall === "incomplete" && nestedIncompleteSteps.length
      ? [`- Incomplete reason: nested browser tests skipped, interrupted, or did not run in ${nestedIncompleteSteps.map((s) => s.name).join(", ")}`]
      : []),
    ...(v.overall === "incomplete" && missingNestedSteps.length
      ? [`- Incomplete reason: required browser family missing parseable Playwright summary in ${missingNestedSteps.map((s) => s.name).join(", ")}`]
      : []),
    ...(v.overall === "incomplete" && emptyNestedSteps.length
      ? [`- Incomplete reason: required browser family executed no passing Playwright tests in ${emptyNestedSteps.map((s) => s.name).join(", ")}`]
      : []),
    ...(v.overall === "incomplete" && strictIncompleteComparisons.length
      ? [`- Incomplete reason: strict conformance comparisons had unexecuted or skipped fixtures in ${strictIncompleteComparisons.map((s) => s.name).join(", ")}`]
      : []),
    ...(v.overall === "fail" && count("fail") === 0 && nestedFailedSteps.length
      ? [`- Failure reason: nested browser test failures in ${nestedFailedSteps.map((s) => s.name).join(", ")}`]
      : []),
    ...(v.overall === "fail" && count("fail") === 0 && comparisonFailedSteps.length
      ? [`- Failure reason: conformance comparison failures in ${comparisonFailedSteps.map((s) => s.name).join(", ")}`]
      : []),
    "",
    "| Suite | Step | Status | Exit | Duration | Reason or log |",
    "| --- | --- | --- | --- | --- | --- |",
    ...v.steps.map((s) => `| ${s.suite} | ${cell(s.name)} | ${s.status} | ${s.exitCode ?? "-"} | ${seconds(s.durationMs)} | ${cell(stepDetail(s))} |`),
  ];
  const failed = v.steps.filter((s) => s.status === "fail");
  if (failed.length) {
    lines.push("", "## Failing steps");
    for (const s of failed) {
      lines.push("", `### ${s.suite}: ${s.name}`, "", `Command: \`${s.command}\``);
      if (s.reason) lines.push("", `Reason: ${s.reason}`);
      const tail = s.log && tails.get(s.log);
      if (tail) lines.push("", `Last lines of ${s.log}:`, "", "```", tail, "```");
    }
  }
  const skipped = v.steps.filter((s) => s.status === "skipped");
  if (skipped.length) {
    lines.push("", "## Skipped steps", "", ...skipped.map((s) => `- ${s.suite}: ${s.name}${s.required ? "" : " (optional)"}: ${s.reason ?? "no reason given"}`));
  }
  if (comparisons.length) {
    lines.push(
      "",
      "## Conformance comparisons",
      "",
      "| Step | Executed | Passed | Skipped | Failed | Mode |",
      "| --- | --- | --- | --- | --- | --- |",
      ...comparisons.map((c) => `| ${cell(c.step)} | ${c.executed} | ${c.passed} | ${c.skipped} | ${c.failed} | ${c.mode} |`),
    );
    const comparisonNotices: string[] = [];
    if (unexecutedOptionalComparisons.length) {
      const list = unexecutedOptionalComparisons
        .map((c) => (c.skipped > 0 ? `${c.step} (${c.skipped} skipped)` : c.step))
        .join(", ");
      comparisonNotices.push(
        `Optional external oracle comparisons had 0 executed fixtures in ${list}. Set \`ARCHWAY_ORACLE_DIR\` and pass \`--strict-oracle\` (or \`ARCHWAY_RELEASE_QUALIFICATION=1\`) to run strict external oracle qualification.`,
      );
    }
    if (v.overall === "incomplete" && strictIncompleteComparisons.length) {
      comparisonNotices.push(
        `Verdict marked INCOMPLETE because strict conformance comparisons had unexecuted or skipped fixtures (${strictIncompleteComparisons.map((s) => s.name).join(", ")}).`,
      );
    } else if (v.overall === "fail" && comparisonFailedSteps.length) {
      comparisonNotices.push(
        `Verdict marked FAIL because conformance comparisons reported failures (${comparisonFailedSteps.map((s) => s.name).join(", ")}).`,
      );
    }
    if (comparisonNotices.length) lines.push("", comparisonNotices.join(" "));
  }
  if (nestedSteps.length || missingNestedSteps.length) {
    const browserRows = v.steps.filter((s) => s.nestedTests !== undefined || missingNestedSteps.includes(s));
    lines.push(
      "",
      "## Browser tests",
      "",
      "| Step | Total | Passed | Skipped | Failed |",
      "| --- | --- | --- | --- | --- |",
      ...browserRows.map((s) => (
        s.nestedTests
          ? `| ${cell(s.name)} | ${nestedTestTotal(s.nestedTests)} | ${s.nestedTests.passed} | ${s.nestedTests.skipped} | ${s.nestedTests.failed} |`
          : `| ${cell(s.name)} | missing | - | - | - |`
      )),
      ...(nestedSummary
        ? [`| Total | ${nestedTestTotal(nestedSummary)} | ${nestedSummary.passed} | ${nestedSummary.skipped} | ${nestedSummary.failed} |`]
        : []),
    );
    const nestedNotices: string[] = [];
    if (nestedSummary) {
      if (nestedSummary.skipped > 0) nestedNotices.push(`Nested browser skips detected: ${nestedSummary.skipped} skipped across ui steps.`);
      if ((nestedSummary.interrupted ?? 0) > 0) nestedNotices.push(`Nested browser tests interrupted: ${nestedSummary.interrupted} interrupted across ui steps.`);
      if ((nestedSummary.didNotRun ?? 0) > 0) nestedNotices.push(`Nested browser tests did not run: ${nestedSummary.didNotRun} did not run across ui steps.`);
      if (nestedSummary.failed > 0) nestedNotices.push(`Nested browser test failures detected: ${nestedSummary.failed} failed across ui steps.`);
    }
    if (v.overall === "incomplete" && nestedIncompleteSteps.length) {
      nestedNotices.push(`Verdict marked INCOMPLETE because required browser steps had incomplete nested tests (${nestedIncompleteSteps.map((s) => s.name).join(", ")}).`);
    }
    if (v.overall === "incomplete" && missingNestedSteps.length) {
      nestedNotices.push(`Verdict marked INCOMPLETE because required browser steps lacked a parseable Playwright summary (${missingNestedSteps.map((s) => s.name).join(", ")}).`);
    }
    if (v.overall === "incomplete" && emptyNestedSteps.length) {
      nestedNotices.push(`Verdict marked INCOMPLETE because required browser steps executed no passing Playwright tests (${emptyNestedSteps.map((s) => s.name).join(", ")}).`);
    }
    if (v.overall === "fail" && nestedFailedSteps.length) {
      nestedNotices.push(`Verdict marked FAIL because required browser steps had failing nested tests (${nestedFailedSteps.map((s) => s.name).join(", ")}).`);
    }
    if (nestedNotices.length) lines.push("", nestedNotices.join(" "));
  }
  const exampleStep = v.steps.at(-1);
  lines.push(
    "", "## Rerun", "",
    `- The whole suite: \`pnpm verify ${v.suite}\``,
    `- One step (its setup steps run first): \`pnpm verify <suite> --only "<step name>"\`, for example \`pnpm verify ${exampleStep?.suite ?? v.suite} --only "${exampleStep?.name ?? "<step name>"}"\``,
    "- Keep the databases for debugging: add `--keep-db`. See the plan without running anything: add `--dry-run`.",
    "",
  );
  return redact(lines.join("\n"));
}
