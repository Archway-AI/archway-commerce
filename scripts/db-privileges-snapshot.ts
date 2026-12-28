// Canonical security catalog for a freshly bootstrapped PostgreSQL 18 database.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import pg from "pg";
import { bootstrapRuntimeDatabase } from "./db-bootstrap-runtime.ts";
import { firstDiffSummary } from "./db-schema-snapshot.ts";

const path = new URL("../db/privileges.json", import.meta.url);

/** Capture using the caller's transaction so rollback-only drift probes see their own changes. */
export async function capturePrivileges(client: pg.Client, appRole: string): Promise<string> {
  const version = await client.query("SELECT current_setting('server_version_num')::int AS n, current_user AS owner");
  if (Math.floor(version.rows[0].n / 10000) !== 18) throw new Error("PostgreSQL 18 is required");
  const owner = version.rows[0].owner as string;
  const queries: Record<string, string> = {
    role: `SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole, rolreplication, rolinherit FROM pg_roles WHERE rolname = $1`,
    memberships: `SELECT m.rolname AS member, r.rolname AS role, g.rolname AS grantor, a.admin_option, a.inherit_option, a.set_option FROM pg_auth_members a JOIN pg_roles m ON m.oid=a.member JOIN pg_roles r ON r.oid=a.roleid JOIN pg_roles g ON g.oid=a.grantor WHERE m.rolname=$1 ORDER BY 1,2,3`,
    database: `SELECT pg_get_userbyid(datdba) AS owner, datacl IS NULL AS acl_null, COALESCE((SELECT jsonb_agg(jsonb_build_array(pg_get_userbyid(x.grantor), CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END, x.privilege_type, x.is_grantable) ORDER BY 1) FROM aclexplode(coalesce(datacl,acldefault('d',datdba))) x),'[]') AS acl, has_database_privilege($1,oid,'CONNECT') AS connect, has_database_privilege($1,oid,'CREATE') AS create, has_database_privilege($1,oid,'TEMP') AS temp FROM pg_database WHERE datname=current_database()`,
    schemas: `SELECT nspname, pg_get_userbyid(nspowner) AS owner, nspacl IS NULL AS acl_null, COALESCE((SELECT jsonb_agg(jsonb_build_array(pg_get_userbyid(x.grantor), CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END, x.privilege_type, x.is_grantable) ORDER BY 1) FROM aclexplode(coalesce(nspacl,acldefault('n',nspowner))) x),'[]') AS acl, has_schema_privilege($1,oid,'USAGE') AS usage, has_schema_privilege($1,oid,'CREATE') AS create FROM pg_namespace WHERE nspname IN ('base','public') ORDER BY nspname COLLATE "C"`,
    relations: `SELECT c.relname, c.relkind, pg_get_userbyid(c.relowner) AS owner, c.relrowsecurity, c.relforcerowsecurity, c.reloptions, c.relacl IS NULL AS acl_null, COALESCE((SELECT jsonb_agg(jsonb_build_array(pg_get_userbyid(x.grantor), CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END, x.privilege_type, x.is_grantable) ORDER BY 1) FROM aclexplode(coalesce(c.relacl,acldefault(CASE WHEN c.relkind='S' THEN 's'::"char" ELSE 'r'::"char" END,c.relowner))) x),'[]') AS acl, CASE WHEN c.relkind='S' THEN ARRAY[has_sequence_privilege($1,c.oid,'USAGE'),has_sequence_privilege($1,c.oid,'SELECT'),has_sequence_privilege($1,c.oid,'UPDATE')] ELSE ARRAY[has_table_privilege($1,c.oid,'SELECT'),has_table_privilege($1,c.oid,'INSERT'),has_table_privilege($1,c.oid,'UPDATE'),has_table_privilege($1,c.oid,'DELETE'),has_table_privilege($1,c.oid,'TRUNCATE'),has_table_privilege($1,c.oid,'REFERENCES'),has_table_privilege($1,c.oid,'TRIGGER'),has_table_privilege($1,c.oid,'MAINTAIN')] END AS effective FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='base' AND c.relkind IN ('r','p','v','m','S','f') AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_class'::regclass AND d.objid=c.oid AND d.deptype='e') ORDER BY c.relname COLLATE "C"`,
    columns: `SELECT c.relname, a.attname, a.attacl IS NULL AS acl_null, COALESCE((SELECT jsonb_agg(jsonb_build_array(pg_get_userbyid(x.grantor), CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END, x.privilege_type, x.is_grantable) ORDER BY 1) FROM aclexplode(a.attacl) x),'[]') AS acl FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='base' AND a.attnum>0 AND NOT a.attisdropped AND a.attacl IS NOT NULL ORDER BY c.relname COLLATE "C",a.attname COLLATE "C"`,
    routines: `SELECT p.proname, p.prokind, pg_get_function_identity_arguments(p.oid) AS arguments, pg_get_userbyid(p.proowner) AS owner, p.prosecdef, p.proconfig, p.proacl IS NULL AS acl_null, COALESCE((SELECT jsonb_agg(jsonb_build_array(pg_get_userbyid(x.grantor), CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END, x.privilege_type, x.is_grantable) ORDER BY 1) FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x),'[]') AS acl, has_function_privilege($1,p.oid,'EXECUTE') AS app_execute, has_function_privilege('public',p.oid,'EXECUTE') AS public_execute FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='base' AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid='pg_proc'::regclass AND d.objid=p.oid AND d.deptype='e') ORDER BY p.proname COLLATE "C",pg_get_function_identity_arguments(p.oid) COLLATE "C"`,
    defaults: `SELECT pg_get_userbyid(d.defaclrole) AS creator, n.nspname AS schema, d.defaclobjtype AS kind, COALESCE((SELECT jsonb_agg(jsonb_build_array(pg_get_userbyid(x.grantor), CASE WHEN x.grantee=0 THEN 'PUBLIC' ELSE pg_get_userbyid(x.grantee) END, x.privilege_type, x.is_grantable) ORDER BY 1) FROM aclexplode(d.defaclacl) x),'[]') AS acl FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid=d.defaclnamespace ORDER BY 1,2,3`,
  };
  const result: Record<string, unknown> = { version: 1 };
  for (const [key, query] of Object.entries(queries)) {
    const params = query.includes('$1') ? [appRole] : [];
    result[key] = (await client.query(query, params)).rows;
  }
  // Normalize only the two known identities, never inferred from an inventoried object.
  const normalize = (value: unknown): unknown => typeof value === 'string' ? value === appRole ? 'commerce_app' : value === owner ? 'migrator' : value : Array.isArray(value) ? value.map(normalize) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k,v]) => [k, normalize(v)])) : value;
  const normalized = normalize(result) as Record<string, any>;
  assertSecurityContract(normalized);
  return JSON.stringify(normalized, null, 2) + "\n";
}

