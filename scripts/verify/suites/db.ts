// db: migration numbering, a fresh load of every migration, the hosted migrator applied twice to an empty database (the second run must be a no-op),
// and the schema, tenant RLS, governance and migration-ledger tests.
import type { Suite } from "../run.ts";
import { migrationOrder, repoTests, resetDatabase } from "./steps.ts";

export const db: Suite = {
  name: "db",
  summary: "check-migration-order, db-reset (all db/*.sql + tenant RLS), db-migrate-remote.ts applied twice to an empty database (second run: nothing to apply), schema, tenant-rls, governance and migration-ledger tests",
  estimate: "about 5-10 min",
  needs: ["database"],
  async plan(ctx) {
    const ledger = ctx.db("ledger");
    const migrator = (name: string, expect?: RegExp) => ({
      kind: "run" as const, name, command: ["node", "scripts/db-migrate-remote.ts", "--expect-db", ledger.name, "--expect-host", new URL(ledger.url).hostname],
      env: { DATABASE_URL: ledger.url, DATABASE_URL_UNPOOLED: ledger.url }, ...(expect ? { expect } : {}), timeoutMs: 10 * 60_000,
    });
    return [
      migrationOrder(ctx),
      resetDatabase(ctx),
      { kind: "run", name: `create empty ${ledger.name}`, command: ["node", "scripts/verify/db-lifecycle.ts", "create-empty", ledger.name], env: { DATABASE_URL: ctx.db().url }, gate: true },
      // One "applied <file>.sql" line at least: "up to date: nothing to apply" must fail the first run (it would mean the database was not empty).
      migrator("migrator: first apply to the empty database", /^applied \S+\.sql$/m),
      migrator("migrator: second apply is a no-op", /up to date: nothing to apply/),
      repoTests(ctx, "schema, tenant-rls, governance and migration-ledger tests", [
        "src/db/schema.test.ts", "src/db/tenant-rls.test.ts", "src/governance/**/*.test.ts", "scripts/lib/migrate.test.ts", "scripts/check-migration-order.test.ts",
      ]),
    ];
  },
};
