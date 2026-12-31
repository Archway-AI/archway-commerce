import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { capture, compare, differences, migrator, renderRoles, snapshot } from "./db-privileges-snapshot.ts";
import { assertSecurityContract, type Manifest } from "./lib/privilege-contract.ts";
import { withFixture } from "./lib/privilege-fixture.ts";
import { runtimeProof } from "./runtime-proof.ts";
import { runtimeCallers } from "./runtime-callers.ts";
import { test } from "node:test";
import pg from "pg";
import { createDb } from "../src/db/client.ts";
import { assertTenantRlsPosture } from "../src/db/org-scope.ts";
import { bootstrapRuntimeDatabase, validateAppRoleName } from "./db-bootstrap-runtime.ts";

const base = process.env.DATABASE_URL;
if (!base) throw new Error("Set DATABASE_URL (e.g. postgres://postgres:dev@127.0.0.1:54418/commerce)");

test("validateAppRoleName accepts plain runtime identifiers and rejects reserved or superuser names", () => {
  assert.equal(validateAppRoleName("commerce_app"), "commerce_app");
  for (const bad of ["postgres", "public", "pg_monitor", "UpperCase", "bad-name", ""]) {
    assert.throws(() => validateAppRoleName(bad), /ARCHWAY_DB_APP_USER/);
  }
});

test("catalog aliases apply to principals only", () => {
  const aliases = new Map([[11, "migrator"], [22, "commerce_app"]]);
  for (const name of ["migrator", "commerce_app", "same_as_login"]) {
    const row = { owner: 11, relname: name, acl: [[11, "0", "SELECT", false]] };
    renderRoles(row, aliases, name);
    assert.deepEqual(row, { owner: "migrator", relname: name, acl: [["migrator", "PUBLIC", "SELECT", false]] });
    assert.throws(() => renderRoles({ owner: 33 }, aliases, name), /owner: unexpected role/);
    assert.throws(() => renderRoles({ acl: [[11, 33, "SELECT", false]] }, aliases, name), /grantee: unexpected role/);
  }
});

function contractProbes(fresh: Manifest) {
  const relation = (s: Manifest, name: string) => s.relations.find(r => r.relname === name)!;
  const definer = (s: Manifest) => s.routines.find(r => r.prosecdef)!;
  const cases: [string, (s: Manifest) => void][] = [
    ["sequences", s => { s.relations = s.relations.filter(r => r.relkind !== "S") }],
    ["loyalty", s => { s.relations = s.relations.filter(r => !r.relname.includes("mod_loyalty")) }],
    ["public schema", s => s.schemas.pop()],
    ["schema writer", s => s.schemas[0].acl.push(["migrator", "PUBLIC", "CREATE", false])],
    ["extra grantee", s => relation(s, "cm__products").acl.push(["migrator", "PUBLIC", "SELECT", false])],
    ["grant option", s => { definer(s).acl[0][3] = true }],
    ["missing column", s => s.columns.pop()],
    ["missing view column", s => {
      s.columns = s.columns.filter(c => c.relname !== "cm__payment_acceptance_v" || c.attname !== "org_id");
    }],
    ["duplicate view column", s => {
      s.columns.push(s.columns.find(c => c.relname === "cm__payment_acceptance_v")!);
    }],
    ["sequence update", s => { s.relations.find(r => r.relkind === "S")!.effective[2] = true }],
    ["view", s => { relation(s, "cm__payment_acceptance_v").reloptions = null }],
    ["wrong kind", s => { relation(s, "orgs").relkind = "v" }],
    ["enabled", s => { relation(s, "orgs").relrowsecurity = true }],
    ["forced", s => { relation(s, "orgs").relforcerowsecurity = true }],
    ["definer arguments", s => { definer(s).arguments = "x integer" }],
    ["helper owner", s => { s.routines[0].owner = "commerce_app" }],
    ["helper path", s => { s.routines[0].proconfig = null }],
    ["helper default", s => { s.routines[0].public_execute = false }],
    ["missing direct execute", s => { definer(s).acl = definer(s).acl.filter(a => a[1] !== "commerce_app") }],
    ["policy", s => { s.policies.find(t => t.policies.length)!.policies[0].permissive = false }],
    ["malformed defaults", s => Reflect.set(s, "defaults", {})],
    ["old format", s => { s.version = 1 }],
  ];
  for (const [name, mutate] of cases) {
    const changed = structuredClone(fresh);
    mutate(changed);
    assert.throws(() => assertSecurityContract(changed), assert.AssertionError, name);
  }
}

