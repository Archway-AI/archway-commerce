// db/0849 and db/0850 run on a database already under tenant row-level security: each new object appears with its protection in the same statement,
// only the serving roles (UPDATE on cm__gov_keys for the Console bindings and their lookup, UPDATE on cm__shop_secrets for the shop keys) get
// anything, a role granted only catalogue tables gets nothing even where default privileges would give it everything, no role may DELETE or TRUNCATE, and
// running both files again changes nothing.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { testDatabase } from "../checkout/test-support.ts";
import { runActivation } from "./app-role-grant.ts";
import { runMigrationFile, splitStatements } from "./migration-sql.ts";
import { restrictedConnection } from "./rls-test-support.ts";

const migration = (name: string) => readFileSync(new URL(`../../db/${name}`, import.meta.url), "utf8");
const TABLES = ["base.cm__console_bindings", "base.cm__shop_keys"] as const;
const LOOKUP = "base.cm_preorg_console_binding(text, text)";
const TABLE_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"] as const;

test("0849 and 0850 install each object with its protection at once, for the serving roles alone, after activation", async (t) => {
  const admin = await testDatabase("c24c_grants");
  const suffix = randomBytes(6).toString("hex");
  const runtime = `commerce_test_runtime_${suffix}`;
  const catalog = `commerce_test_catalog_${suffix}`;
  const password = randomBytes(24).toString("hex");
  const logins: { pool: { end: () => Promise<void> } }[] = [];
  t.after(async () => {
    for (const login of logins) await login.pool.end().catch(() => {});
    await admin.pool.query(`drop owned by ${runtime}, ${catalog}; drop role ${runtime}; drop role ${catalog}`).catch(() => {});
    await admin.drop();
  });
  const q = <R extends object>(sql: string, params?: unknown[]) => admin.pool.query<R & import("pg").QueryResultRow>(sql, params).then((r) => r.rows);

  const [{ activated }] = await q<{ activated: boolean }>("select relforcerowsecurity as activated from pg_class where oid = 'base.cm__products'::regclass");
  assert.ok(activated, "the test template is under tenant row-level security");
  // The database as the previous release left it, with a serving role, a catalogue-only role, and default privileges that would hand both of them
  // every privilege on any new table (and the catalogue role EXECUTE on any new function).
  await admin.pool.query(`drop function ${LOOKUP}; drop table base.cm__console_bindings; drop table base.cm__shop_keys`);
  await admin.pool.query(`
    create role ${runtime} login nosuperuser nobypassrls password '${password}';
    create role ${catalog} login nosuperuser nobypassrls password '${password}';
    grant usage on schema base to ${runtime}, ${catalog};
    grant select, insert, update, delete on base.cm__gov_keys, base.cm__shop_secrets, base.cm__shops to ${runtime};
    grant execute on function base.cm_preorg_domain(text) to ${runtime};
    grant select, update on base.cm__products to ${catalog};
    alter default privileges in schema base grant all on tables to ${runtime}, ${catalog};
    alter default privileges in schema base grant execute on functions to ${catalog};`);

  type Snapshot = { tables: Record<string, unknown>; lookup: unknown };
  async function snapshot(): Promise<Snapshot> {
    const tables: Record<string, unknown> = {};
    for (const table of TABLES) {
      const [row] = await q<{ exists: boolean }>("select to_regclass($1) is not null as exists", [table]);
      if (!row.exists) continue;
      const [state] = await q(`select c.relrowsecurity as rls, c.relforcerowsecurity as forced,
          (select count(*)::int from pg_policy where polrelid = c.oid and polname = 'tenant_org') as policies,
          (select array_agg(a order by a) from unnest(c.relacl::text[]) a) as acl
        from pg_class c where c.oid = $1::regclass`, [table]);
      const privileges: Record<string, string[]> = {};
      for (const role of ["public", runtime, catalog]) {
        privileges[role] = [];
        for (const privilege of TABLE_PRIVILEGES) {
          const [{ has }] = await q<{ has: boolean }>("select has_table_privilege($1, $2, $3) as has", [role, table, privilege]);
          if (has) privileges[role].push(privilege);
        }
      }
      tables[table] = { ...state, privileges };
    }
    const [fn] = await q<{ exists: boolean }>("select to_regprocedure($1) is not null as exists", [LOOKUP]);
    const lookup = fn.exists ? (await q(`select (select array_agg(a order by a) from unnest(p.proacl::text[]) a) as acl,
        has_function_privilege('public', p.oid, 'EXECUTE') as public, has_function_privilege($2, p.oid, 'EXECUTE') as runtime,
        has_function_privilege($3, p.oid, 'EXECUTE') as catalog
      from pg_proc p where p.oid = $1::regprocedure`, [LOOKUP, runtime, catalog]))[0] : undefined;
    return { tables, lookup };
  }
  // Whatever a statement leaves committed: an object that exists is protected, and only the serving role reaches it.
  function assertProtected(state: Snapshot, after: string) {
    for (const [table, value] of Object.entries(state.tables)) {
      const { forced, rls, policies, privileges } = value as { forced: boolean; rls: boolean; policies: number; privileges: Record<string, string[]> };
      assert.ok(rls && forced && policies === 1, `${table} has forced row-level security and tenant_org after: ${after}`);
      assert.deepEqual(privileges, { public: [], [runtime]: ["SELECT", "INSERT", "UPDATE"], [catalog]: [] }, `${table} privileges after: ${after}`);
    }
    if (state.lookup) assert.deepEqual({ ...state.lookup as object, acl: undefined }, { acl: undefined, public: false, runtime: true, catalog: false }, `lookup after: ${after}`);
  }

  // 0849 as the migration runner runs a no-transaction file: a statement at a time, each committed on its own.
  const client = await admin.pool.connect();
  try {
    for (const statement of splitStatements(migration("0849_console_store_bindings.sql"))) {
      await client.query(statement);
      assertProtected(await snapshot(), statement.split("\n").find((line) => line.trim() && !line.trim().startsWith("--"))!.trim());
    }
    await runMigrationFile(client, migration("0850_shop_deks.sql"));
  } finally {
    client.release();
  }
  const installed = await snapshot();
  assertProtected(installed, "0850");
  assert.deepEqual(Object.keys(installed.tables).sort(), [...TABLES].sort());
  assert.ok(installed.lookup);

  // The serving login reads (no rows, under row-level security with no shop bound), calls the lookup, and may not delete.
  const asRuntime = restrictedConnection(admin.url, runtime, password, 1);
  const asCatalog = restrictedConnection(admin.url, catalog, password, 1);
  logins.push(asRuntime, asCatalog);
  for (const table of TABLES) {
    assert.deepEqual((await asRuntime.pool.query(`select * from ${table}`)).rows, []);
    await assert.rejects(asRuntime.pool.query(`delete from ${table}`), { code: "42501" });
    await assert.rejects(asRuntime.pool.query(`truncate ${table}`), { code: "42501" });
    await assert.rejects(asCatalog.pool.query(`select * from ${table}`), { code: "42501" });
    await assert.rejects(asCatalog.pool.query(`update ${table} set org_id = org_id`), { code: "42501" });
  }
  assert.deepEqual((await asRuntime.pool.query("select * from base.cm_preorg_console_binding('org', 'store')")).rows, []);
  await assert.rejects(asCatalog.pool.query("select * from base.cm_preorg_console_binding('org', 'store')"), { code: "42501" });

  // Replayed whole, in order, after an operator granted the serving role everything on every table again: DELETE is taken back, and otherwise
  // nothing changes.
  await admin.pool.query(`grant all on all tables in schema base to ${runtime}`);
  const again = await admin.pool.connect();
  try {
    await runMigrationFile(again, migration("0849_console_store_bindings.sql"));
    await runMigrationFile(again, migration("0850_shop_deks.sql"));
  } finally {
    again.release();
  }
  assert.deepEqual(await snapshot(), installed);
  for (const table of TABLES) await assert.rejects(asRuntime.pool.query(`delete from ${table}`), { code: "42501" });
});

