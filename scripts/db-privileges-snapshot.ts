import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { inventory } from "../src/db/tenant-rls-catalog-test-support.ts";
import { requirePostgres18 } from "./db-bootstrap-runtime.ts";
import { withFixture } from "./lib/privilege-fixture.ts";
import {
  assertSecurityContract, columnRights, sequenceRights, sortAcl, tableRights, validateShape,
  type Manifest,
} from "./lib/privilege-contract.ts";

const path = new URL("../db/privileges.json", import.meta.url);

function applicationObject(catalog: string, alias: string) {
  return `NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='${catalog}'::regclass
    AND d.objid=${alias}.oid AND d.deptype='e')`;
}
const namespaces = `SELECT oid,nspname,nspowner,nspacl FROM pg_namespace ns
  WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' AND ${applicationObject("pg_namespace", "ns")}`;
const relations = `WITH objects AS (
  SELECT c.*, n.nspname AS schema FROM pg_class c JOIN (${namespaces}) n ON n.oid=c.relnamespace
  WHERE c.relkind IN ('r','p','v','m','S','f') AND ${applicationObject("pg_class", "c")}
)`;

function acl(field: string, fallback?: string) {
  const source = fallback ? `coalesce(${field},${fallback})` : field;
  return `${field} IS NULL AS acl_null, (SELECT coalesce(json_agg(
    json_build_array(x.grantor,x.grantee,x.privilege_type,x.is_grantable)), '[]'::json)
    FROM aclexplode(${source}) x) AS acl`;
}

function effective(kind: string, rights: string[]) {
  const target = kind === "column" ? "c.oid,a.attnum" : "c.oid";
  return `ARRAY[${rights.map(p => `has_${kind}_privilege($1::oid,${target},'${p}')`).join(", ")}]`;
}

const queries = {
  role: `SELECT oid AS rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole,
    rolreplication, rolinherit FROM pg_roles WHERE oid=$1`,
  memberships: `SELECT member, roleid AS role, grantor, admin_option, inherit_option, set_option
    FROM pg_auth_members WHERE member=$1`,
  access: `SELECT oid AS role, pg_has_role($1::oid,oid,'MEMBER') AS member_access,
    pg_has_role($1::oid,oid,'USAGE') AS usable, pg_has_role($1::oid,oid,'SET') AS assumable
    FROM pg_roles WHERE oid<>$1 AND (pg_has_role($1::oid,oid,'MEMBER')
      OR pg_has_role($1::oid,oid,'USAGE') OR pg_has_role($1::oid,oid,'SET'))`,
  database: `SELECT datdba AS owner, ${acl("datacl", "acldefault('d',datdba)")},
    has_database_privilege($1::oid,oid,'CONNECT') AS connect,
    has_database_privilege($1::oid,oid,'CREATE') AS create,
    has_database_privilege($1::oid,oid,'TEMP') AS temp
    FROM pg_database WHERE datname=current_database()`,
  schemas: `SELECT nspname, nspowner AS owner, ${acl("nspacl", "acldefault('n',nspowner)")},
    has_schema_privilege($1::oid,oid,'USAGE') AS usage, has_schema_privilege($1::oid,oid,'CREATE') AS create
    FROM (${namespaces}) n ORDER BY nspname COLLATE "C"`,
  relations: `${relations} SELECT schema, relname, relkind, relowner AS owner,
    relrowsecurity, relforcerowsecurity, reloptions,
    (SELECT count(*)::int FROM pg_policy WHERE polrelid=c.oid) AS policy_count,
    ${acl("relacl", "acldefault(CASE WHEN relkind='S' THEN 's'::\"char\" ELSE 'r'::\"char\" END,relowner)")},
    CASE WHEN relkind='S' THEN ${effective("sequence", sequenceRights)}
      ELSE ${effective("table", tableRights)} END AS effective
    FROM objects c ORDER BY schema COLLATE "C",relname COLLATE "C"`,
  columns: `${relations} SELECT schema, relname, attname, ${acl("attacl")},
    ${effective("column", columnRights)} AS effective
    FROM objects c JOIN pg_attribute a ON a.attrelid=c.oid
    WHERE relkind <> 'S' AND attnum>0 AND NOT attisdropped
    ORDER BY schema COLLATE "C",relname COLLATE "C",attname COLLATE "C"`,
  routines: `SELECT nspname AS schema, proname, prokind, pg_get_function_identity_arguments(p.oid) AS arguments,
    proowner AS owner, prosecdef, proconfig, ${acl("proacl", "acldefault('f',proowner)")},
    has_function_privilege($1::oid,p.oid,'EXECUTE') AS app_execute,
    has_function_privilege(0::oid,p.oid,'EXECUTE') AS public_execute
    FROM pg_proc p JOIN (${namespaces}) n ON n.oid=p.pronamespace
    WHERE ${applicationObject("pg_proc", "p")}
    ORDER BY nspname COLLATE "C",proname COLLATE "C", prokind, pg_get_function_identity_arguments(p.oid) COLLATE "C"`,
  defaults: `SELECT defaclrole AS creator, n.nspname AS schema, defaclobjtype AS kind, ${acl("defaclacl")}
    FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid=d.defaclnamespace
    ORDER BY nspname COLLATE "C",defaclobjtype`,
};

export function objectName(section: string, row: pg.QueryResultRow) {
  switch (section) {
    case "schemas": return row.nspname;
    case "relations": return row.schema + "." + row.relname;
    case "columns": return row.schema + "." + row.relname + "." + row.attname;
    case "routines": return row.schema + "." + row.proname + "(" + row.arguments + ")";
    case "policies": return "policy." + row.name;
    case "defaults": return "defaults." + row.creator + "." + (row.schema ?? "*") + "." + row.kind;
    default: return section;
  }
}

