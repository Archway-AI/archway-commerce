// Shared run accounting for the conformance runners: what ran, the status word, the --require-oracle gate and the --report evidence file.
// A run that executed nothing is SKIPPED, never PASS.
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listConformanceFixtures, resolveOracleDir } from "./oracle.ts";

export type Status = "PASS" | "FAIL" | "SKIPPED";
export type Evidence = {
  commit: string | null;
  timestamp: string;
  suite: string;
  executed: number;
  passed: number;
  failed: number;
  skipped: number;
  status: Status;
  reason: string | null;
};

export type Flags = { requireOracle: boolean; report: string | undefined; json: boolean };

export function parseFlags(argv: readonly string[]): Flags {
  let report: string | undefined;
  const at = argv.indexOf("--report");
  if (at >= 0) {
    report = argv[at + 1];
    if (!report || report.startsWith("--")) throw new Error("--report needs a file path");
  }
  const inline = argv.find((a) => a.startsWith("--report="));
  if (inline) report = inline.slice("--report=".length);
  return { requireOracle: argv.includes("--require-oracle"), report, json: argv.includes("--json") };
}

const root = fileURLToPath(new URL("../../", import.meta.url));

/** HEAD of the checkout this runner lives in; null without git or outside a repository. */
export function gitCommit(cwd = root): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

export function statusOf(c: { executed: number; failed: number }): Status {
  return c.failed > 0 ? "FAIL" : c.executed === 0 ? "SKIPPED" : "PASS";
}

export function makeEvidence(suite: string, c: { passed: number; failed: number; skipped?: number }, reason: string | null = null, now = new Date()): Evidence {
  const executed = c.passed + c.failed;
  return { commit: gitCommit(), timestamp: now.toISOString(), suite, executed, passed: c.passed, failed: c.failed, skipped: c.skipped ?? 0, status: statusOf({ executed, failed: c.failed }), reason };
}

export type OracleState = { dir: string | null; count: number; problem: string | null };

/** The external oracle's fixtures under `oracleRelDir`: how many there are, or why there are none. Never throws. */
export function oracleState(oracleRelDir: string): OracleState {
  let dir: string | null;
  try {
    dir = resolveOracleDir();
  } catch (e) {
    return { dir: null, count: 0, problem: (e as Error).message };
  }
  if (!dir) return { dir: null, count: 0, problem: "ARCHWAY_ORACLE_DIR is not set" };
  const count = listConformanceFixtures("/nonexistent-local-dir", oracleRelDir).length;
  return { dir, count, problem: count === 0 ? `${oracleRelDir} in ${dir} holds no fixtures` : null };
}

/** Writes the evidence file (or, with --json, the evidence to stdout) and returns the exit code: failures and a missing oracle under --require-oracle are 1. */
export function conclude(ev: Evidence, flags: Flags, oracleRequiredButEmpty = false): number {
  const final: Evidence = oracleRequiredButEmpty
    ? { ...ev, status: "FAIL", reason: `${ev.reason ?? "external oracle fixtures missing"}; --require-oracle` }
    : ev;
  if (flags.report) {
    const file = resolve(flags.report);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(final, null, 2)}\n`);
  }
  if (flags.json) console.log(JSON.stringify(final));
  else console.log(`${final.status}: ${final.suite} executed ${final.executed}, passed ${final.passed}, failed ${final.failed}, skipped ${final.skipped}${final.reason ? ` (${final.reason})` : ""}`);
  return final.status === "FAIL" ? 1 : 0;
}
