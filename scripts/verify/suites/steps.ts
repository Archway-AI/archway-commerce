// Step builders the suites share. Each returns an existing repository command; none of them reimplements a check.
import { existsSync, globSync } from "node:fs";
import { join } from "node:path";
import type { Context, RunStep } from "../run.ts";

/** Creates the suite's database (or one of its parts) and loads every migration and tenant RLS: scripts/db-reset.sh, given the checked name. */
export function resetDatabase(ctx: Context, part?: string): RunStep {
  const { name, url } = ctx.db(part);
  return { kind: "run", name: `create and migrate ${name}`, command: ["sh", "scripts/db-reset.sh", name], env: { DATABASE_URL: url, PG_DIRECT: "1" }, gate: true, timeoutMs: 10 * 60_000 };
}

/** `node scripts/test.ts <patterns>`: the repo's own runner, which copies a test database per file from a template next to DATABASE_URL's. */
export function repoTests(ctx: Context, name: string, patterns: string[], part?: string): RunStep {
  return { kind: "run", name, command: ["node", "scripts/test.ts", ...patterns], env: { DATABASE_URL: ctx.db(part).url }, timeoutMs: 90 * 60_000 };
}

export const migrationOrder = (ctx: Context): RunStep =>
  ({ kind: "run", name: `migration order against ${ctx.options.baseRef}`, command: ["node", "scripts/check-migration-order.ts", ctx.options.baseRef] });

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
