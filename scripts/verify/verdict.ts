// What a `pnpm verify` run hands back: VERDICT.json (for machines) and REPORT.md (for people), both in the run's output directory.
// overall is pass only when every step ran and passed; any failed step makes it fail; a required step that was skipped (a suite that could not run
// here, for example ui without a browser) makes it incomplete. The exit code is 0 for pass and 1 for anything else.
import { redact } from "./safety.ts";

export type StepStatus = "pass" | "fail" | "skipped";
export type Overall = "pass" | "fail" | "incomplete";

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
  overall: Overall;
  /** 0 pass, 1 fail or incomplete, 130 interrupted. */
  exitCode: 0 | 1 | 130;
};

export function overallOf(steps: readonly StepResult[]): Overall {
  if (steps.some((s) => s.status === "fail")) return "fail";
  if (!steps.length || steps.some((s) => s.status === "skipped" && s.required)) return "incomplete";
  return "pass";
}

export const exitCodeOf = (overall: Overall): 0 | 1 => (overall === "pass" ? 0 : 1);

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const cell = (text: string) => text.replaceAll("|", "\\|").replaceAll("\n", " ");

/** REPORT.md. `tails` maps a failed step's log path to its last lines. Every line passes through redact(). */
export function renderReport(v: Verdict, tails: ReadonlyMap<string, string>): string {
  const count = (status: StepStatus) => v.steps.filter((s) => s.status === status).length;
  const total = v.steps.reduce((sum, s) => sum + s.durationMs, 0);
  const lines = [
    `# pnpm verify ${v.suite}: ${v.overall.toUpperCase()}`,
    "",
    `${count("pass")} passed, ${count("fail")} failed, ${count("skipped")} skipped, in ${seconds(total)}. Exit code ${v.exitCode}.`,
    "",
    `- Run id: ${v.runid}, ${v.startedAt} to ${v.finishedAt}`,
    `- Git: ${v.git.sha}${v.git.dirty ? " (working tree has uncommitted changes)" : ""}`,
    `- Node ${v.node}, Postgres ${v.postgres ?? "not reached"}`,
    `- Databases: created ${v.databases.created.length ? v.databases.created.join(", ") : "none"}; ${v.databases.kept ? "KEPT (--keep-db)" : `dropped ${v.databases.dropped.length}`}`,
    "",
    "| Suite | Step | Status | Exit | Duration | Reason or log |",
    "| --- | --- | --- | --- | --- | --- |",
    ...v.steps.map((s) => `| ${s.suite} | ${cell(s.name)} | ${s.status} | ${s.exitCode ?? "-"} | ${seconds(s.durationMs)} | ${cell(s.reason ?? s.log ?? "")} |`),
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
  lines.push(
    "", "## Rerun", "",
    `- The whole suite: \`pnpm verify ${v.suite}\``,
    `- One step (its setup steps run first): \`pnpm verify <suite> --only "<step name>"\`, for example \`pnpm verify ${v.steps[0]?.suite ?? v.suite} --only "${v.steps.at(-1)?.name ?? "<step name>"}"\``,
    "- Keep the databases for debugging: add `--keep-db`. See the plan without running anything: add `--dry-run`.",
    "",
  );
  return redact(lines.join("\n"));
}
