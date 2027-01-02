import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** A path a pull request may change without running the backend jobs. A prefix ending in "/" covers everything under it; any other prefix is one file. */
export type ExemptRule = { readonly prefix: string; readonly except?: readonly string[]; readonly why: string };

/**
 * The only paths that skip the backend jobs: files no backend test, script or package reads. A changed file is exempt when it falls under a rule
 * and starts with none of that rule's `except` prefixes. ci-scope.test.ts scans the backend sources for docs/ and apps/admin paths and fails when
 * one lands under a rule outside its `except`, so a test that starts reading an exempt file fails CI until its rule is narrowed.
 * docs/ has no rule: scripts/lib/migration-docs.test.ts reads every markdown file under docs/, and other tests read single docs files.
 */
export const BACKEND_EXEMPT_RULES: readonly ExemptRule[] = [
  {
    prefix: "apps/admin/src/",
    except: ["apps/admin/src/app/(admin)/settings", "apps/admin/src/lib/csp", "apps/admin/src/lib/refund-form"],
    why: "admin app source, which only the admin job builds and tests. src/shop/settings-registry.test.ts lists the settings routes; src/shop/settings.ts and src/orders/refund-page-contract.test.ts name csp.ts and refund-form.ts",
  },
  { prefix: "apps/admin/tests/unit/", why: "admin vitest specs, which only the admin job runs" },
  { prefix: "apps/admin/shots/", why: "admin screenshots" },
];

export type ScopeDecision = {
  readonly backend: boolean;
  readonly admin: boolean;
  readonly adminBrowserSmoke: boolean;
  readonly rust: boolean;
  readonly reason: string;
  readonly changedFiles: readonly string[];
  readonly backendFiles: readonly string[];
};

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

