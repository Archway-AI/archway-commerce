// BASE0B (VBASE0 LOW 9): migration 0510 changes tables that hold rows. It must not hold a write lock while it scans or indexes them.
//   * a CHECK that is replaced is added NOT VALID (a catalog change only) and validated in a statement of its own (it reads the rows but blocks no writes);
//   * the index on cm__gov_requests, a table that grows, is built CONCURRENTLY, which cannot run in a transaction, so the file carries the no-transaction
//     marker (src/db/migration-sql.ts) and every statement in it is safe to run again.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { testDatabase } from "../checkout/test-support.ts";
import { isNoTransaction, runMigrationFile, splitStatements } from "../db/migration-sql.ts";

const FILE = new URL("../../db/0510_base_outcome_outbox.sql", import.meta.url);
const sql = readFileSync(FILE, "utf8");
const statements = splitStatements(sql).map((s) => s.replace(/--[^\n]*/g, "").replace(/\s+/g, " ").replace(/;$/, "").trim());

describe("migration 0510 keeps long locks off busy tables", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("b0mig"); });
  after(async () => { await t.drop(); });

  test("runs outside a transaction, so its own BEGIN and COMMIT are gone", () => {
    assert.ok(isNoTransaction(sql), "carries `-- migrate: no-transaction`");
    assert.ok(!statements.some((s) => /^(BEGIN|COMMIT)\b/i.test(s)), "no BEGIN or COMMIT");
  });

  test("adds each CHECK NOT VALID and validates it in a separate statement", () => {
    const added = statements.filter((s) => /ADD CONSTRAINT \S+ CHECK/i.test(s));
    assert.ok(added.length >= 2, "the status and event CHECKs are replaced");
    for (const s of added) {
      assert.match(s, /NOT VALID; END IF; END \$\$$/i, s);
      const name = /ADD CONSTRAINT (\S+)/i.exec(s)![1];
      assert.ok(statements.some((v) => /VALIDATE CONSTRAINT/i.test(v) && v.includes(name) && v !== s), `${name} is validated by a statement of its own`);
    }
  });

  test("every statement is guarded, so a replay changes nothing", () => {
    const unguarded = statements.filter((s) => !/^(SET lock_timeout|RESET lock_timeout|DO \$\$)/i.test(s) && !/IF NOT EXISTS/i.test(s));
    assert.deepEqual(unguarded, []);
    assert.ok(statements.some((s) => /^SET lock_timeout/i.test(s)), "sets lock_timeout for the catalog changes");
  });

  test("builds the index on cm__gov_requests concurrently, dropping only a half-built or different one first", () => {
    const at = statements.findIndex((s) => /CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__gov_requests_base_open_ix/i.test(s));
    assert.ok(at > 0, "CREATE INDEX CONCURRENTLY IF NOT EXISTS");
    assert.ok(statements.slice(0, at).some((s) => /^DO \$\$.*NOT i\.indisvalid.*DROP INDEX base\.cm__gov_requests_base_open_ix/i.test(s)), "an invalid index is dropped first");
    assert.ok(!statements.some((s) => /DROP INDEX CONCURRENTLY/i.test(s)), "a valid index is never dropped");
    assert.ok(!statements.some((s) => /CREATE (UNIQUE )?INDEX (?!CONCURRENTLY|IF NOT EXISTS)/i.test(s) && /cm__gov_requests\b/.test(s)), "no blocking index build on cm__gov_requests");
  });

  const catalog = async () => (await t.pool.query(`
    select (select json_agg(json_build_array(conrelid::regclass::text, conname, oid::int, convalidated, pg_get_constraintdef(oid)) order by conname)
              from pg_constraint where conname in ('cm__gov_requests_status_check', 'cm__gov_receipts_event_check')) as checks,
           (select json_build_array(c.oid::int, c.relfilenode::int, i.indisvalid) from pg_class c join pg_index i on i.indexrelid = c.oid where c.oid = 'base.cm__gov_requests_base_open_ix'::regclass) as ix`)).rows[0];

  test("can be run again on a database that already has it, and changes nothing", async () => {
    const before = await catalog();
    await runMigrationFile(t.pool, sql);
    const bad = await t.pool.query(`select conname from pg_constraint where conrelid in ('base.cm__gov_requests'::regclass, 'base.cm__gov_receipts'::regclass, 'base.cm__gov_outcome_outbox'::regclass) and not convalidated`);
    assert.deepEqual(bad.rows, []);
    assert.deepEqual(await catalog(), before, "same constraint and index objects: nothing dropped, nothing rebuilt");
  });

  test("an earlier run that stopped part way is finished by the next: an invalid index and an unvalidated CHECK are repaired", async () => {
    await t.pool.query(`update pg_index set indisvalid = false where indexrelid = 'base.cm__gov_requests_base_open_ix'::regclass`);
    await t.pool.query(`alter table base.cm__gov_requests drop constraint cm__gov_requests_status_check`);
    await t.pool.query(`alter table base.cm__gov_requests add constraint cm__gov_requests_status_check check (status in ('pending','approved','rejected','executed','failed','expired','outcome_unknown','closed')) not valid`);
    await runMigrationFile(t.pool, sql);
    const bad = await t.pool.query(`select conname from pg_constraint where conname in ('cm__gov_requests_status_check', 'cm__gov_receipts_event_check') and not convalidated`);
    assert.deepEqual(bad.rows, []);
    const ix = await t.pool.query(`select indisvalid from pg_index where indexrelid = 'base.cm__gov_requests_base_open_ix'::regclass`);
    assert.deepEqual(ix.rows, [{ indisvalid: true }]);
  });
});