// These rules are independent of the generated snapshot and also apply on --write.
export function assertSecurityContract(s: Record<string, any>): void {
  const role = s.role[0];
  assert.ok(role?.rolcanlogin && !role.rolsuper && !role.rolbypassrls && !role.rolcreatedb && !role.rolcreaterole && !role.rolreplication && !role.rolinherit, 'runtime role flags');
  assert.equal(s.memberships.length, 0, 'runtime memberships');
  const db = s.database[0];
  assert.ok(db.owner === 'migrator' && db.connect && !db.create && !db.temp && !db.acl.some((a: any[]) => a[1] === 'PUBLIC'), 'database privileges');
  const base = s.schemas.find((x: any) => x.nspname === 'base');
  assert.ok(base?.owner === 'migrator' && base.usage && !base.create && !base.acl.some((a: any[]) => a[1] === 'PUBLIC'), 'base schema privileges');
  assert.equal(s.defaults.length, 0, 'creator defaults');
  const relation = (name: string) => { const r = s.relations.find((x: any) => x.relname === name); assert.ok(r, `missing ${name}`); return r; };
  const exempt = new Set(['orgs','cm__shops','cm__schema_migrations','cm__reconcile_schedule','cm__shop_cron_schedule']);
  for (const r of s.relations) {
    if (['r','p'].includes(r.relkind)) assert.equal(r.relrowsecurity && r.relforcerowsecurity, !exempt.has(r.relname), `RLS ${r.relname}`);
    assert.equal(r.owner, 'migrator', `owner of ${r.relname}`);
    if (r.relkind === 'S') assert.deepEqual(r.effective, [true,true,false], `sequence ${r.relname}`);
  }
  for (const name of ['cm__order_money_entries_v','cm__finance_payouts_v','cm__finance_balance_transactions_v','cm__payment_acceptance_v']) assert.deepEqual(relation(name).effective, [true,false,false,false,false,false,false,false], `view ${name}`);
  for (const name of ['cm__market_catalog_exclusions','cm__cart_transforms']) assert.deepEqual(relation(name).effective, [true,true,false,true,false,false,false,false], name);
  for (const name of ['cm__shipping_label_ledger','cm__order_shipping_lines','cm__return_dispositions','cm__reverse_delivery_lines','cm__subscription_cycle_batches','cm__reverse_deliveries']) assert.deepEqual(relation(name).effective, [true,true,false,false,false,false,false,false], name);
  for (const name of ['cm__platform_apps','cm__console_bindings','cm__shop_keys','cm__shipping_accounts','cm__privacy_settings','cm__store_credit_holds','cm__digital_download_grants','cm__payment_customizations','cm__cart_validations','cm__delivery_customizations']) assert.deepEqual(relation(name).effective, [true,true,true,false,false,false,false,false], name);
  assert.deepEqual(relation('cm__schema_migrations').effective, [true,false,false,false,false,false,false,false]);
  const restricted = new Set(['cm__market_catalog_exclusions','cm__cart_transforms','cm__shipping_label_ledger','cm__order_shipping_lines','cm__return_dispositions','cm__reverse_delivery_lines','cm__subscription_cycle_batches','cm__reverse_deliveries','cm__platform_apps','cm__console_bindings','cm__shop_keys','cm__shipping_accounts','cm__privacy_settings','cm__store_credit_holds','cm__digital_download_grants','cm__payment_customizations','cm__cart_validations','cm__delivery_customizations','cm__schema_migrations']);
  for (const r of s.relations.filter((x: any) => ['r','p'].includes(x.relkind) && !restricted.has(x.relname))) assert.deepEqual(r.effective, [true,true,true,true,false,false,false,false], `table ${r.relname}`);
  for (const r of s.relations) assert.ok(!r.acl.some((a: any[]) => a[1] === 'commerce_app' && a[3]), `grant option ${r.relname}`);
  assert.ok(relation('orgs'));
  const allowedColumns = ['cm__subscription_cycle_batches.refused_keys', ...['tracking_number','tracking_url','tracking_company','label_url','label_created_at','label_updated_at','updated_at','version'].map(x => `cm__reverse_deliveries.${x}`)].sort();
  assert.deepEqual(s.columns.map((x: any) => `${x.relname}.${x.attname}`).sort(), allowedColumns, 'column grant inventory');
  for (const c of s.columns) assert.deepEqual(c.acl, [['migrator','commerce_app','UPDATE',false]], `column grant ${c.relname}.${c.attname}`);
  const definers = s.routines.filter((r: any) => r.prosecdef);
  assert.deepEqual(definers.map((r: any) => r.proname).sort(), 'cm_gov_outcome_claim cm_ops_health cm_preorg_app_client_org cm_preorg_app_token_org cm_preorg_cart_orgs cm_preorg_checkout_handle_orgs cm_preorg_checkout_session_orgs cm_preorg_console_binding cm_preorg_customer_client_org cm_preorg_customer_token_org cm_preorg_domain cm_preorg_domain_owner cm_preorg_gov_key_org cm_preorg_paypal_merchant cm_preorg_shipping_account_org cm_preorg_storefront_token cm_preorg_storefront_token_catalog cm_preorg_stripe_connect_account cm_reconcile_shop_order'.split(' ').sort(), 'definer inventory');
  for (const r of definers) {
    const path = ['cm_preorg_console_binding','cm_preorg_paypal_merchant','cm_preorg_stripe_connect_account'].includes(r.proname) ? 'search_path=pg_catalog, base, pg_temp' : r.proname === 'cm_preorg_shipping_account_org' ? 'search_path=pg_catalog' : 'search_path=pg_catalog, pg_temp';
    assert.ok(r.owner === 'migrator' && r.app_execute && !r.public_execute && JSON.stringify(r.proconfig) === JSON.stringify([path]), `definer ${r.proname}`);
  }
  const helper = s.routines.find((r: any) => r.proname === 'archway_org_id' && r.arguments === '');
  assert.ok(helper && !helper.prosecdef && helper.public_execute, 'invoker helper');
}

