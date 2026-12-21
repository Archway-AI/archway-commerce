// An installed module's migrations (examples/loyalty/migrations) run on a live shop's database like db/*.sql, but the
// replay test in src/db/schema.test.ts reads db/ only, and the loyalty files were neither safe to run again nor bounded by a lock_timeout. Each
// module migration now runs again on a database that has it without an error and without changing the schema, and sets a lock_timeout before it
// takes a lock on a shop's table.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { loadCommerceMigrations } from "../../scripts/lib/commerce-migrations.ts";
import { testDatabase } from "../checkout/test-support.ts";
import { runMigrationFile } from "../db/migration-sql.ts";

const moduleFiles = () => loadCommerceMigrations().filter((m) => m.name.includes("/"));

describe("module migrations are safe to run again and bounded by a lock_timeout", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("f3modmig"); });
  after(async () => { await t.drop(); });

  const shape = async () => JSON.stringify((await t.pool.query(`
    select c.relname, a.attname, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull, pg_get_expr(d.adbin, d.adrelid) as dflt
    from pg_class c join pg_namespace n on n.oid = c.relnamespace join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
    left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
    where n.nspname = 'base' and c.relname like 'cm\\_\\_mod\\_%' order by 1, 2`)).rows.concat((await t.pool.query(`
    select conrelid::regclass::text as rel, conname, pg_get_constraintdef(oid) as def from pg_constraint
    where connamespace = 'base'::regnamespace and conrelid::regclass::text like 'base.cm\\_\\_mod\\_%' order by 1, 2`)).rows));

  test("there are module migrations, and the test database has them", async () => {
    assert.ok(moduleFiles().length >= 3, moduleFiles().map((m) => m.name).join(", "));
    assert.notEqual(await shape(), "[]");
  });

  test("each runs again without an error and leaves the schema as it was", async () => {
    const before = await shape();
    for (const m of moduleFiles()) {
      const client = await t.pool.connect();
      try { await assert.doesNotReject(runMigrationFile(client, m.sql), m.name); } finally { client.release(); }
      assert.equal(await shape(), before, `${m.name} changed the schema when run again`);
    }
  });

  test("each sets a lock_timeout before its first statement that takes a lock", () => {
    for (const m of moduleFiles()) {
      const statements = m.sql.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--")).join("\n");
      assert.match(statements, /^\s*(BEGIN;\s*)?SET (LOCAL )?lock_timeout\s*=\s*'\d+s'/i, `${m.name} sets no lock_timeout first`);
    }
  });
});