async function probeDefaults(catalog: pg.Client, app: string, owner: string) {
  await catalog.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
  try {
    assert.equal((await catalog.query("SELECT current_user AS creator")).rows[0].creator, owner);
    await catalog.query(`
      CREATE TABLE base.future_table (id integer);
      CREATE VIEW base.future_view WITH (security_invoker=true) AS SELECT id FROM base.future_table;
      CREATE SEQUENCE base.future_sequence;
      CREATE FUNCTION base.future_function() RETURNS int LANGUAGE sql SECURITY INVOKER AS 'SELECT 1'`);
    const { rows } = await catalog.query(`
      SELECT relname, relacl IS NULL AS builtin,
        NOT EXISTS (SELECT FROM aclexplode(coalesce(relacl,acldefault(
          CASE WHEN relkind='S' THEN 's'::"char" ELSE 'r'::"char" END,relowner))) x
          WHERE x.grantee IN (0,$1::regrole::oid)) AS private,
        CASE WHEN relkind='S' THEN has_sequence_privilege($1::regrole::oid,oid,'SELECT,USAGE,UPDATE')
          ELSE has_table_privilege($1::regrole::oid,oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
        END AS access FROM pg_class WHERE relnamespace='base'::regnamespace
        AND relname IN ('future_table','future_sequence','future_view')`, [app]);
    assert.equal(rows.length, 3);
    for (const row of rows) assert.ok(row.builtin && row.private && !row.access, row.relname);
    const fn = await catalog.query(`SELECT proacl IS NULL AS builtin, prosecdef,
      has_function_privilege($1::regrole::oid,oid,'EXECUTE') AS app,
      has_function_privilege(0::oid,oid,'EXECUTE') AS public
      FROM pg_proc WHERE oid='base.future_function()'::regprocedure`, [app]);
    assert.deepEqual(fn.rows, [{ builtin: true, prosecdef: false, app: true, public: true }]);
  } finally {
    await catalog.query("ROLLBACK");
  }
}

