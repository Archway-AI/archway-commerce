// Idempotent least-privilege PostgreSQL 18 bootstrap for self-hosted Docker Compose and single-host installs.
// Connects as the migrator/owner role (DATABASE_URL_UNPOOLED or DATABASE_URL), applies all core and installed
// module migrations, activates forced tenant RLS (db/activation/tenant_rls.sql), provisions a NOSUPERUSER
// NOBYPASSRLS runtime login (ARCHWAY_DB_APP_USER / ARCHWAY_DB_APP_PASSWORD), grants runtime privileges
// (db/activation/grant_app_role.sql), and revokes PUBLIC access to schemas, tables, sequences, and pre-org lookups.
//
// Usage:
//   DATABASE_URL_UNPOOLED=postgresql://postgres:...@db:5432/commerce \
//   ARCHWAY_DB_APP_USER=commerce_app \
//   ARCHWAY_DB_APP_PASSWORD=... \
//   node scripts/db-bootstrap-runtime.ts --expect-db commerce --expect-host db
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import pg from "pg";
import { appRoleGrant } from "../src/db/app-role-grant.ts";
import { columnRights, runtimeRights, sequenceRights, tableRights, updates } from "../src/db/runtime-grants.ts";
import { runMigrationFile, splitStatements } from "../src/db/migration-sql.ts";
import { loadCommerceMigrations } from "./lib/commerce-migrations.ts";
import { hostMatches, migrationTarget, openTarget } from "./lib/database-url.ts";
import { migrate, MigrationError } from "./lib/migrate.ts";

const ACTIVATION = new URL("../db/activation/", import.meta.url);
const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
const RESERVED_ROLES = new Set(["postgres", "public", "none"]);
const GLOBAL_RLS_EXCEPTIONS = [
  "cm__shops",
  "cm__schema_migrations",
  "cm__reconcile_schedule",
  "cm__shop_cron_schedule",
] as const;
const REQUIRED_RLS_TABLES = [
  "cm__orders",
  "cm__shop_secrets",
  "cm__shop_keys",
  "cm__console_bindings",
  "cm__platform_apps",
] as const;

export type BootstrapOptions = {
  url: string;
  appUser: string;
  appPassword: string;
  log?: (line: string) => void;
};

export type BootstrapReport = {
  applied: string[];
  upToDate: string[];
  appUser: string;
  rlsTables: number;
};

export function validateAppRoleName(name: string): string {
  if (!ROLE_NAME.test(name) || RESERVED_ROLES.has(name) || name.startsWith("pg_")) {
    throw new Error(`ARCHWAY_DB_APP_USER must be a non-reserved lowercase PostgreSQL role name (got "${name}")`);
  }
  return name;
}

export async function requirePostgres18(client: Pick<pg.Client, "query">): Promise<void> {
  const { rows } = await client.query("SELECT current_setting('server_version_num')::int AS n");
  if (Math.floor(rows[0].n / 10000) !== 18) throw new Error("PostgreSQL 18 is required");
}

