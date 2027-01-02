// Step builders the suites share. Each returns an existing repository command; none of them reimplements a check.
import { execFileSync } from "node:child_process";
import { existsSync, globSync } from "node:fs";
import { join } from "node:path";
import type { Context, RunStep } from "../run.ts";

export type BaseResolution = { ok: true; ref: string } | { ok: false; reason: string };

const MISSING_BASE_REASON =
  "Cannot resolve a default migration comparison base: no previous reachable v* tag, origin/main, or main ref was found. "
  + "Pass --base <ref> (or --base-ref <ref>, or set VERIFY_BASE), or fetch tags/main (git fetch --tags origin main).";

function gitOutput(repo: string, args: string[]): string | null {
  try {
    return execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function gitCommit(repo: string, ref: string): string | null {
  const sha = gitOutput(repo, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  return sha && /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/**
 * Resolves the default migration comparison base without hardcoding a stale branch name.
 * Resolution order: latest reachable `v[0-9]*` tag not pointing at HEAD, then `origin/main`, then `main`.
 */
export function tryResolveDefaultBase(repo: string): BaseResolution {
  const head = gitCommit(repo, "HEAD");
  const tagList = gitOutput(repo, ["-c", "versionsort.suffix=-", "tag", "--merged", "HEAD", "--sort=-v:refname", "v[0-9]*"]);
  if (tagList) {
    for (const tag of tagList.split("\n").map((line) => line.trim()).filter(Boolean)) {
      const tagCommit = gitCommit(repo, `refs/tags/${tag}`);
      if (tagCommit && tagCommit !== head) return { ok: true, ref: tag };
    }
  }
  if (gitCommit(repo, "refs/remotes/origin/main")) return { ok: true, ref: "origin/main" };
  if (gitCommit(repo, "refs/heads/main")) return { ok: true, ref: "main" };
  return { ok: false, reason: MISSING_BASE_REASON };
}

/** Resolves the default migration comparison base or throws an actionable error when no ref exists. */
export function resolveDefaultBase(repo: string): string {
  const resolved = tryResolveDefaultBase(repo);
  if (!resolved.ok) throw new Error(resolved.reason);
  return resolved.ref;
}

/** Creates the suite's database (or one of its parts) and loads every migration and tenant RLS: scripts/db-reset.sh, given the checked name. */
export function resetDatabase(ctx: Context, part?: string): RunStep {
  const { name, url } = ctx.db(part);
  return { kind: "run", name: `create and migrate ${name}`, command: ["sh", "scripts/db-reset.sh", name], env: { DATABASE_URL: url, PG_DIRECT: "1" }, gate: true, timeoutMs: 10 * 60_000 };
}

/** `node scripts/test.ts <patterns>`: the repo's own runner, which copies a test database per file from a template next to DATABASE_URL's. */
export function repoTests(ctx: Context, name: string, patterns: string[], part?: string): RunStep {
  return { kind: "run", name, command: ["node", "scripts/test.ts", ...patterns], env: { DATABASE_URL: ctx.db(part).url }, timeoutMs: 90 * 60_000 };
}

export const migrationOrder = (ctx: Context): RunStep => {
  const explicit = ctx.options.baseRef.trim();
  if (explicit) {
    return { kind: "run", name: `migration order against ${explicit}`, command: ["node", "scripts/check-migration-order.ts", explicit] };
  }
  const resolved = tryResolveDefaultBase(ctx.repo);
  if (!resolved.ok) {
    return {
      kind: "run",
      name: "migration order",
      command: ["node", "scripts/check-migration-order.ts", "<missing-base>"],
      required: true,
      gate: true,
      fail: resolved.reason,
    };
  }
  return { kind: "run", name: `migration order against ${resolved.ref}`, command: ["node", "scripts/check-migration-order.ts", resolved.ref] };
};

export const moneyArithmetic: RunStep = { kind: "run", name: "check-money-arithmetic", command: ["node", "scripts/check-money-arithmetic.ts"] };

/** `pnpm invariants` against a database; passes only when the script reports 0 violations. */
export const invariants = (ctx: Context, part?: string): RunStep =>
  ({ kind: "run", name: `invariants on ${ctx.db(part).name}`, command: ["node", "scripts/check-invariants.ts"], env: { DATABASE_URL: ctx.db(part).url }, expect: /\b0 violation\(s\)/ });

/**
 * Test-file globs per folder. A REQUIRED folder with no test file fails (a renamed folder must not drop coverage silently: scripts/test.ts refuses
 * only when all patterns together match nothing). An OPTIONAL folder with none is an optional skipped step.
 */
export function folderPatterns(ctx: Context, required: string[], optional: string[] = []): { patterns: string[]; missing: RunStep[] } {
  const pattern = (f: string) => `${f}/**/*.test.ts`;
  const has = (f: string) => existsSync(join(ctx.repo, f)) && globSync(pattern(f), { cwd: ctx.repo }).length > 0;
  const missing = (f: string, isRequired: boolean): RunStep => ({
    kind: "run", name: `${f} tests`, command: ["node", "scripts/test.ts", pattern(f)], required: isRequired,
    ...(isRequired ? { fail: `${f} has no test files (a required folder: renamed or deleted?)` } : { skip: `${f} has no test files on this branch (optional)` }),
  });
  return {
    patterns: [...required, ...optional].filter(has).map(pattern),
    missing: [...required.filter((f) => !has(f)).map((f) => missing(f, true)), ...optional.filter((f) => !has(f)).map((f) => missing(f, false))],
  };
}