test("rollback_tenant_rls.sql keeps the Console binding lookup refused to PUBLIC and a catalogue-only role, and leaves the serving role its EXECUTE", async (t) => {
  const admin = await testDatabase("c24c_rollback");
  const suffix = randomBytes(6).toString("hex");
  const runtime = `commerce_test_runtime_${suffix}`;
  const catalog = `commerce_test_catalog_${suffix}`;
  const password = randomBytes(24).toString("hex");
  const logins: { pool: { end: () => Promise<void> } }[] = [];
  t.after(async () => {
    for (const login of logins) await login.pool.end().catch(() => {});
    await admin.pool.query(`drop owned by ${runtime}, ${catalog}; drop role ${runtime}; drop role ${catalog}`).catch(() => {});
    await admin.drop();
  });
  await admin.pool.query(`
    create role ${runtime} login nosuperuser nobypassrls password '${password}';
    create role ${catalog} login nosuperuser nobypassrls password '${password}';
    grant usage on schema base to ${runtime}, ${catalog};
    grant select, insert, update on base.cm__gov_keys to ${runtime};
    grant select, update on base.cm__products to ${catalog};`);
  // 0849 replayed after the serving role exists hands it EXECUTE on the lookup; the activated database then revokes PUBLIC from every lookup.
  const client = await admin.pool.connect();
  try {
    await runMigrationFile(client, migration("0849_console_store_bindings.sql"));
  } finally {
    client.release();
  }
  await runActivation(admin.url, "revoke_public_lookups.sql");

  const asRuntime = restrictedConnection(admin.url, runtime, password, 1);
  const asCatalog = restrictedConnection(admin.url, catalog, password, 1);
  logins.push(asRuntime, asCatalog);
  const execute = async (role: string) => (await admin.pool.query<{ allowed: boolean }>(
    "select has_function_privilege($1, $2, 'EXECUTE') as allowed", [role, LOOKUP])).rows[0].allowed;
  const call = "select * from base.cm_preorg_console_binding('org', 'store')";

  for (let run = 1; run <= 2; run++) {
    await runActivation(admin.url, "rollback_tenant_rls.sql");
    assert.deepEqual({ public: await execute("public"), runtime: await execute(runtime), catalog: await execute(catalog) },
      { public: false, runtime: true, catalog: false }, `lookup privileges after rollback ${run}`);
    // Rollback restored PUBLIC EXECUTE on the other lookups, so the catalogue role reaches those and is refused only the Console binding.
    await asCatalog.pool.query("select * from base.cm_preorg_domain('a.test')");
    await assert.rejects(asCatalog.pool.query(call), { code: "42501" });
    await assert.rejects(asCatalog.pool.query("select * from base.cm__console_bindings"), { code: "42501" });
    assert.deepEqual((await asRuntime.pool.query(call)).rows, []);
  }
});
