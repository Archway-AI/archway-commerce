import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { exceptions, policyGaps, type inventory } from "../../src/db/tenant-rls-catalog-test-support.ts";

export type Grant = [string, string, string, boolean];
type Secured = { owner: string; acl: Grant[]; acl_null: boolean };
type Relation = Secured & {
  schema: string; relname: string; relkind: string; reloptions: string[] | null;
  policy_count: number; relrowsecurity: boolean; relforcerowsecurity: boolean; effective: boolean[];
};
type Routine = Secured & {
  schema: string; proname: string; arguments: string; prokind: string; prosecdef: boolean;
  proconfig: string[] | null; app_execute: boolean; public_execute: boolean;
};
export type Manifest = {
  version: number;
  role: Record<string, boolean | string>[];
  memberships: unknown[];
  access: unknown[];
  database: (Secured & { connect: boolean; create: boolean; temp: boolean })[];
  schemas: (Secured & { nspname: string; usage: boolean; create: boolean })[];
  relations: Relation[];
  columns: { schema: string; relname: string; attname: string; acl_null: boolean; acl: Grant[]; effective: boolean[] }[];
  routines: Routine[];
  policies: Awaited<ReturnType<typeof inventory>>;
  defaults: unknown[];
};

const ddl = readFileSync(new URL("../../db/schema.sql", import.meta.url), "utf8");
const names = (pattern: RegExp) => Array.from(ddl.matchAll(pattern), match => match[1]);
const tables = names(/^CREATE TABLE base\.(\w+)/gm);
const sequences = names(/^(?:CREATE SEQUENCE|    SEQUENCE NAME) base\.(\w+)/gm);
const views = names(/^CREATE VIEW base\.(\w+)/gm);

// Only top-level column declarations use four spaces followed by a column and its type.
const tableColumns = new Set<string>();
for (const [, table, body] of ddl.matchAll(/^CREATE TABLE base\.(\w+) \(\n(.*?)^\)/gms)) {
  for (const [, column] of body.matchAll(/^    "?([a-z_]\w*)"? [a-z]/gm)) {
    tableColumns.add(table + "." + column);
  }
}

// pg_dump indents the outer SELECT by one space, even after a CTE.
const viewColumns = new Set<string>();
for (const [, view, projection] of ddl.matchAll(/^CREATE VIEW base\.(\w+) [^;]*?^ SELECT ([^;]*?)^   FROM /gm)) {
  for (const [, column] of projection.matchAll(/(?:^ *| AS )(\w+),?$/gm)) {
    viewColumns.add(view + "." + column);
  }
}

// pg_dump prints defaults in the header. pg_get_function_identity_arguments omits them.
const signatures = new Map<string, { definer: boolean; config: string[] | null }>();
for (const [, kind, name, args, attributes] of ddl.matchAll(
  /^CREATE (FUNCTION|PROCEDURE) base\.(\w+)\((.*?)\).*\n((?:    (?:LANGUAGE|SET ).*\n)+)/gm,
)) {
  const identity = args.replace(/ DEFAULT [^,]+/g, "");
  const path = attributes.match(/SET search_path TO (.+)/)?.[1].replaceAll("'", "");
  signatures.set(`base.${kind === "FUNCTION" ? "f" : "p"}.${name}(${identity})`, {
    definer: attributes.includes("SECURITY DEFINER"),
    config: path ? [`search_path=${path}`] : null,
  });
}

export const tableRights = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"];
export const sequenceRights = ["USAGE", "SELECT", "UPDATE"];
export const columnRights = ["SELECT", "INSERT", "UPDATE", "REFERENCES"];

const restricted = new Map<string, string[]>();
function restrict(names: string, rights: string[]) {
  for (const name of names.split(" ")) restricted.set("cm__" + name, rights);
}
restrict("schema_migrations", ["SELECT"]);
restrict("market_catalog_exclusions cart_transforms", ["SELECT", "INSERT", "DELETE"]);
restrict("shipping_label_ledger order_shipping_lines return_dispositions reverse_delivery_lines subscription_cycle_batches reverse_deliveries", ["SELECT", "INSERT"]);
restrict("platform_apps console_bindings shop_keys shipping_accounts privacy_settings store_credit_holds digital_download_grants payment_customizations cart_validations delivery_customizations", ["SELECT", "INSERT", "UPDATE"]);
const updates = new Set(["cm__subscription_cycle_batches.refused_keys",
  ..."tracking_number tracking_url tracking_company label_url label_created_at label_updated_at updated_at version".split(" ").map(c => "cm__reverse_deliveries." + c)]);
const explicit = ["archway_org_id", "cm_count_discount_code_use", "cm_lock_discount_code_uses", "cm_ledger_total_minor"];

export function sortAcl(acl: Grant[]) {
  return acl.sort(([a, b, c, d], [e, f, g, h]) => compare(a, e) || compare(b, f) || compare(c, g) || Number(d) - Number(h));
}
function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function checkAcl(name: string, row: Secured, ownerRights: string[], app: string[], pub: string[] = [], nullable = false, owner = "migrator") {
  assert.equal(row.owner, owner, name + ".owner");
  assert.equal(row.acl_null, nullable, name + ".acl_null");
  const grants: Grant[] = [];
  for (const [who, rights] of [[owner, ownerRights], ["commerce_app", app], ["PUBLIC", pub]] as const) {
    for (const right of rights) grants.push([owner, who, right, false]);
  }
  assert.deepEqual(row.acl, sortAcl(grants), name + ".acl");
}

