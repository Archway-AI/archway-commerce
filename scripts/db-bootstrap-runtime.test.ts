import assert from "node:assert/strict";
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
  let appHandle: ReturnType<typeof createDb> | undefined;
  let ownerHandle: ReturnType<typeof createDb> | undefined;

  t.after(async () => {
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

  // Re-running bootstrap is completely idempotent (simulates container restarts / upgrades).
  const second = await bootstrapRuntimeDatabase({ url: dbUrl, appUser, appPassword });
  assert.deepEqual(second.applied, []);
  assert.equal(second.rlsTables, first.rlsTables);

  ownerHandle = createDb(dbUrl, 2);
  const appUrl = new URL(dbUrl);
  appUrl.username = appUser;
  appUrl.password = appPassword;
  appHandle = createDb(appUrl.href, 2);

  // Posture gate accepts the bootstrapped runtime role and rejects the superuser migrator role.
  await assertTenantRlsPosture(appHandle.pool, { ARCHWAY_REQUIRE_TENANT_RLS: "1" });
  await assert.rejects(assertTenantRlsPosture(ownerHandle.pool, { ARCHWAY_REQUIRE_TENANT_RLS: "1" }), /NOSUPERUSER NOBYPASSRLS/);

  // Posture gate audits every base.cm__* tenant table with org_id uuid (not just a hardcoded 4-table list).
  await ownerHandle.pool.query("CREATE TABLE base.cm__bootstrap_rls_probe (org_id uuid NOT NULL)");
  await assert.rejects(
    assertTenantRlsPosture(appHandle.pool, { ARCHWAY_REQUIRE_TENANT_RLS: "1" }),
    /cm__bootstrap_rls_probe/,
  );
  // Re-running bootstrap activates forced RLS on the new tenant table and restores full posture.
  const third = await bootstrapRuntimeDatabase({ url: dbUrl, appUser, appPassword });
  assert.equal(third.rlsTables, first.rlsTables + 1);
  await assertTenantRlsPosture(appHandle.pool, { ARCHWAY_REQUIRE_TENANT_RLS: "1" });
  await ownerHandle.pool.query("DROP TABLE base.cm__bootstrap_rls_probe");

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
  for (const [org, name] of [[orgA, "Shop A"], [orgB, "Shop B"]] as const) {
    await ownerHandle.pool.query("INSERT INTO base.orgs (id, name) VALUES ($1, $2)", [org, name]);
    await ownerHandle.pool.query(
      "INSERT INTO base.cm__shops (org_id, name, currency, country, storefront_token_sha256) VALUES ($1, $2, 'USD', 'US', $3)",
      [org, name, randomBytes(32).toString("hex")],
    );
    await ownerHandle.pool.query(
      "INSERT INTO base.cm__products (org_id, id, legacy_id, handle, title) VALUES ($1, $2, 1, $3, $4)",
      [org, randomUUID(), `prod-${org.slice(0, 6)}`, name],
    );
  }
  assert.deepEqual((await appHandle.pool.query("SELECT org_id FROM base.cm__products")).rows, []);
  const seenA = await withTx(appHandle.db, async (tx) => (await tx.execute<{ org_id: string }>(sql`SELECT org_id FROM base.cm__products`)).rows, { orgId: orgA });
  assert.deepEqual(seenA, [{ org_id: orgA }]);
  await assert.rejects(
    withTx(appHandle.db, (tx) => tx.execute(sql`INSERT INTO base.cm__products (org_id, id, legacy_id, handle, title) VALUES (${orgB}, ${randomUUID()}, 2, 'intruder', 'Intruder')`), { orgId: orgA }),
    (error: Error) => (error.cause as pg.DatabaseError)?.code === "42501",
  );
});
