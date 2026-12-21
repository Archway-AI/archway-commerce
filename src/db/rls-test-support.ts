// Shared harness for running app code under a NOSUPERUSER NOBYPASSRLS Postgres role while keeping setup and assertions on the admin role.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import type pg from "pg";
import { testDatabase } from "../checkout/test-support.ts";
import { appRoleGrant } from "./app-role-grant.ts";
import { createDb } from "./client.ts";

export type AdminDb = Awaited<ReturnType<typeof testDatabase>>;
export type AppDb = ReturnType<typeof createDb>;

export const isPolicyViolation = (error: unknown): boolean =>
  error instanceof Error && (error as pg.DatabaseError).code === "42501" && /row-level security policy/.test(error.message);

export function restrictedConnection(url: string, role: string, password: string, max = 5): AppDb {
  const connection = new URL(url);
  connection.username = role;
  connection.password = password;
  return createDb(connection.href, max);
}

export async function assertRestricted(pool: pg.Pool, role: string): Promise<void> {
  const { rows } = await pool.query("select current_user as role, rolsuper, rolbypassrls from pg_roles where rolname = current_user");
  assert.deepEqual(rows, [{ role, rolsuper: false, rolbypassrls: false }]);
}

export async function grantAppRole(pool: pg.Pool, role: string): Promise<void> {
  // The lock serialises this with test-app-role's own grant (TEST_APP_ROLE=restricted): two such GRANTs at once on one database fail.
  await pool.query(`
    select pg_advisory_xact_lock(7330733);
    grant usage on schema base to ${role};
    grant select, insert, update, delete on all tables in schema base to ${role};
    grant usage, select on all sequences in schema base to ${role};
    ${appRoleGrant(role)}
  `);
}

/**
 * Creates a throwaway NOSUPERUSER NOBYPASSRLS login role on `admin`, connects a Drizzle/pg handle as that role,
 * and tears down the role and database after the test.
 */
export async function makeAppRole(
  t: TestContext,
  admin: AdminDb,
  opts: { grantAll?: boolean; max?: number } = {},
): Promise<{ role: string; roleDb: AppDb }> {
  const role = `commerce_rls_app_${randomBytes(8).toString("hex")}`;
  const password = randomBytes(32).toString("hex");
  const roleDb = restrictedConnection(admin.url, role, password, opts.max ?? 1);
  let created = false;
  t.after(async () => {
    try {
      await roleDb.pool.end();
      if (created) await admin.pool.query(`reassign owned by ${role} to current_user; drop owned by ${role}; drop role ${role}`);
    } finally {
      await admin.drop();
    }
  });
  // Do not propagate server error fields that can include the CREATE ROLE statement.
  try {
    await admin.pool.query(`create role ${role} login nosuperuser nobypassrls password '${password}'`);
    created = true;
  } catch (error) {
    throw new Error(`Could not create the RLS test login (SQLSTATE ${(error as pg.DatabaseError).code})`);
  }
  if (opts.grantAll) {
    await grantAppRole(admin.pool, role);
    await assertRestricted(roleDb.pool, role);
  }
  return { role, roleDb };
}

/** Opens a throwaway test database with an admin handle (setup/assertions) and a restricted app role handle (code under test). */
export async function restrictedTestDatabase(
  t: TestContext,
  tag: string,
  opts: { max?: number; seeded?: boolean } = {},
): Promise<{ admin: AdminDb; app: AppDb; role: string }> {
  const admin = await testDatabase(tag, { seeded: opts.seeded });
  const { role, roleDb } = await makeAppRole(t, admin, { grantAll: true, max: opts.max ?? 5 });
  return { admin, app: roleDb, role };
}