export function validateShape(value: unknown): asserts value is Manifest {
  assert.ok(value && typeof value === "object" && "version" in value && value.version === 2, "invalid privilege version");
  for (const key of ["role", "memberships", "access", "database", "schemas", "relations", "columns", "routines", "policies", "defaults"]) {
    const rows: unknown = Reflect.get(value, key);
    assert.ok(Array.isArray(rows), key + " must be an array");
    for (const row of rows) {
      assert.ok(row && typeof row === "object" && !Array.isArray(row), key + " row");
      if (["database", "schemas", "relations", "columns", "routines", "defaults"].includes(key)) {
        assert.ok(Array.isArray(row.acl) && row.acl.every((a: unknown) => Array.isArray(a) && a.length === 4), key + ".acl");
      }
      if (["relations", "columns"].includes(key)) assert.ok(Array.isArray(row.effective), key + ".effective");
      if (key === "policies") assert.ok(Array.isArray(row.policies) && Array.isArray(row.orgColumns), "policies shape");
    }
  }
}

export function assertSecurityContract(s: Manifest) {
  validateShape(s);
  assert.deepEqual(s.role, [{
    rolname: "commerce_app", rolcanlogin: true, rolsuper: false, rolbypassrls: false,
    rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolinherit: false
  }]);
  assert.deepEqual(s.memberships, []);
  assert.deepEqual(s.access, []);
  assert.deepEqual(s.defaults, []);
  assert.equal(s.database.length, 1);
  const [db] = s.database;
  checkAcl("database", db, ["CREATE", "TEMPORARY", "CONNECT"], ["CONNECT"]);
  assert.deepEqual([db.connect, db.create, db.temp], [true, false, false]);
  assert.deepEqual(s.schemas.map(x => x.nspname), ["base", "public"]);
  const [base, pub] = s.schemas;
  checkAcl("base", base, ["CREATE", "USAGE"], ["USAGE"]);
  checkAcl("public", pub, ["CREATE", "USAGE"], [], ["USAGE"], false, "pg_database_owner");
  for (const schema of s.schemas) assert.ok(schema.usage && !schema.create, schema.nspname);

  assert.deepEqual([tables.length, views.length, sequences.length], [236, 4, 7]);
  const kinds = new Map([...tables.map(n => [n, "r"] as const), ...views.map(n => [n, "v"] as const), ...sequences.map(n => [n, "S"] as const)]);
  assert.deepEqual(s.relations.map(r => r.relname).sort(), [...kinds.keys()].sort(), "relation inventory");
  const writable = new Map<string, string[]>();
  for (const r of s.relations) {
    const name = r.relname;
    assert.equal(r.schema, "base", name);
    assert.equal(r.relkind, kinds.get(name), name);
    const rls = r.relkind === "r" && name !== "orgs" && !Object.hasOwn(exceptions, name);
    assert.equal(r.policy_count, rls ? (name === "cm__platform_apps" ? 3 : 1) : 0, name + ".policy_count");
    assert.equal(r.relrowsecurity, rls, name + ".relrowsecurity");
    assert.equal(r.relforcerowsecurity, rls, name + ".relforcerowsecurity");
    if (r.relkind === "v") assert.deepEqual(r.reloptions, ["security_invoker=true"], name);
    const sequence = r.relkind === "S";
    const all = sequence ? sequenceRights : tableRights;
    const app = sequence ? ["USAGE", "SELECT"] : r.relkind === "v" ? ["SELECT"] : restricted.get(name) ?? tableRights.slice(0, 4);
    checkAcl(name, r, all, app);
    assert.deepEqual(r.effective, all.map(p => app.includes(p)), name + ".effective");
    if (!sequence) writable.set(name, app);
  }
  assert.equal(viewColumns.size, 102, "view projection inventory");
  const unverified = new Set([...tableColumns, ...viewColumns]);
  const remaining = new Set(updates);
  for (const c of s.columns) {
    const name = c.relname + "." + c.attname;
    assert.equal(c.schema, "base");
    const app = writable.get(c.relname);
    assert.ok(app, name);
    assert.ok(unverified.delete(name), name);
    const update = remaining.delete(name);
    assert.equal(c.acl_null, !update, name);
    assert.deepEqual(c.acl, update ? [["migrator", "commerce_app", "UPDATE", false]] : [], name);
    assert.deepEqual(c.effective, columnRights.map(p => app.includes(p) || (update && p === "UPDATE")), name);
  }
  assert.equal(unverified.size, 0, "missing table or view columns");
  assert.equal(remaining.size, 0);
  assert.deepEqual([...new Set(s.columns.map(c => c.relname))].sort(), [...writable.keys()].sort());
  assert.deepEqual(s.policies.map(t => t.name).sort(), tables.filter(t => t.startsWith("cm__")).sort());
  // The shared live policy checker consumes PostgreSQL's original PUBLIC sentinel.
  const policies = structuredClone(s.policies);
  for (const table of policies) {
    for (const policy of table.policies) {
      assert.deepEqual(policy.roles, ["PUBLIC"], table.name + ".roles");
      policy.roles = ["0"];
    }
  }
  assert.deepEqual(policyGaps(policies), []);
  assert.equal(signatures.size, 88);
  const pending = new Map(signatures);
  for (const r of s.routines) {
    const key = `${r.schema}.${r.prokind}.${r.proname}(${r.arguments})`;
    const expected = pending.get(key);
    assert.ok(expected, key);
    pending.delete(key);
    assert.equal(r.prosecdef, expected.definer, key);
    assert.deepEqual(r.proconfig, expected.config, key);
    const direct = expected.definer || explicit.includes(r.proname);
    const execute = ["EXECUTE"];
    checkAcl(key, r, execute, direct ? execute : [], expected.definer ? [] : execute, !direct);
    assert.equal(r.public_execute, !expected.definer, key);
    assert.equal(r.app_execute, true, key);
  }
  assert.equal(pending.size, 0);
  assert.equal(s.routines.filter(r => r.prosecdef).length, 19);
}
