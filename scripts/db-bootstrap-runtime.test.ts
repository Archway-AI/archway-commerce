import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { capturePrivileges } from "./db-privileges-snapshot.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import pg from "pg";
import { createDb, withTx } from "../src/db/client.ts";
import { assertTenantRlsPosture } from "../src/db/org-scope.ts";
import { inventory, policyGaps } from "../src/db/tenant-rls-catalog-test-support.ts";
import { bootstrapRuntimeDatabase, validateAppRoleName } from "./db-bootstrap-runtime.ts";

const base = process.env.DATABASE_URL;
if (!base) throw new Error("Set DATABASE_URL (e.g. postgres://postgres:dev@127.0.0.1:54418/commerce)");

const withDatabase = (name: string) => {
  const next = new URL(base);
  next.pathname = `/${name}`;
  return next.toString();
};

test("validateAppRoleName accepts plain runtime identifiers and rejects reserved or superuser names", () => {
  assert.equal(validateAppRoleName("commerce_app"), "commerce_app");
  for (const bad of ["postgres", "public", "pg_monitor", "UpperCase", "bad-name", ""]) {
    assert.throws(() => validateAppRoleName(bad), /ARCHWAY_DB_APP_USER/);
  }
});

test("bootstrapRuntimeDatabase migrates, activates canonical RLS, provisions a NOSUPERUSER NOBYPASSRLS login, and is idempotent", async (t) => {
  const suffix = `${process.pid}_${randomBytes(3).toString("hex")}`;
  const dbName = `${new URL(base).pathname.slice(1)}_boot_${suffix}`;
  const appUser = `cm_boot_app_${suffix}`;
  const appPassword = randomBytes(24).toString("hex");
  const admin = new pg.Client({ connectionString: withDatabase("postgres") });
  await admin.connect();
  let catalog: pg.Client | undefined;
  let appHandle: ReturnType<typeof createDb> | undefined;
  let ownerHandle: ReturnType<typeof createDb> | undefined;

  t.after(async () => {
    await catalog?.end().catch(() => {});
    await appHandle?.pool.end().catch(() => {});
    await ownerHandle?.pool.end().catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${admin.escapeIdentifier(dbName)} WITH (FORCE)`).catch(() => {});
    await admin.query(`DROP ROLE IF EXISTS ${admin.escapeIdentifier(appUser)}`).catch(() => {});
    await admin.end().catch(() => {});
  });

  await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(dbName)}`);
  const dbUrl = withDatabase(dbName);

  const first = await bootstrapRuntimeDatabase({ url: dbUrl, appUser, appPassword });
  assert.ok(first.applied.length > 0);
  assert.ok(first.rlsTables >= 200);

  catalog = new pg.Client({ connectionString: dbUrl });
  await catalog.connect();
  const fresh = await capturePrivileges(catalog, appUser);
  assert.equal(fresh, readFileSync(new URL("../db/privileges.json", import.meta.url), "utf8"));
  await catalog.query(`GRANT TEMP ON DATABASE ${catalog.escapeIdentifier(dbName)} TO ${catalog.escapeIdentifier(appUser)}`);

  await catalog.query("BEGIN");
  try {
    await catalog.query("CREATE TABLE base.privilege_future_probe (id integer); CREATE SEQUENCE base.privilege_future_sequence");
    const probe = await catalog.query("SELECT has_table_privilege($1, 'base.privilege_future_probe', 'SELECT') AS table_read, has_sequence_privilege($1, 'base.privilege_future_sequence', 'USAGE') AS sequence_use", [appUser]);
    assert.deepEqual(probe.rows[0], { table_read: false, sequence_use: false });
  } finally { await catalog.query("ROLLBACK"); }
  assert.equal(await capturePrivileges(catalog, appUser), fresh);

  // Each mutation is visible to the same catalog connection and must be rejected.
  const escapedRole = catalog.escapeIdentifier(appUser);
  const escapedDb = catalog.escapeIdentifier(dbName);
  const driftRole = catalog.escapeIdentifier(`drift_${suffix}`);
  const driftCases: [string, string][] = [
    ["owner", `CREATE ROLE ${driftRole}; ALTER TABLE base.cm__products OWNER TO ${driftRole}`],
    ["membership", `CREATE ROLE ${driftRole}; GRANT ${driftRole} TO ${escapedRole}`],
    ["TEMP", `GRANT TEMP ON DATABASE ${escapedDb} TO ${escapedRole}`],
    ["view", `GRANT UPDATE ON base.cm__payment_acceptance_v TO ${escapedRole}`],
    ["table", `GRANT UPDATE ON base.cm__market_catalog_exclusions TO ${escapedRole}`],
    ["column", `GRANT UPDATE (title) ON base.cm__products TO ${escapedRole}`],
    ["missing grant", `REVOKE SELECT ON base.cm__products FROM ${escapedRole}`],
    ["defaults", `ALTER DEFAULT PRIVILEGES IN SCHEMA base GRANT SELECT ON TABLES TO ${escapedRole}`],
    ["force RLS", `ALTER TABLE base.cm__products NO FORCE ROW LEVEL SECURITY`],
    ["definer path", `ALTER FUNCTION base.cm_preorg_domain(text) SET search_path = public`],
    ["PUBLIC execute", `GRANT EXECUTE ON FUNCTION base.cm_preorg_domain(text) TO PUBLIC`],
  ];
  // Restore the intentional TEMP leak before probing each isolated mutation.
  await catalog.query(`REVOKE TEMP ON DATABASE ${escapedDb} FROM ${escapedRole}`);
  for (const [label, change] of driftCases) {
    await catalog.query("BEGIN");
    try {
      await catalog.query(change);
      let captured: string | undefined;
      try { captured = await capturePrivileges(catalog, appUser); } catch { /* contract rejection */ }
      assert.notEqual(captured, fresh, `${label} drift must be rejected`);
    } finally { await catalog.query("ROLLBACK"); }
    assert.equal(await capturePrivileges(catalog, appUser), fresh, `${label} rollback`);
  }
  await catalog.query(`GRANT TEMP ON DATABASE ${escapedDb} TO ${escapedRole}`);

  // Re-running bootstrap is completely idempotent (simulates container restarts / upgrades).
  const second = await bootstrapRuntimeDatabase({ url: dbUrl, appUser, appPassword });
  assert.deepEqual(second.applied, []);
  assert.equal(second.rlsTables, first.rlsTables);
  assert.equal(await capturePrivileges(catalog, appUser), fresh);

  ownerHandle = createDb(dbUrl, 2);
  const appUrl = new URL(dbUrl);
  appUrl.username = appUser;
  appUrl.password = appPassword;
  appHandle = createDb(appUrl.href, 2);

  // Posture gate accepts the bootstrapped runtime role and rejects the superuser migrator role.
  await assertTenantRlsPosture(appHandle.pool, { ARCHWAY_REQUIRE_TENANT_RLS: "1" });
  await assert.rejects(assertTenantRlsPosture(ownerHandle.pool, { ARCHWAY_REQUIRE_TENANT_RLS: "1" }), /NOSUPERUSER NOBYPASSRLS/);

  // Every tenant table carries canonical (SELECT base.archway_org_id()) policy with zero gaps.
  assert.deepEqual(policyGaps(await inventory(ownerHandle.pool)), []);

  // Runtime role cannot mutate the migration ledger or delete protected tombstones, and enforces tenant isolation.
  await assert.rejects(
    appHandle.pool.query("INSERT INTO base.cm__schema_migrations (name, checksum) VALUES ('9999_fake.sql', repeat('0', 64))"),
    { code: "42501" },
  );
  assert.ok((await appHandle.pool.query("SELECT count(*)::int AS n FROM base.cm__schema_migrations")).rows[0].n > 0);
  await assert.rejects(appHandle.pool.query("DELETE FROM base.cm__console_bindings"), { code: "42501" });

  // Tenant isolation works end-to-end as the bootstrapped runtime login.
  const orgA = randomUUID();
  const orgB = randomUUID();
  const productA = randomUUID();
  const productB = randomUUID();
  const identity = await appHandle.pool.query("SELECT session_user AS session, current_user AS current, row_security_active('base.cm__products') AS active");
  assert.deepEqual(identity.rows[0], { session: appUser, current: appUser, active: true });
  for (const [org, name] of [[orgA, "Shop A"], [orgB, "Shop B"]] as const) {
    await ownerHandle.pool.query("INSERT INTO base.orgs (id, name) VALUES ($1, $2)", [org, name]);
    await ownerHandle.pool.query(
      "INSERT INTO base.cm__shops (org_id, name, currency, country, storefront_token_sha256) VALUES ($1, $2, 'USD', 'US', $3)",
      [org, name, randomBytes(32).toString("hex")],
    );
    await withTx(appHandle.db, (tx) => tx.execute(sql`INSERT INTO base.cm__products (org_id, id, legacy_id, handle, title) VALUES (${org}, ${org === orgA ? productA : productB}, 1, ${`prod-${org.slice(0, 6)}`}, ${name})`), { orgId: org });
  }
  assert.deepEqual((await appHandle.pool.query("SELECT org_id FROM base.cm__products")).rows, []);
  const seenA = await withTx(appHandle.db, async (tx) => (await tx.execute<{ org_id: string }>(sql`SELECT org_id FROM base.cm__products`)).rows, { orgId: orgA });
  assert.deepEqual(seenA, [{ org_id: orgA }]);
  const seenB = await withTx(appHandle.db, async (tx) => (await tx.execute<{ org_id: string }>(sql`SELECT org_id FROM base.cm__products`)).rows, { orgId: orgB });
  assert.deepEqual(seenB, [{ org_id: orgB }]);
  const updated = await withTx(appHandle.db, (tx) => tx.execute(sql`UPDATE base.cm__products SET title = 'changed' WHERE id = ${productA} RETURNING id`), { orgId: orgB });
  assert.equal(updated.rows.length, 0);
  const readback = await withTx(appHandle.db, (tx) => tx.execute<{ id: string; title: string }>(sql`SELECT id, title FROM base.cm__products WHERE id = ${productA}`), { orgId: orgA });
  assert.deepEqual(readback.rows, [{ id: productA, title: 'Shop A' }]);
  await assert.rejects(appHandle.pool.query("CREATE TEMP TABLE denied_temp (id int)"), { code: "42501" });
  await assert.rejects(appHandle.pool.query("INSERT INTO base.cm__products (org_id, id, legacy_id, handle, title) VALUES ($1, $2, 3, 'unscoped', 'Unscoped')", [orgA, randomUUID()]), { code: "42501" });
  await assert.rejects(
    withTx(appHandle.db, (tx) => tx.execute(sql`INSERT INTO base.cm__products (org_id, id, legacy_id, handle, title) VALUES (${orgB}, ${randomUUID()}, 2, 'intruder', 'Intruder')`), { orgId: orgA }),
    (error: Error) => (error.cause as pg.DatabaseError)?.code === "42501",
  );
});
