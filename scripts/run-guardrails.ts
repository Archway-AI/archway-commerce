// Runs all repository guardrail checks concurrently, buffers output per check for deterministic
// reporting, and fails closed if any check exits non-zero, terminates by signal, or fails to spawn.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

type GuardrailCheck = {
  readonly name: string;
  readonly args: readonly string[];
};

const CHECKS: readonly GuardrailCheck[] = [
  { name: "check-repo-guardrails", args: ["scripts/check-repo-guardrails.ts"] },
  { name: "check-money-arithmetic", args: ["scripts/check-money-arithmetic.ts"] },
  // The money check's TypeScript checker needs the cores on a cold run; two scan threads keep this check off the critical path.
  { name: "oss-hygiene", args: ["scripts/oss-hygiene.ts", "--workers=2"] },
  { name: "check-migration-safety", args: ["scripts/check-migration-safety.ts"] },
  { name: "build-checkout", args: ["scripts/build-checkout.ts", "--check"] },
];

type CheckResult = {
  name: string;
  ok: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  error?: string;
  elapsedMs: number;
  stdout: string;
  stderr: string;
};

const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));

function runCheck(check: GuardrailCheck): Promise<CheckResult> {
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...check.args], {
      cwd: REPO_ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));

    let settled = false;
    const finish = (result: Omit<CheckResult, "name" | "elapsedMs" | "stdout" | "stderr">) => {
      if (settled) return;
      settled = true;
      resolve({
        name: check.name,
        ...result,
        elapsedMs: Math.round(performance.now() - started),
        stdout: Buffer.concat(outChunks).toString("utf8"),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    };

    child.on("error", (err) => {
      finish({ ok: false, code: null, signal: null, error: err.message });
    });
    child.on("close", (code, signal) => {
      finish({ ok: code === 0 && signal === null, code, signal });
    });
  });
}

const startedAll = performance.now();
const results = await Promise.all(CHECKS.map(runCheck));
const totalMs = Math.round(performance.now() - startedAll);

let failures = 0;
for (const r of results) {
  if (!r.ok) failures++;
  if (r.stdout.trim()) process.stdout.write(r.stdout.endsWith("\n") ? r.stdout : `${r.stdout}\n`);
  if (r.stderr.trim()) process.stderr.write(r.stderr.endsWith("\n") ? r.stderr : `${r.stderr}\n`);
  if (!r.ok) {
    const reason = r.error
      ? `spawn error: ${r.error}`
      : r.signal
        ? `terminated by signal ${r.signal}`
        : `exit code ${r.code ?? "unknown"}`;
    process.stderr.write(`guardrails: ${r.name} FAILED (${reason}, ${r.elapsedMs}ms)\n`);
  }
}

const summary = results.map((r) => `${r.name}=${r.ok ? "ok" : "FAIL"}(${r.elapsedMs}ms)`).join(" ");
if (failures > 0) {
  process.stderr.write(`guardrails: ${failures}/${results.length} failed in ${totalMs}ms [${summary}]\n`);
  process.exit(1);
}
process.stdout.write(`guardrails: ${results.length}/${results.length} passed in ${totalMs}ms [${summary}]\n`);
