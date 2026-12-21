import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { testDatabase } from "../checkout/test-support.ts";
import { isNoTransaction, runMigrationFile } from "../db/migration-sql.ts";

test("0512 replays without rebuilding working indexes and repairs an interrupted build", async () => {
  const migration = readFileSync(new URL("../../db/0512_base_refund_reservations.sql", import.meta.url), "utf8");
  assert.ok(isNoTransaction(migration));
  const t = await testDatabase("b0f_reserve_migration");
  try {
    const indexes = async () => (await t.pool.query(`select indexrelid::regclass::text as name, indexrelid::integer as oid, indisvalid as valid
      from pg_index where indexrelid in ('base.cm__gov_requests_base_refund_order_ix'::regclass, 'base.cm__gov_requests_base_id_ix'::regclass)
      order by name`)).rows;
    const original = await indexes();
    assert.equal(original.length, 2);
    assert.ok(original.every((index) => index.valid));
    await runMigrationFile(t.pool, migration);
    assert.deepEqual(await indexes(), original);

    await t.pool.query("update pg_index set indisvalid = false where indexrelid = 'base.cm__gov_requests_base_refund_order_ix'::regclass");
    await runMigrationFile(t.pool, migration);
    const repaired = await indexes();
    assert.deepEqual(repaired[0], original[0]);
    assert.equal(repaired[1].valid, true);
    assert.notEqual(repaired[1].oid, original[1].oid);
  } finally {
    await t.drop();
  }
});
