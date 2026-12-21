// db/0748 builds cm__products_list_title_ix CONCURRENTLY on base.cm__products, the table every product write and storefront read touches.
// The build waits for every older transaction, so no lock_timeout may end it half done; an INVALID index a stopped build left is renamed and
// dropped CONCURRENTLY, so the repair never queues for ACCESS EXCLUSIVE in front of the shop's writers; and the key is bounded, so no title is
// too long for the index (a btree entry holds at most 2,704 bytes).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { testDatabase } from "../checkout/test-support.ts";
import { runMigrationFile } from "../db/migration-sql.ts";
import { seedCatalog } from "../../scripts/catalog-bench/seed.ts";

const FILE = readFileSync(new URL("../../db/0748_catalog_list_order.sql", import.meta.url), "utf8");
const INDEX = "cm__products_list_title_ix";

/** Printable ASCII that does not compress, so a long title's index entry is as long as the title. */
function incompressible(length: number, seed: number) {
  let state = seed;
  return Array.from({ length }, () => String.fromCharCode(0x21 + ((state = (Math.imul(state, 1103515245) + 12345) >>> 0) % 94))).join("");
}

describe("db/0748: the list title index builds and repairs without blocking the shop, and takes any title", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let orgId: string;
  let next = 5_000_000;
  const state = async () => (await t.pool.query(`select i.indisvalid, i.indisready from pg_index i join pg_class c on c.oid = i.indexrelid
    where c.relnamespace = 'base'::regnamespace and c.relname = $1`, [INDEX])).rows[0] as { indisvalid: boolean; indisready: boolean } | undefined;
  const leftovers = async () => (await t.pool.query(`select relname from pg_class where relnamespace = 'base'::regnamespace and relname like $1`, [`${INDEX}_%`])).rows;
  const insert = (client: pg.ClientBase | pg.Pool, title: string) => {
    next++;
    return client.query("insert into base.cm__products (org_id, id, legacy_id, handle, title) values ($1, gen_random_uuid(), $2, $3, $4)", [orgId, next, `long-${next}`, title]);
  };
  const run = async (sql: string) => {
    const c = new pg.Client({ connectionString: t.url });
    await c.connect();
    try { await runMigrationFile(c, sql); } finally { await c.end(); }
  };

  before(async () => {
    t = await testDatabase("listordermig");
    orgId = (await seedCatalog(t.pool, { orgIndex: 71, products: 30, variantsPerProduct: 1, collections: 1, seed: 3 })).orgId;
  });
  after(() => t.drop());

  test("the build outlasts an open transaction older than the lock timeout", async () => {
    // The file's 5 s timeout, made 300 ms so the test is quick; the transaction stays open for a second.
    const quick = FILE.replace("SET lock_timeout = '5s';", "SET lock_timeout = '300ms';");
    assert.notEqual(quick, FILE);
    await t.pool.query(`drop index base.${INDEX}`);
    const blocker = new pg.Client({ connectionString: t.url });
    await blocker.connect();
    try {
      await blocker.query("begin");
      await blocker.query("lock table base.cm__products in row exclusive mode"); // a product write still in flight
      const build = run(quick).then(() => null, (e: Error) => e.message);
      await new Promise((r) => setTimeout(r, 1000));
      await blocker.query("commit");
      assert.equal(await build, null, "the migration waited for the transaction and finished");
    } finally {
      await blocker.query("rollback").catch(() => {});
      await blocker.end();
    }
    assert.deepEqual(await state(), { indisvalid: true, indisready: true });
  });

  test("an INVALID index is repaired while a reader is open, and writers are not queued behind the repair", async () => {
    await t.pool.query(`update pg_catalog.pg_index set indisvalid = false where indexrelid = 'base.${INDEX}'::regclass`);
    const reader = await t.pool.connect();
    const writer = await t.pool.connect();
    try {
      await reader.query("begin");
      await reader.query("select count(*) from base.cm__products");
      const repair = run(FILE).then(() => null, (e: Error) => e.message);
      await new Promise((r) => setTimeout(r, 400));
      await writer.query("set statement_timeout = '2s'");
      const wrote = await writer.query("begin; lock table base.cm__products in row exclusive mode; commit;").then(() => true, (e: Error) => e.message);
      await writer.query("rollback").catch(() => {});
      assert.equal(wrote, true, `a product write waited behind the repair: ${wrote}`);
      await reader.query("commit");
      const failed = await repair;
      // Under its lock timeout the repair may give up while the reader is open; the runner runs the file again.
      if (failed) await run(FILE);
    } finally {
      await reader.query("rollback").catch(() => {});
      reader.release(); writer.release();
    }
    assert.deepEqual(await state(), { indisvalid: true, indisready: true });
    assert.deepEqual(await leftovers(), [], "no renamed invalid index is left behind");
    await run(FILE);
    assert.deepEqual(await state(), { indisvalid: true, indisready: true }, "a second run leaves a valid index alone");
  });

  test("a product with a title of any length can be written, and the index builds over one", async () => {
    for (const length of [255, 2600, 2700, 4000, 20_000]) await insert(t.pool, incompressible(length, length));
    await insert(t.pool, `é${incompressible(4000, 7)}`);
    await insert(t.pool, `${incompressible(3000, 8)}é`);
    // A database whose rows predate the index: the build itself meets the long titles.
    await t.pool.query(`drop index base.${INDEX}`);
    await run(FILE);
    assert.deepEqual(await state(), { indisvalid: true, indisready: true });
    const { rows } = await t.pool.query(`select max(octet_length(base.cm__list_text_key(title, legacy_id))) as n from base.cm__products where org_id = $1`, [orgId]);
    assert.ok(Number(rows[0].n) <= 521, `the longest key is ${rows[0].n} bytes`);
  });
});
