import assert from "node:assert/strict";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { withReadOnlyOrgTx, withTx } from "./client.ts";
import { prepared } from "./prepared.ts";
import { restrictedTestDatabase } from "./rls-test-support.ts";

const products = prepared<[price: string], { org: string; price: string }>("test_products",
  sql`select org_id as org, $1::bigint as price from base.cm__products`);

test("prepared reads bind each tenant and cannot escape a transaction or its rollback", async (t) => {
  const { admin, app } = await restrictedTestDatabase(t, "prepared", { max: 1 });
  const [a, b] = await Promise.all([seedShop(admin.db), seedShop(admin.db)]);
  const names = async () => (await app.pool.query("select name from pg_prepared_statements where name = 'test_products'")).rows;
  const price = "9007199254740993";
  const read = (org: string) => withReadOnlyOrgTx(app.db, org, () => products(app.db, price));
  const saved: NodeJS.ProcessEnv = {
    ARCHWAY_PG_PREPARED: process.env.ARCHWAY_PG_PREPARED,
    ARCHWAY_PG_PGBOUNCER_TRANSACTION: process.env.ARCHWAY_PG_PGBOUNCER_TRANSACTION,
  };
  t.after(() => {
    for (const key of ["ARCHWAY_PG_PREPARED", "ARCHWAY_PG_PGBOUNCER_TRANSACTION"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  delete process.env.ARCHWAY_PG_PREPARED;
  assert.deepEqual(await read(a.orgId), [{ org: a.orgId, price }]);
  assert.deepEqual(await names(), []);
  process.env.ARCHWAY_PG_PREPARED = "1";
  process.env.ARCHWAY_PG_PGBOUNCER_TRANSACTION = "1";
  assert.deepEqual(await read(b.orgId), [{ org: b.orgId, price }]);
  assert.deepEqual(await names(), []);
  delete process.env.ARCHWAY_PG_PGBOUNCER_TRANSACTION;
  for (const org of [a.orgId, b.orgId, a.orgId]) assert.deepEqual(await read(org), [{ org, price }]);
  assert.deepEqual(await names(), [{ name: "test_products" }]);
  await assert.rejects(withTx(app.db, async (tx) => {
    await tx.execute(sql`update base.cm__products set title = 'pending'`);
    const pending = prepared<[title: string], { id: string }>("test_pending", sql`select id from base.cm__products where title = $1`);
    assert.equal((await pending(tx, "pending")).length, 1);
    throw new Error("abort");
  }, { orgId: a.orgId }), /abort/);
  assert.equal((await admin.db.execute(sql`select id from base.cm__products where title = 'pending'`)).rows.length, 0);
  assert.deepEqual(await products(app.db, price), []);
});