export function renderRoles(row: pg.QueryResultRow, aliases: Map<number, string>, object: string) {
  function identity(oid: number, field: string) {
    const alias = aliases.get(Number(oid));
    if (!alias) throw new Error(`${object}.${field}: unexpected role (${typeof oid})`);
    return alias;
  }
  for (const key of ["owner", "rolname", "member", "role", "grantor", "creator"]) {
    if (Object.hasOwn(row, key)) row[key] = identity(row[key], key);
  }
  if (row.acl) {
    row.acl = sortAcl(row.acl.map(([from, to, right, option]: [number, number, string, boolean]) =>
      [identity(from, "grantor"), Number(to) === 0 ? "PUBLIC" : identity(to, "grantee"), right, option]));
  }
}

export async function capture(client: pg.Client, app: string, owner: string): Promise<Manifest> {
  await requirePostgres18(client);
  await client.query("SET LOCAL search_path = pg_catalog");
  const { rows: [ids] } = await client.query(`SELECT
    (SELECT oid FROM pg_roles WHERE rolname=$1) AS app,
    (SELECT oid FROM pg_roles WHERE rolname=$2) AS migrator,
    'pg_database_owner'::regrole::oid AS special`, [app, owner]);
  const aliases = new Map<number, string>([[ids.app, "commerce_app"], [ids.migrator, "migrator"], [ids.special, "pg_database_owner"]]);
  assert.ok(ids.app && ids.migrator && aliases.size === 3, "expected distinct runtime and migration roles");
  const data: Record<string, unknown> = { version: 2 };
  for (const [section, sql] of Object.entries(queries)) {
    const { rows } = await client.query(sql, sql.includes("$1") ? [ids.app] : []);
    for (const row of rows) {
      renderRoles(row, aliases, objectName(section, row));
      row.reloptions?.sort();
    }
    data[section] = rows;
  }
  const policies = await inventory(client);
  for (const table of policies) {
    for (const policy of table.policies) {
      assert.deepEqual(policy.roles, ["0"], table.name + "." + policy.name + ".roles");
      policy.roles = ["PUBLIC"];
    }
  }
  data.policies = policies.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  validateShape(data);
  return data;
}

export function serialize(s: Manifest) {
  return "{\n" + Object.entries(s).map(([key, value]) =>
    `  "${key}": ${Array.isArray(value) && value.length ? "[\n    " + value.map(row => JSON.stringify(row)).join(",\n    ") + "\n  ]" : JSON.stringify(value)}`
  ).join(",\n") + "\n}\n";
}

export function differences(expected: Manifest, actual: Manifest) {
  const changes: { object: string; field: string; expected: unknown; actual: unknown }[] = [];
  for (const key of Object.keys(expected) as (keyof Manifest)[]) {
    const before = expected[key];
    const after = actual[key];
    if (!Array.isArray(before) || !Array.isArray(after)) continue;
    const index = (rows: pg.QueryResultRow[]) => new Map(rows.map(row => [objectName(key, row), row]));
    const left = index(before as pg.QueryResultRow[]);
    const right = index(after as pg.QueryResultRow[]);
    for (const object of new Set([...left.keys(), ...right.keys()])) {
      const a = left.get(object) ?? {};
      const b = right.get(object) ?? {};
      for (const field of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (JSON.stringify(a[field]) !== JSON.stringify(b[field])) {
          changes.push({ object, field, expected: a[field] ?? null, actual: b[field] ?? null });
          if (changes.length === 8) return changes;
        }
      }
    }
  }
  return changes;
}

export function compare(expected: string, actual: Manifest) {
  const baseline: unknown = JSON.parse(expected);
  validateShape(baseline);
  validateShape(actual);
  if (expected !== serialize(actual)) {
    throw new Error("Privilege drift: " + JSON.stringify(differences(baseline, actual)).slice(0, 2400));
  }
  assertSecurityContract(actual);
}

export async function snapshot(client: pg.Client, app: string, owner: string, expected?: string) {
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    const result = await capture(client, app, owner);
    if (expected !== undefined) compare(expected, result);
    else assertSecurityContract(result);
    return serialize(result);
  } finally {
    await client.query("ROLLBACK");
  }
}

export function migrator(url: string) {
  const role = decodeURIComponent(new URL(url).username);
  assert.ok(role, "Supply a URL user");
  return role;
}

if (import.meta.main) {
  const mode = process.argv[2];
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL");
  if (mode === "--write") {
    const result = await withFixture(url, (client, target, app) => snapshot(client, app, migrator(target)));
    writeFileSync(path, result);
    console.log("wrote db/privileges.json");
  } else if (mode === "--check") {
    const expected = readFileSync(path, "utf8");
    const baseline: unknown = JSON.parse(expected);
    validateShape(baseline);
    assertSecurityContract(baseline);
    assert.ok(expected === serialize(baseline), "Invalid baseline serialization");
    const { values } = parseArgs({ args: process.argv.slice(3), options: { migrator: { type: "string" } } });
    const client = new pg.Client({ connectionString: url });
    try {
      await client.connect();
      await snapshot(client, process.env.ARCHWAY_DB_APP_USER || "commerce_app", values.migrator ?? migrator(url), expected);
      console.log("db/privileges.json matches PostgreSQL 18");
    } finally {
      await client.end();
    }
  } else throw new Error("Pass --check or --write");
}
