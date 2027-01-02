// What a `pnpm verify` run hands back: VERDICT.json (for machines) and REPORT.md (for people), both in the run's output directory.
// overall is pass only when every step ran and passed with no nested browser failures/skips/interruptions; any failed step (or required step with
// nested browser failures) makes it fail; a required step that was skipped (for example ui without a browser) or has nested browser skips,
// interruptions, or unrun tests makes it incomplete. The exit code is 0 for pass and 1 for anything else.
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
  /** Parsed nested browser test counts (Playwright) for ui steps when present in the step log. */
  nestedTests?: NestedTestCounts;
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
  overall: Overall;
  /** 0 pass, 1 fail or incomplete, 130 interrupted. */
  exitCode: 0 | 1 | 130;
};

const ANSI_ESCAPE = /\u001b\[[0-9;]*[A-Za-z]/g;
const PLAYWRIGHT_SUMMARY_LINE = /^\s*(\d+)\s+(passed|skipped|failed|flaky|interrupted|did not run)(?:\s+\([^)]+\))?\s*$/;

/** Parses Playwright's final summary block from a log tail (or full log), returning undefined when no Playwright counts appear. */
export function parsePlaywrightSummary(output: string): NestedTestCounts | undefined {
  const clean = output.replace(ANSI_ESCAPE, "").trimEnd();
  if (!clean) return undefined;
  const blocks = clean.split(/\r?\n[ \t]*\r?\n/);
  const start = Math.max(0, blocks.length - 3);
  for (let i = blocks.length - 1; i >= start; i--) {
    let matched = false;
    let passed = 0;
    let skipped = 0;
    let failed = 0;
    let flaky = 0;
    let interrupted = 0;
    let didNotRun = 0;
    for (const line of blocks[i].split(/\r?\n/)) {
      const m = PLAYWRIGHT_SUMMARY_LINE.exec(line);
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
    if (matched) {
      return {
        passed,
        skipped,
        failed,
        ...(flaky > 0 ? { flaky } : {}),
        ...(interrupted > 0 ? { interrupted } : {}),
        ...(didNotRun > 0 ? { didNotRun } : {}),
      };
    }
  }
  return undefined;
}

export function attachNestedTests(steps: readonly StepResult[], readLogTail: (log: string) => string): StepResult[] {
  return steps.map((step) => {
    if (step.suite !== "ui" || !step.log || step.nestedTests) return step;
    const nestedTests = parsePlaywrightSummary(readLogTail(step.log));
    return nestedTests ? { ...step, nestedTests } : step;
  });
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
  if (steps.some((s) => s.status === "fail" || (s.required && (s.nestedTests?.failed ?? 0) > 0))) return "fail";
  if (
    !steps.length
    || steps.some((s) =>
      s.required && (
        s.status === "skipped"
        || (s.nestedTests?.skipped ?? 0) > 0
        || (s.nestedTests?.interrupted ?? 0) > 0
        || (s.nestedTests?.didNotRun ?? 0) > 0
      ))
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
  const nestedIncompleteSteps = v.steps.filter(
    (s) => s.required && s.nestedTests && (s.nestedTests.skipped > 0 || (s.nestedTests.interrupted ?? 0) > 0 || (s.nestedTests.didNotRun ?? 0) > 0),
  );
  const nestedFailedSteps = v.steps.filter((s) => s.required && s.nestedTests && s.nestedTests.failed > 0);
  const stepDetail = (s: StepResult) => {
    const base = s.reason ?? s.log ?? "";
    if (!s.nestedTests) return base;
    const summary = formatNestedTestCounts(s.nestedTests);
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
    ...(v.overall === "incomplete" && nestedIncompleteSteps.length
      ? [`- Incomplete reason: nested browser tests skipped, interrupted, or did not run in ${nestedIncompleteSteps.map((s) => s.name).join(", ")}`]
      : []),
    ...(v.overall === "fail" && count("fail") === 0 && nestedFailedSteps.length
      ? [`- Failure reason: nested browser test failures in ${nestedFailedSteps.map((s) => s.name).join(", ")}`]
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
  if (nestedSteps.length && nestedSummary) {
    lines.push(
      "",
      "## Browser tests",
      "",
      "| Step | Total | Passed | Skipped | Failed |",
      "| --- | --- | --- | --- | --- |",
      ...nestedSteps.map((s) => `| ${cell(s.name)} | ${nestedTestTotal(s.nestedTests)} | ${s.nestedTests.passed} | ${s.nestedTests.skipped} | ${s.nestedTests.failed} |`),
      `| Total | ${nestedTestTotal(nestedSummary)} | ${nestedSummary.passed} | ${nestedSummary.skipped} | ${nestedSummary.failed} |`,
    );
    const nestedNotices: string[] = [];
    if (nestedSummary.skipped > 0) nestedNotices.push(`Nested browser skips detected: ${nestedSummary.skipped} skipped across ui steps.`);
    if ((nestedSummary.interrupted ?? 0) > 0) nestedNotices.push(`Nested browser tests interrupted: ${nestedSummary.interrupted} interrupted across ui steps.`);
    if ((nestedSummary.didNotRun ?? 0) > 0) nestedNotices.push(`Nested browser tests did not run: ${nestedSummary.didNotRun} did not run across ui steps.`);
    if (nestedSummary.failed > 0) nestedNotices.push(`Nested browser test failures detected: ${nestedSummary.failed} failed across ui steps.`);
    if (v.overall === "incomplete" && nestedIncompleteSteps.length) {
      nestedNotices.push(`Verdict marked INCOMPLETE because required browser steps had incomplete nested tests (${nestedIncompleteSteps.map((s) => s.name).join(", ")}).`);
    } else if (v.overall === "fail" && nestedFailedSteps.length) {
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