export async function generatePrivileges(url: string): Promise<string> {
  const suffix = `${process.pid}_${randomBytes(5).toString('hex')}`;
  const db = `priv_${suffix}`;
  const role = `priv_app_${suffix}`;
  const target = new URL(url); target.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: target.href });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(db)}`);
    target.pathname = `/${db}`;
    await bootstrapRuntimeDatabase({ url: target.href, appUser: role, appPassword: randomBytes(24).toString('hex') });
    const client = new pg.Client({ connectionString: target.href });
    await client.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await capturePrivileges(client, role);
      await client.query('COMMIT');
      return result;
    } finally { await client.end(); }
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${admin.escapeIdentifier(db)} WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${admin.escapeIdentifier(role)}`);
    await admin.end();
  }
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (!['--write','--check'].includes(mode) || !process.env.DATABASE_URL) throw new Error('Set DATABASE_URL and pass --write or --check');
  const actual = await generatePrivileges(process.env.DATABASE_URL);
  if (mode === '--write') { writeFileSync(path, actual); console.log('wrote db/privileges.json'); }
  else {
    const expected = readFileSync(path, 'utf8');
    if (expected !== actual) throw new Error(`Privilege drift: ${firstDiffSummary(expected, actual)}`);
    console.log('db/privileges.json matches PostgreSQL 18');
  }
}
