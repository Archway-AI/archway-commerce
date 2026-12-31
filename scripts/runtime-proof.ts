import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import pg from "pg";
import { createDb, withTx } from "../src/db/client.ts";
import type { Tx } from "../src/db/client.ts";

const denied = { code: "42501" };

async function checkLogin(url: string, role: string) {
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
  try {
    await client.connect();
    const result = await client.query(`
      SELECT session_user AS login, current_user AS active, rolcanlogin AS enabled,
        rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication OR rolinherit AS privileged,
        relowner = r.oid AS owner, row_security_active(c.oid) AS secured
      FROM pg_roles r, pg_class c
      WHERE r.rolname = current_user AND c.oid = 'base.cm__products'::regclass`);
    assert.deepEqual(result.rows, [{ login: role, active: role, enabled: true, privileged: false, owner: false, secured: true }]);
    await client.query("BEGIN");
    try {
      await assert.rejects(client.query("CREATE TEMP TABLE denied_temp (id int)"), denied);
    } finally {
      await client.query("ROLLBACK");
    }
  } finally {
    await client.end();
  }
}

function insert(tx: Tx, orgId: string, id: string, legacyId: number) {
  return tx.execute(sql`INSERT INTO base.cm__products (org_id, id, legacy_id, handle, title)
    VALUES (${orgId}, ${id}, ${legacyId}, ${"proof-" + id}, ${id})`);
}

export async function runtimeProof(url: string, role: string) {
  await checkLogin(url, role);
  const { pool, db } = createDb(url, 1);
  const a = { orgId: randomUUID(), id: randomUUID() };
  const b = { orgId: randomUUID(), id: randomUUID() };
  const created: typeof a[] = [];
  const read = ({ orgId }: typeof a) => withTx(db, async (tx) =>
    (await tx.execute(sql`SELECT org_id AS "orgId", id, title FROM base.cm__products WHERE id IN (${a.id}, ${b.id})`)).rows, { orgId });
  try {
    for (const fixture of [a, b]) {
      const { orgId, id } = fixture;
      const digest = randomBytes(32).toString("hex");
      await withTx(db, async (tx) => {
        await tx.execute(sql`INSERT INTO base.orgs (id, name) VALUES (${orgId}, 'Runtime proof')`);
        await tx.execute(sql`INSERT INTO base.cm__shops (org_id, name, currency, country, storefront_token_sha256)
          VALUES (${orgId}, 'Runtime proof', 'USD', 'US', ${digest})`);
        await insert(tx, orgId, id, 1);
      }, { orgId });
      created.push(fixture);
    }
    assert.deepEqual(await read(a), [{ ...a, title: a.id }]);
    assert.deepEqual(await read(b), [{ ...b, title: b.id }]);
    const update = await withTx(db, (tx) => tx.execute(sql`
      UPDATE base.cm__products SET title = 'changed' WHERE id = ${a.id} RETURNING id`), { orgId: b.orgId });
    assert.equal(update.rows.length, 0);
    const unscoped = await withTx(db, (tx) => tx.execute(sql`SELECT id FROM base.cm__products LIMIT 1`));
    assert.deepEqual(unscoped.rows, []);
    for (const orgId of [a.orgId, undefined]) {
      await assert.rejects(
        withTx(db, (tx) => insert(tx, b.orgId, randomUUID(), 2), { orgId }),
        (error: Error) => (error.cause as pg.DatabaseError)?.code === denied.code,
      );
    }
    assert.deepEqual(await read(a), [{ ...a, title: a.id }]);
  } finally {
    try {
      const cleanup = await Promise.allSettled(created.map(({ orgId }) => withTx(db, async (tx) => {
        await tx.execute(sql`DELETE FROM base.cm__products WHERE org_id = ${orgId}`);
        await tx.execute(sql`SET CONSTRAINTS ALL IMMEDIATE`);
        await tx.execute(sql`DELETE FROM base.cm__catalog_versions WHERE org_id = ${orgId}`);
        await tx.execute(sql`DELETE FROM base.cm__catalog_version_shards WHERE org_id = ${orgId}`);
        await tx.execute(sql`DELETE FROM base.cm__shops WHERE org_id = ${orgId}`);
        await tx.execute(sql`DELETE FROM base.orgs WHERE id = ${orgId}`);
      }, { orgId })));
      const failures = cleanup.filter(result => result.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Product proof cleanup failed");
    } finally {
      await pool.end();
    }
  }
}

if (import.meta.main) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL for the runtime login");
  await runtimeProof(url, process.env.ARCHWAY_DB_APP_USER || "commerce_app");
}
