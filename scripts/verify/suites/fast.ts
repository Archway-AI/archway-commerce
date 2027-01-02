// fast: no database, no browser, no network. Typecheck, the static checks CI runs, CLI and DB-free MCP tests, and every unit test that needs no database.
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Suite } from "../run.ts";
import { classifyTests } from "../test-files.ts";
import { migrationOrder, moneyArithmetic } from "./steps.ts";

const MCP_DB_IMPORT = /from\s+["']\.\/test-support(?:\.ts)?["']|\btestDatabase\(/;

export function mcpUnitTestFiles(repo: string): string[] {
  return globSync("packages/mcp/src/**/*.test.ts", { cwd: repo })
    .sort()
    .filter((file) => !MCP_DB_IMPORT.test(readFileSync(resolve(repo, file), "utf8")));
}

export const fast: Suite = {
  name: "fast",
  summary: "tsc -p tsconfig.ci.json, migration order, check-money-arithmetic, preview-cron script test, CLI and DB-free MCP package tests, and the unit tests that need no database (run with DATABASE_URL unset)",
  estimate: "about 2 min",
  needs: [],
  async plan(ctx) {
    const { noDatabase } = classifyTests(ctx.repo);
    const mcpTests = mcpUnitTestFiles(ctx.repo);
    return [
      migrationOrder(ctx),
      { kind: "run", name: "typecheck (tsconfig.ci.json)", command: ["pnpm", "exec", "tsc", "-p", "tsconfig.ci.json"], timeoutMs: 15 * 60_000 },
      moneyArithmetic,
      { kind: "run", name: "preview-cron script test", command: ["node", "--test", ".github/scripts/preview-cron.test.ts"] },
      { kind: "run", name: "CLI package tests (@archway/commerce-cli)", command: ["pnpm", "--filter", "@archway/commerce-cli", "test"], env: { DATABASE_URL: undefined }, required: true, timeoutMs: 10 * 60_000 },
      {
        kind: "run",
        name: `MCP package unit tests (@archway-ai/mcp, ${mcpTests.length} files)`,
        command: ["node", "--test", "--test-concurrency=4", ...mcpTests],
        env: { DATABASE_URL: undefined },
        required: true,
        timeoutMs: 10 * 60_000,
        ...(mcpTests.length === 0 ? { fail: "packages/mcp/src has no database-free test files" } : {}),
      },
      { kind: "run", name: `unit tests without a database (${noDatabase.length} files)`, command: ["node", "--test", "--test-concurrency=4", ...noDatabase], env: { DATABASE_URL: undefined }, timeoutMs: 20 * 60_000 },
    ];
  },
};