test("fresh PostgreSQL 18 bootstrap, transactional drift, replay and runtime callers", async () => {
  const baseline = readFileSync(new URL("../db/privileges.json", import.meta.url), "utf8");
  await withFixture(base!, async (catalog, dbUrl, appUser, appPassword, first) => {
    assert.ok(first.applied.length > 0 && first.rlsTables >= 200);
    const owner = migrator(dbUrl);
    await assert.rejects(snapshot(catalog, appUser, appUser), /distinct runtime and migration roles/);
    const verify = () => snapshot(catalog, appUser, owner, baseline);
    const fresh = await verify();
    await catalog.query("SET search_path = base, public");
    try {
      assert.equal(await snapshot(catalog, appUser, owner), fresh);
    } finally {
      await catalog.query("RESET search_path");
    }
    const reference: Manifest = JSON.parse(fresh);
    contractProbes(reference);
    await probeDefaults(catalog, appUser, owner);
    await verify();

    const escapedRole = catalog.escapeIdentifier(appUser);
    const escapedDb = catalog.escapeIdentifier(decodeURIComponent(new URL(dbUrl).pathname.slice(1)));
    const drift = catalog.escapeIdentifier("drift_" + appUser);
    const domain = "base.cm_preorg_domain(p_host text)";
    const cases: [string, string, string, unknown][] = [
      [`GRANT TEMP ON DATABASE ${escapedDb} TO ${escapedRole}`, "database", "temp", true],
      [`GRANT UPDATE ON base.cm__payment_acceptance_v TO ${escapedRole}`, "base.cm__payment_acceptance_v", "effective", [true, false, true, false, false, false, false, false]],
      [`GRANT UPDATE ON base.cm__market_catalog_exclusions TO ${escapedRole}`, "base.cm__market_catalog_exclusions", "effective", [true, true, true, true, false, false, false, false]],
      [`GRANT UPDATE (org_id) ON base.cm__reverse_deliveries TO ${escapedRole}`, "base.cm__reverse_deliveries.org_id", "effective", [true, true, true, false]],
      [`REVOKE SELECT ON base.cm__products FROM ${escapedRole}`, "base.cm__products", "effective", [false, true, true, true, false, false, false, false]],
      [`ALTER DEFAULT PRIVILEGES IN SCHEMA base GRANT SELECT ON TABLES TO ${escapedRole}`, "defaults.migrator.base.r", "kind", "r"],
      ["ALTER TABLE base.cm__products NO FORCE ROW LEVEL SECURITY", "base.cm__products", "relforcerowsecurity", false],
      ["ALTER FUNCTION base.cm_preorg_domain(text) SET search_path = public", domain, "proconfig", ["search_path=public"]],
      ["GRANT EXECUTE ON FUNCTION base.cm_preorg_domain(text) TO PUBLIC", domain, "public_execute", true],
    ];
    for (const [sql, object, field, value] of cases) {
      await catalog.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      try {
        await catalog.query(sql);
        const actual = await capture(catalog, appUser, owner);
        const delta = differences(reference, actual);
        const entry = delta.find(d => d.object === object && d.field === field);
        assert.ok(entry, JSON.stringify(delta).slice(0, 900));
        assert.deepEqual(entry.actual, value, object + "." + field);
        if (field === "effective" && object.endsWith(".org_id")) {
          assert.deepEqual(entry.expected, [true, true, false, false]);
          assert.deepEqual(delta.find(d => d.object === object && d.field === "acl")?.actual, [["migrator", "commerce_app", "UPDATE", false]]);
        }
        assert.throws(() => compare(fresh, actual), { message: "Privilege drift: " + JSON.stringify(delta).slice(0, 2400) });
      } finally { await catalog.query("ROLLBACK"); }
      await verify();
    }
    for (const [change, reason] of [
      [`ALTER TABLE base.cm__products OWNER TO ${drift}`, /^Error: base\.cm__products\.owner: unexpected role/],
      [`GRANT ${drift} TO ${escapedRole}`, /^Error: memberships\.role: unexpected role/],
    ] as const) {
      await catalog.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      try {
        await catalog.query(`CREATE ROLE ${drift}; ${change}`);
        await assert.rejects(capture(catalog, appUser, owner), reason);
      } finally { await catalog.query("ROLLBACK"); }
      await verify();
    }
    // A missing activation target fails after the broad table grant. Its rollback
    // must preserve even a deliberately withdrawn, normally allowed SELECT.
    await catalog.query(`REVOKE SELECT ON base.cm__products FROM ${escapedRole};
    ALTER FUNCTION base.cm_count_discount_code_use(uuid, text, integer, smallint) RENAME TO narrowing_probe`);
    try {
      await assert.rejects(bootstrapRuntimeDatabase({ url: dbUrl, appUser, appPassword }), {
        code: "42883", message: /cm_count_discount_code_use/,
      });
      const prior = await catalog.query(`SELECT
      has_table_privilege($1, 'base.cm__products', 'SELECT') AS read,
      has_table_privilege($1, 'base.cm__market_catalog_exclusions', 'UPDATE') AS update,
      has_table_privilege($1, 'base.cm__shipping_label_ledger', 'DELETE') AS delete`, [appUser]);
      assert.deepEqual(prior.rows[0], { read: false, update: false, delete: false });
    } finally {
      await catalog.query(`ALTER FUNCTION base.narrowing_probe(uuid, text, integer, smallint) RENAME TO cm_count_discount_code_use;
      GRANT SELECT ON base.cm__products TO ${escapedRole}`);
    }
    await verify();

    await catalog.query(`
    GRANT CREATE, TEMP ON DATABASE ${escapedDb} TO ${escapedRole};
    GRANT CREATE ON SCHEMA base TO ${escapedRole};
    GRANT UPDATE ON ALL SEQUENCES IN SCHEMA base TO ${escapedRole};
    GRANT TRUNCATE ON ALL TABLES IN SCHEMA base TO ${escapedRole};
    GRANT UPDATE ON base.cm__market_catalog_exclusions, base.cm__payment_acceptance_v TO ${escapedRole};
    GRANT UPDATE (org_id) ON base.cm__reverse_deliveries TO ${escapedRole};
    GRANT SELECT ON base.cm__products TO ${escapedRole} WITH GRANT OPTION`);
    const hasTemp = async () => (await catalog.query(
      "SELECT has_database_privilege($1, current_database(), 'TEMP') AS allowed", [appUser],
    )).rows[0].allowed;
    const priorGrants = await catalog.query(`
    SELECT bool_and(has_table_privilege($1,c.oid,'TRUNCATE')) AS truncate,
      has_database_privilege($1,current_database(),'CREATE') AS create,
      (SELECT bool_and(has_sequence_privilege($1,s.oid,'UPDATE')) FROM pg_class s
        WHERE s.relnamespace='base'::regnamespace AND s.relkind='S') AS update
    FROM pg_class c WHERE c.relnamespace='base'::regnamespace AND c.relkind IN ('r','v')`, [appUser]);
    assert.deepEqual(priorGrants.rows, [{ truncate: true, create: true, update: true }]);
    assert.equal(await hasTemp(), true);
    await assert.rejects(promisify(execFile)(process.execPath, ["scripts/db-privileges-snapshot.ts", "--check"], {
      env: { ...process.env, DATABASE_URL: dbUrl, ARCHWAY_DB_APP_USER: appUser }, timeout: 30000,
    }), /Privilege drift: .*"object":"database","field":"temp","expected":false,"actual":true/);
    assert.equal(await hasTemp(), true);
    const second = await bootstrapRuntimeDatabase({ url: dbUrl, appUser, appPassword });
    assert.deepEqual(second.applied, []);
    assert.equal(second.rlsTables, first.rlsTables);
    assert.equal(await hasTemp(), false);

    await verify();
    const appUrl = new URL(dbUrl);
    appUrl.username = appUser;
    appUrl.password = appPassword;
    // A login with no DDL rights can audit a supplied database for its configured owner.
    const audit = await promisify(execFile)(process.execPath, ["scripts/db-privileges-snapshot.ts", "--check", "--migrator", owner], {
      env: { ...process.env, DATABASE_URL: appUrl.href, ARCHWAY_DB_APP_USER: appUser }, timeout: 30000,
    });
    assert.match(audit.stdout, /matches PostgreSQL 18/);
    const app = new pg.Client({ connectionString: appUrl.href });
    await app.connect();
    try {
      assert.ok((await app.query("SELECT count(*)::int AS n FROM base.cm__schema_migrations")).rows[0].n > 0);
      await assert.rejects(
        app.query("INSERT INTO base.cm__schema_migrations (name, checksum) VALUES ('9999_fake.sql', repeat('0', 64))"),
        { code: "42501" },
      );
    } finally {
      await app.end();
    }
    await runtimeProof(appUrl.href, appUser);
    await runtimeCallers(appUrl.href);

    const ownerHandle = createDb(dbUrl, 2);
    const appHandle = createDb(appUrl.href, 2);
    try {
      // Posture gate accepts the bootstrapped runtime role and rejects the superuser migrator role.
      await assertTenantRlsPosture(appHandle.pool, { ARCHWAY_REQUIRE_TENANT_RLS: "1" });
      await assert.rejects(assertTenantRlsPosture(ownerHandle.pool, { ARCHWAY_REQUIRE_TENANT_RLS: "1" }), /NOSUPERUSER NOBYPASSRLS/);

      // Posture gate audits every base.cm__* tenant table with org_id uuid (not just a hardcoded 4-table list).
      await ownerHandle.pool.query("CREATE TABLE base.cm__bootstrap_rls_probe (org_id uuid NOT NULL)");
      try {
        await assert.rejects(
          assertTenantRlsPosture(appHandle.pool, { ARCHWAY_REQUIRE_TENANT_RLS: "1" }),
          /cm__bootstrap_rls_probe/,
        );
        // Re-running bootstrap activates forced RLS on the new tenant table and restores full posture.
        const third = await bootstrapRuntimeDatabase({ url: dbUrl, appUser, appPassword });
        assert.equal(third.rlsTables, first.rlsTables + 1);
        await assertTenantRlsPosture(appHandle.pool, { ARCHWAY_REQUIRE_TENANT_RLS: "1" });
      } finally {
        await ownerHandle.pool.query("DROP TABLE IF EXISTS base.cm__bootstrap_rls_probe");
      }
    } finally {
      await appHandle.pool.end().catch(() => {});
      await ownerHandle.pool.end().catch(() => {});
    }
    await verify();

    // The database owner cannot revoke a grant issued by another grantor.
    await catalog.query(`CREATE ROLE ${drift}`);
    try {
      await catalog.query(`
        GRANT TEMP ON DATABASE ${escapedDb} TO ${drift} WITH GRANT OPTION;
        SET ROLE ${drift};
        GRANT TEMP ON DATABASE ${escapedDb} TO ${escapedRole};
        RESET ROLE`);
      await assert.rejects(bootstrapRuntimeDatabase({ url: dbUrl, appUser, appPassword }), /unexpected TEMP/);
      assert.equal(await hasTemp(), true);

      await catalog.query(`
        REVOKE TEMP ON DATABASE ${escapedDb} FROM ${drift} CASCADE;
        GRANT USAGE ON SCHEMA base TO ${drift};
        GRANT DELETE ON base.cm__schema_migrations TO ${drift} WITH GRANT OPTION;
        SET ROLE ${drift};
        GRANT DELETE ON base.cm__schema_migrations TO ${escapedRole};
        RESET ROLE`);
      assert.equal(await hasTemp(), false);
      await assert.rejects(
        bootstrapRuntimeDatabase({ url: dbUrl, appUser, appPassword }),
        /cm__schema_migrations.*DELETE|DELETE.*cm__schema_migrations/i,
      );
    } finally {
      await catalog.query(`RESET ROLE; DROP OWNED BY ${drift} CASCADE; DROP ROLE ${drift}`);
    }
  });
});
