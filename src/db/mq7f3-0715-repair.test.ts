// db/0715 repairs a half-built cm__outbox_refund_once_ux. It dropped the INVALID index with a plain DROP INDEX inside a DO block,
// which queues an ACCESS EXCLUSIVE lock on cm__outbox: while it waits for an open reader, every write to the outbox (each order, refund and webhook)
// waits behind it. The repair now uses DROP INDEX CONCURRENTLY IF EXISTS, as src/db/migration-sql.ts asks of a no-transaction file, so writers go on.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { testDatabase } from "../checkout/test-support.ts";
import { runMigrationFile } from "./migration-sql.ts";

const FILE = readFileSync(new URL("../../db/0715_refund_created_once.sql", import.meta.url), "utf8");

describe("0715's repair of an INVALID index does not stop writes to cm__outbox", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("f3m0715"); });
  after(async () => { await t.drop(); });

  test("with a reader open, a writer still gets its lock while the repair waits; afterwards the index is valid and unique", async () => {
    // A build that stopped part way: an index of that name that is not valid.
    await t.pool.query("DROP INDEX IF EXISTS base.cm__outbox_refund_once_ux");
    await t.pool.query("CREATE INDEX cm__outbox_refund_once_ux ON base.cm__outbox (org_id)");
    await t.pool.query("UPDATE pg_catalog.pg_index SET indisvalid = false WHERE indexrelid = 'base.cm__outbox_refund_once_ux'::regclass");

    const reader = await t.pool.connect();
    const migrator = await t.pool.connect();
    const writer = await t.pool.connect();
    try {
      await reader.query("BEGIN");
      await reader.query("SELECT count(*) FROM base.cm__outbox");
      const repair = runMigrationFile(migrator, FILE).then(() => null, (e: Error) => e);
      await new Promise((r) => setTimeout(r, 400));
      // A writer (an order placed, a refund booked) asks for the lock every insert takes.
      await writer.query("SET statement_timeout = '2s'");
      const wrote = await writer.query("BEGIN; LOCK TABLE base.cm__outbox IN ROW EXCLUSIVE MODE; COMMIT;").then(() => true, (e: Error) => e.message);
      await writer.query("ROLLBACK").catch(() => {});
      assert.equal(wrote, true, `a writer waited behind the repair: ${wrote}`);
      await reader.query("COMMIT");
      const failed = await repair;
      // Under its lock_timeout the repair may give up while the reader is open; the runner runs the file again.
      if (failed) await runMigrationFile(migrator, FILE);
      const ix = (await t.pool.query("SELECT i.indisvalid, i.indisunique FROM pg_catalog.pg_index i WHERE i.indexrelid = 'base.cm__outbox_refund_once_ux'::regclass")).rows[0];
      assert.deepEqual(ix, { indisvalid: true, indisunique: true });
    } finally {
      await reader.query("ROLLBACK").catch(() => {});
      reader.release(); migrator.release(); writer.release();
    }
  });
});
