// fast: no database, no browser, no network. Typecheck, the static checks CI runs, and every unit test that needs no database.
import type { Suite } from "../run.ts";
import { classifyTests } from "../test-files.ts";
import { migrationOrder, moneyArithmetic } from "./steps.ts";

export const fast: Suite = {
  name: "fast",
  summary: "tsc -p tsconfig.ci.json, migration order, check-money-arithmetic, the preview-cron script test, and the unit tests that need no database (run with DATABASE_URL unset)",
  estimate: "about 2 min",
  needs: [],
  async plan(ctx) {
    const { noDatabase } = classifyTests(ctx.repo);
    return [
      { kind: "run", name: "typecheck (tsconfig.ci.json)", command: ["pnpm", "exec", "tsc", "-p", "tsconfig.ci.json"], timeoutMs: 15 * 60_000 },
      migrationOrder(ctx),
      moneyArithmetic,
      { kind: "run", name: "preview-cron script test", command: ["node", "--test", ".github/scripts/preview-cron.test.ts"] },
      { kind: "run", name: `unit tests without a database (${noDatabase.length} files)`, command: ["node", "--test", "--test-concurrency=4", ...noDatabase], env: { DATABASE_URL: undefined }, timeoutMs: 20 * 60_000 },
    ];
  },
};