/** Runs migrations, forces tenant RLS, provisions the least-privilege runtime role, and revokes PUBLIC access. */
export async function bootstrapRuntimeDatabase({ url, appUser, appPassword, log = () => {} }: BootstrapOptions): Promise<BootstrapReport> {
  const role = validateAppRoleName(appUser);
  if (!appPassword) throw new Error("ARCHWAY_DB_APP_PASSWORD must be set to a non-empty password");

  const client = new pg.Client({ connectionString: url });
  client.on("notice", () => {});
  try {
    await client.connect();
    await requirePostgres18(client);
    // 1. Apply all core and installed module migrations through the SHA-256 ledger.
    const report = await migrate(client, loadCommerceMigrations(), { log });

    // 2. Provision or reconcile the least-privilege NOSUPERUSER NOBYPASSRLS runtime login.
    // Never propagate raw SQL text so the password cannot appear in error messages or logs.
    const ident = client.escapeIdentifier(role);
    const literalName = client.escapeLiteral(role);
    const literalPassword = client.escapeLiteral(appPassword);
    try {
      await client.query(`
        DO $role$
        BEGIN
          IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = ${literalName}) THEN
            ALTER ROLE ${ident} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD ${literalPassword};
          ELSE
            CREATE ROLE ${ident} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS PASSWORD ${literalPassword};
          END IF;
        END
        $role$;
      `);
    } catch (error) {
      const code = (error as pg.DatabaseError)?.code ?? "unknown";
      throw new Error(`Could not provision least-privilege runtime role "${role}" (SQLSTATE ${code})`);
    }

    const memberships = await client.query(
      "SELECT 1 FROM pg_catalog.pg_auth_members WHERE member = (SELECT oid FROM pg_catalog.pg_roles WHERE rolname = $1) LIMIT 1",
      [role],
    );
    if (memberships.rowCount) throw new Error(`Runtime role "${role}" must not have role memberships`);

    // 3. Activate forced tenant row-level security with (SELECT base.archway_org_id()).
    await runMigrationFile(client, readFileSync(new URL("tenant_rls.sql", ACTIVATION), "utf8"));

    // 4. Revoke unintended PUBLIC access and grant scoped database, schema, table, and sequence access.
    const { rows: [dbRow] } = await client.query<{ db: string }>("SELECT current_database() AS db");
    const dbIdent = client.escapeIdentifier(dbRow.db);
    // Standalone activation owns its transaction. Bootstrap uses only its body so
    // a failed narrowing statement also rolls back all broad grants.
    const grants = splitStatements(appRoleGrant(role));
    if (!/\bBEGIN;$/i.test(grants.shift() ?? "") || grants.pop() !== "COMMIT;") {
      throw new Error("Expected grant_app_role.sql to wrap grants in one transaction");
    }
    await client.query("BEGIN");
    try {
      await client.query(`REVOKE ALL ON DATABASE ${dbIdent} FROM PUBLIC`);
      await client.query(`REVOKE CREATE, TEMP, CONNECT ON DATABASE ${dbIdent} FROM ${ident}`);
      await client.query(`GRANT CONNECT ON DATABASE ${dbIdent} TO ${ident}`);
      await client.query("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
      await client.query("REVOKE ALL ON SCHEMA base FROM PUBLIC");
      await client.query("REVOKE ALL ON ALL TABLES IN SCHEMA base FROM PUBLIC");
      await client.query("REVOKE ALL ON ALL SEQUENCES IN SCHEMA base FROM PUBLIC");
      // Reset direct rights, including grant options and column privileges, before replay.
      await client.query(`REVOKE ALL ON SCHEMA public, base FROM ${ident}`);
      await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA base FROM ${ident}`);
      await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA base FROM ${ident}`);
      const routines = await client.query(`
        SELECT p.oid::regprocedure AS signature FROM pg_proc p
        WHERE p.pronamespace='base'::regnamespace AND EXISTS (
          SELECT FROM aclexplode(p.proacl) a WHERE a.grantee=$1::regrole
        )`, [role]);
      for (const { signature } of routines.rows) {
        await client.query(`REVOKE ALL ON ROUTINE ${signature} FROM ${ident}`);
      }
      await client.query(`GRANT USAGE ON SCHEMA base TO ${ident}`);
      await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA base TO ${ident}`);
      // The migration ledger is read-only for the runtime role (used by tenant export manifests).
      await client.query(`REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE base.cm__schema_migrations FROM ${ident}`);
      await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA base TO ${ident}`);
      // 5. Apply explicit EXECUTE grants and narrow table and view writes before committing.
      await client.query(grants.join("\n"));
      // REVOKE only removes grants from the issuing grantor. Check effective
      // rights before committing in case another grantor still allows writes.
      const { rows: unexpected } = await client.query<{ privilege: string }>(`
        SELECT privilege FROM (VALUES ('TEMP'), ('CREATE')) AS db(privilege)
        WHERE has_database_privilege($1, current_database(), privilege)
      `, [role]);
      const { rows: grantsHeld } = await client.query<{
        relname: string; relkind: string; attname: string | null; privilege: string; held: boolean;
      }>(`
        WITH objects AS (
          SELECT oid, relname, relkind FROM pg_class
          WHERE relnamespace = 'base'::regnamespace AND relkind IN ('r','p','v','m','f','S')
        )
        SELECT relname, relkind, NULL::name AS attname, privilege,
          has_table_privilege($1, oid, privilege) AS held
        FROM objects CROSS JOIN unnest($2::text[]) AS rights(privilege)
        WHERE relkind <> 'S'
        UNION ALL
        SELECT relname, relkind, NULL, privilege, has_sequence_privilege($1, oid, privilege)
        FROM objects CROSS JOIN unnest($3::text[]) AS rights(privilege)
        WHERE relkind = 'S'
        UNION ALL
        SELECT relname, relkind, attname, privilege, has_column_privilege($1, objects.oid, attnum, privilege)
        FROM objects JOIN pg_attribute ON attrelid = objects.oid
        CROSS JOIN unnest($4::text[]) AS rights(privilege)
        WHERE relkind <> 'S' AND attnum > 0 AND NOT attisdropped
      `, [role, tableRights, sequenceRights, columnRights]);
      const violations = unexpected.map(row => row.privilege);
      for (const { relname, relkind, attname, privilege, held } of grantsHeld) {
        const target = attname === null ? relname : relname + "." + attname;
        const allowed = runtimeRights(relname, relkind).includes(privilege)
          || (privilege === "UPDATE" && updates.has(target));
        if (held !== allowed) violations.push(`${held ? "" : "missing "}${privilege} on ${target}`);
      }
      if (violations.length) {
        throw new Error(`Runtime role "${role}" has unexpected ${violations.join(", ")}`);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    }

    // 6. Revoke PUBLIC EXECUTE on every SECURITY DEFINER pre-org and system lookup function.
    await runMigrationFile(client, readFileSync(new URL("revoke_public_lookups.sql", ACTIVATION), "utf8"));

    // 7. Verify live catalog security posture before reporting success.
    const { rows: [rolePosture] } = await client.query<{
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
    }>(
      "SELECT rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_catalog.pg_roles WHERE rolname = $1",
      [role],
    );
    if (
      !rolePosture?.rolcanlogin
      || rolePosture.rolsuper
      || rolePosture.rolbypassrls
      || rolePosture.rolcreatedb
      || rolePosture.rolcreaterole
    ) {
      throw new Error(`Runtime role "${role}" failed least-privilege verification`);
    }

    const { rows: rlsAudit } = await client.query<{ relname: string; enforced: boolean }>(`
      SELECT c.relname::text AS relname, (c.relrowsecurity AND c.relforcerowsecurity) AS enforced
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'base'
        AND c.relkind IN ('r', 'p')
        AND (
          (
            starts_with(c.relname, 'cm__')
            AND c.relname <> ALL($1::text[])
            AND EXISTS (
              SELECT 1
              FROM pg_catalog.pg_attribute a
              WHERE a.attrelid = c.oid
                AND a.attname = 'org_id'
                AND a.atttypid = 'pg_catalog.uuid'::regtype
                AND a.attnum > 0
                AND NOT a.attisdropped
            )
          )
          OR c.relname = 'cm__platform_apps'
        )
      ORDER BY c.relname
    `, [GLOBAL_RLS_EXCEPTIONS]);
    const enforcedSet = new Set(rlsAudit.filter((r) => r.enforced).map((r) => r.relname));
    const missing = [...new Set([
      ...rlsAudit.filter((r) => !r.enforced).map((r) => r.relname),
      ...REQUIRED_RLS_TABLES.filter((name) => !enforcedSet.has(name)),
    ])].sort();
    if (missing.length) {
      throw new Error(`Forced tenant RLS missing on required tables: ${missing.join(", ")}`);
    }
    const forcedTablesCount = enforcedSet.size;

    const { rows: [privs] } = await client.query<{
      public_preorg: boolean;
      app_helper: boolean;
    }>(`
      SELECT
        has_function_privilege('public', 'base.cm_preorg_domain(text)', 'EXECUTE') AS public_preorg,
        has_function_privilege($1, 'base.archway_org_id()', 'EXECUTE') AS app_helper
    `, [role]);
    if (privs.public_preorg) throw new Error("PUBLIC still has EXECUTE on base.cm_preorg_domain(text)");
    if (!privs.app_helper) throw new Error(`Runtime role "${role}" lacks EXECUTE on base.archway_org_id()`);

    log(`bootstrap ok: role "${role}" (NOSUPERUSER NOBYPASSRLS), ${forcedTablesCount} forced RLS tables, PUBLIC lookups revoked`);
    return {
      applied: report.applied,
      upToDate: report.upToDate,
      appUser: role,
      rlsTables: forcedTablesCount,
    };
  } finally {
    await client.end();
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      "expect-db": { type: "string" },
      "expect-host": { type: "string" },
    },
  });
  const expectDb = values["expect-db"];
  const expectHost = values["expect-host"];
  if (!expectDb || !expectHost) {
    console.error("Pass --expect-db <database name> and --expect-host <host>");
    process.exit(1);
  }

  let url: string;
  let variable: string;
  let host: string;
  let database: string;
  try {
    ({ url, variable, host, database } = migrationTarget());
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }

  const mismatched = [
    database !== expectDb && `the database ${variable} names is not --expect-db "${expectDb}"`,
    !hostMatches(host, expectHost) && `the host the driver connects to is not --expect-host "${expectHost}"`,
  ].filter(Boolean);
  if (mismatched.length) {
    console.error(`Refusing to run: ${mismatched.join("; ")} (the URL's own values are not printed). Nothing was changed.`);
    process.exit(1);
  }
  console.log(`target ok: database "${expectDb}" on host "${expectHost}"`);

  const appUser = process.env.ARCHWAY_DB_APP_USER || "commerce_app";
  const appPassword = process.env.ARCHWAY_DB_APP_PASSWORD || "";
  if (!appPassword) {
    console.error("Set ARCHWAY_DB_APP_PASSWORD before running scripts/db-bootstrap-runtime.ts");
    process.exit(1);
  }

  // Verify connectivity via openTarget so URL secrets never leak on connection failure.
  try {
    const probe = await openTarget(() => new pg.Client({ connectionString: url }), variable);
    await probe.end();
  } catch (error) {
    console.error((error as Error).message);
    process.exit(1);
  }

  try {
    await bootstrapRuntimeDatabase({ url, appUser, appPassword, log: console.log });
  } catch (error) {
    if (error instanceof MigrationError) {
      console.error(error.message);
      process.exitCode = 1;
    } else {
      throw error;
    }
  }
}
