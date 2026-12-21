import assert from "node:assert/strict";
import { test } from "node:test";
import pg from "pg";
import { loadCommerceMigrations } from "../../scripts/lib/commerce-migrations.ts";
import { runMigrationFile } from "../db/migration-sql.ts";

const REGISTRY = "0707_module_registry.sql";

test("the module registry migration takes no lock that blocks writes to the outbox", async () => {
  const base = process.env.DATABASE_URL;
  if (!base) throw new Error("Set DATABASE_URL");
  const name = `${new URL(base).pathname.slice(1)}_modmig_${process.pid}`;
  const at = (database: string) => { const u = new URL(base); u.pathname = `/${database}`; return u.toString(); };
  const admin = new pg.Client({ connectionString: at("postgres") });
  await admin.connect();
  try {
    await admin.query(`drop database if exists "${name}" with (force)`);
    await admin.query(`create database "${name}"`);
    const client = new pg.Client({ connectionString: at(name) });
    await client.connect();
    client.on("notice", () => {});
    try {
      const migrations = loadCommerceMigrations();
      const registry = migrations.find((migration) => migration.name === REGISTRY);
      assert.ok(registry);
      for (const migration of migrations) if (migration !== registry && migration.name < REGISTRY) await runMigrationFile(client, migration.sql);
      await client.query("begin");
      await client.query(registry.sql);
      // A plain CREATE INDEX takes ShareLock and holds it for the whole scan, so checkouts that enqueue events wait. The foreign key
      // to the outbox still takes ShareRowExclusiveLock, but the table it guards is new and empty, and lock_timeout bounds the wait.
      const { rows } = await client.query(`
        select mode from pg_locks
        where locktype = 'relation' and relation = 'base.cm__outbox'::regclass and pid = pg_backend_pid()
          and mode in ('ShareLock', 'ExclusiveLock', 'AccessExclusiveLock')`);
      assert.match(registry.sql, /SET LOCAL lock_timeout/i);
      await client.query("rollback");
      assert.deepEqual(rows, []);
    } finally {
      await client.end();
    }
  } finally {
    await admin.query(`drop database if exists "${name}" with (force)`);
    await admin.end();
  }
});