// Scope is opt-in. Unknown paths and build inputs still require every job.
function safePath(path: string): boolean {
  return !/[\x00-\x1f\x7f\\]/.test(path) && path.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

function buildInput(path: string): boolean {
  return /(^|\/)(\.github|\.cargo|Cargo\.[^/]*|rust-toolchain[^/]*|pnpm-lock\.yaml|package\.json|[^/]*\.wasm)(\/|$)/i.test(path);
}

export function isBackendExemptPath(rawPath: string): boolean {
  if (!safePath(rawPath) || buildInput(rawPath)) return false;
  return BACKEND_EXEMPT_RULES.some(
    (rule) =>
      (rule.prefix.endsWith("/") ? rawPath.startsWith(rule.prefix) : rawPath === rule.prefix) &&
      !(rule.except ?? []).some((prefix) => rawPath.startsWith(prefix)),
  );
}

// The reconciler exercises the real app, checkout, orders and refunds. Keep
// production TS on its path. Admin tests also read engine and migration files.
function independentOfBoth(path: string): boolean {
  return /^docs\/.+\.md$/.test(path) || /^src\/checkout\/assets\/[^/]+\.(js|css)$/.test(path);
}

function needsRust(path: string): boolean {
  if (buildInput(path)) return true;
  if (independentOfBoth(path) || path.startsWith("apps/admin/")) return false;
  if (/^src\/(pricing|functions|reconcile|orders|checkout|money|payments|webhooks)\//.test(path)) return true;
  return !/^src\/.+\.test\.ts$/.test(path);
}

function needsAdmin(path: string): boolean {
  if (buildInput(path)) return true;
  if (independentOfBoth(path)) return false;
  return !/^(crates\/|src\/(catalog|content|events|functions|http|ops|pricing)\/)/.test(path);
}

function fullRun(reason: string): ScopeDecision {
  return { backend: true, admin: true, adminBrowserSmoke: true, rust: true, reason, changedFiles: [], backendFiles: [] };
}

export function classifyChangedFiles(changedFiles: readonly string[]): ScopeDecision {
  if (!changedFiles.length || !changedFiles.every(safePath)) {
    return fullRun("Empty or invalid PR diff. Running all checks.");
  }
  const backendFiles = changedFiles.filter(file => !isBackendExemptPath(file));
  const backend = backendFiles.length > 0;
  const admin = changedFiles.some(needsAdmin);
  return {
    backend,
    admin,
    adminBrowserSmoke: admin || backend,
    rust: changedFiles.some(needsRust),
    reason: backendFiles.length
      ? `Backend inputs include ${backendFiles.slice(0, 5).join(", ")}.`
      : "All changes are Admin files independent of the backend.",
    changedFiles,
    backendFiles,
  };
}

export function decideScope(input: {
  eventName: string;
  changedFiles?: readonly string[];
  gitDiffError?: string;
}): ScopeDecision {
  if (input.eventName !== "pull_request") return fullRun(`Event ${input.eventName || "unknown"} always runs all checks.`);
  if (input.gitDiffError !== undefined) return fullRun(`Could not read PR diff (${input.gitDiffError}). Running all checks.`);
  return classifyChangedFiles(input.changedFiles ?? []);
}

export function scopeOutputs({ backend, admin, adminBrowserSmoke, rust }: ScopeDecision) {
  return {
    run_backend: String(backend),
    run_pressure: String(backend),
    run_admin: String(admin),
    run_admin_browser_smoke: String(adminBrowserSmoke),
    run_rust: String(rust),
  };
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const stderr = (error as Error & { stderr?: string | Buffer }).stderr;
    const detail =
      typeof stderr === "string"
        ? stderr.trim()
        : stderr instanceof Buffer
          ? stderr.toString("utf8").trim()
          : "";
    return detail || error.message;
  }
  return String(error);
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function hasGitRef(ref: string, cwd: string): boolean {
  try {
    execFileSync("git", ["rev-parse", "--verify", "--quiet", ref], {
      cwd,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

function hasCommitObject(commitish: string, cwd: string): boolean {
  try {
    execFileSync("git", ["cat-file", "-e", `${commitish}^{commit}`], {
      cwd,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

export function listPullRequestChangedFiles(
  options: { cwd?: string; baseSha?: string } = {},
): { changedFiles?: string[]; error?: string } {
  const cwd = options.cwd ?? process.cwd();
  const baseSha = options.baseSha?.trim() ?? "";

  try {
    let rawDiff: string;
    if (hasGitRef("HEAD^2", cwd)) {
      rawDiff = git(["diff", "--no-renames", "-z", "--name-only", "HEAD^1", "HEAD"], cwd);
    } else if (baseSha) {
      if (baseSha.startsWith("-")) {
        return { error: `Invalid BASE_SHA: ${baseSha}` };
      }
      if (!hasCommitObject(baseSha, cwd)) {
        git(["fetch", "--no-tags", "--depth=1", "origin", baseSha], cwd);
      }
      rawDiff = git(["diff", "--no-renames", "-z", "--name-only", "--end-of-options", baseSha, "HEAD"], cwd);
    } else {
      return { error: "HEAD is not a merge commit and BASE_SHA is unset" };
    }

    const changedFiles = rawDiff.split("\0").filter((file) => file.length > 0);
    return { changedFiles };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

function runCli(): void {
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  const decision =
    eventName === "pull_request"
      ? (() => {
          const diff = listPullRequestChangedFiles({ baseSha: process.env.BASE_SHA });
          return decideScope({ eventName, changedFiles: diff.changedFiles, gitDiffError: diff.error });
        })()
      : decideScope({ eventName });

  const flags = Object.entries(scopeOutputs(decision)).map(([key, value]) => key + "=" + value);
  const outputPath = process.env.GITHUB_OUTPUT;
  if (outputPath) appendFileSync(outputPath, flags.join("\n") + "\n", "utf8");

  const summaryLine = `CI scope (${flags.join(", ")}): ${decision.reason}`;
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) {
    appendFileSync(summaryPath, `${summaryLine}\n`, "utf8");
  }
  process.stdout.write(`${summaryLine}\n`);
}

const entryArg = process.argv[1];
if (entryArg && resolve(entryArg) === fileURLToPath(import.meta.url)) {
  runCli();
}
