// db/0749_rls_lookups.sql deployed by the hosted runner where the runtime login is not the migration login (docs/self-hosting.md: DATABASE_URL
// and DATABASE_URL_UNPOOLED). Four logins on one fresh database: the owner (the migration login, BYPASSRLS), a separate runtime login that
// bypasses row-level security and has only table grants (today's app on such a deployment), the restricted app login of the activation (NOBYPASSRLS),
// and a login with no grant. The runtime login can run the system and credential lookups. After the documented
// activation (policies, app and runtime grants, then the PUBLIC revoke) it still does. The restricted login bound to a shop gets only that
// shop, and the login with no grant gets nothing. Databases are named after DATABASE_URL's.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import pg from "pg";
import { runActivation } from "../../src/db/app-role-grant.ts";
import { createDb } from "../../src/db/client.ts";
import { all, type Credentialed, credentialedShop, lookups, none, LOOKUP_CALLS } from "../../src/db/preorg-test-support.ts";
import { loadCommerceMigrations } from "./commerce-migrations.ts";
import { migrate } from "./migrate.ts";

const base = process.env.DATABASE_URL;
if (!base) throw new Error("Set DATABASE_URL (e.g. postgres://postgres:dev@127.0.0.1:5432/commerce_dev)");
const name = `${new URL(base).pathname.slice(1)}_rt_${process.pid}`;
const suffix = `${process.pid}_${randomBytes(3).toString("hex")}`;
const password = randomBytes(24).toString("hex");
const role = { owner: `cm_rt_owner_${suffix}`, runtime: `cm_rt_runtime_${suffix}`, app: `cm_rt_app_${suffix}`, stranger: `cm_rt_stranger_${suffix}` };
const at = (login?: string) => {
  const u = new URL(base);
  u.pathname = `/${login === undefined ? "postgres" : name}`;
  if (login && login !== "superuser") { u.username = login; u.password = password; }
  return u.href;
};
const LOOKUPS_0749 = "0749_rls_lookups.sql";
const migrations = loadCommerceMigrations();
/** 0749 and every core file numbered after it: what this deploy brings to a database that is as on m1/v1. */
const deployed = migrations.filter((m) => m.name >= LOOKUPS_0749);

let admin: pg.Client;
let a: Credentialed;
let b: Credentialed;
const logins: Record<string, pg.Pool> = {};
const login = (who: string) => (logins[who] ??= new pg.Pool({ connectionString: at(who), max: 1 }).on("error", () => {}));

type Call = [string, unknown[]];
/** The three functions that answer for more than one shop, called for `orgId` (null: every shop; the shop order always answers for every shop). */
const SYSTEM: Record<string, (orgId: string | null) => Call> = {
  reconcile_shop_order: () => ["select org_id from base.cm_reconcile_shop_order() as org_id", []],
  gov_outcome_claim: (orgId) => ["select org_id from base.cm_gov_outcome_claim($1, now(), now() + interval '1 minute', 10, $2)", [randomUUID(), orgId]],
  gov_outcome_claim_for_mode: (orgId) => ["select org_id from base.cm_gov_outcome_claim_for_mode($1, now(), now() + interval '1 minute', 10, $2, 'action_ledger')", [randomUUID(), orgId]],
  ops_health: (orgId) => ["select checked_at from base.cm_ops_health($1, now(), 15, 15, 5)", [orgId]],
};
const systemCalls = (orgId: string | null): [string, Call][] => Object.entries(SYSTEM).map(([fn, call]) => [fn, call(orgId)]);

/** `run` in one transaction of `who` bound to `orgId` as src/db/org-scope.ts binds it. */
async function bound<T>(who: string, orgId: string, run: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await login(who).connect();
  try {
    await c.query("begin");
    await c.query("select set_config('app.org_id', $1, true)", [orgId]);
    return await run(c);
  } finally {
    await c.query("rollback").catch(() => {});
    c.release();
  }
}
const code = (p: Promise<unknown>) => p.then(() => "ok", (e: pg.DatabaseError) => e.code ?? e.message);
const paypalLookup = "select * from base.cm_preorg_paypal_merchant('seller', false)";
const shippingLookup = "select base.cm_preorg_shipping_account_org('easypost_managed', 'test', 'user_x')";
const ledgerTotal = "select base.cm_ledger_total_minor(100, 0, 0, 0, 0, 0, 0, 10)";

/** What a login that sees every row gets: the nine for both shops, the shop order of both shops, and the claim and health counts run. */
async function answersAsBefore(who: string) {
  assert.deepEqual((await login(who).query(paypalLookup)).rows, []);
  assert.deepEqual(await lookups({ pool: login(who) }, a), all(a.orgId), `${who}: A's credentials name A`);
  assert.deepEqual(await lookups({ pool: login(who) }, b), all(b.orgId), `${who}: B's credentials name B`);
  const order = (await login(who).query(...SYSTEM.reconcile_shop_order(null))).rows.map((r) => r.org_id).sort();
  assert.deepEqual(order, [a.orgId, b.orgId].sort(), `${who}: the hourly reconcile's shop order`);
  for (const orgId of [null, a.orgId]) {
    assert.equal(await code(login(who).query(...SYSTEM.gov_outcome_claim(orgId))), "ok", `${who}: the outcome claim`);
    assert.equal(await code(login(who).query(...SYSTEM.gov_outcome_claim_for_mode(orgId))), "ok", `${who}: the mode outcome claim`);
    assert.equal((await login(who).query(...SYSTEM.ops_health(orgId))).rows.length, 1, `${who}: the health counts`);
  }
}

before(async () => {
  admin = new pg.Client({ connectionString: at() });
  await admin.connect();
  await admin.query(`create role ${role.owner} login nosuperuser bypassrls password '${password}'`);
  await admin.query(`create role ${role.runtime} login nosuperuser bypassrls password '${password}'`);
  await admin.query(`create role ${role.app} login nosuperuser nobypassrls password '${password}'`);
  await admin.query(`create role ${role.stranger} login nosuperuser nobypassrls password '${password}'`);
  await admin.query(`create database "${name}"`);

  // Everything before 0749 as on m1/v1, then the migration login owns base, as the documented migration account does.
  const su = new pg.Client({ connectionString: at("superuser") });
  await su.connect();
  su.on("notice", () => {});
  try {
    await migrate(su, migrations.filter((m) => !deployed.includes(m)));
    await su.query(`do $own$ declare r record; begin
      alter schema base owner to ${role.owner};
      for r in select c.oid::regclass as n from pg_class c where c.relnamespace = 'base'::regnamespace and c.relkind in ('r', 'p', 'v', 'm') loop
        execute format('alter table %s owner to ${role.owner}', r.n); end loop;
      for r in select c.oid::regclass as n from pg_class c where c.relnamespace = 'base'::regnamespace and c.relkind = 'S'
          and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype in ('a', 'i')) loop
        execute format('alter sequence %s owner to ${role.owner}', r.n); end loop;
      for r in select p.oid::regprocedure as n from pg_proc p where p.pronamespace = 'base'::regnamespace loop
        execute format('alter routine %s owner to ${role.owner}', r.n); end loop;
      for r in select t.oid::regtype as n from pg_type t where t.typnamespace = 'base'::regnamespace and t.typtype in ('e', 'd') loop
        execute format('alter type %s owner to ${role.owner}', r.n); end loop;
    end $own$`);
    // The runtime and app logins: the schema and its tables, as a deployment grants them; no function grant.
    for (const who of [role.runtime, role.app]) {
      await su.query(`grant usage on schema base to ${who}; grant select, insert, update, delete on all tables in schema base to ${who};
        grant usage, select on all sequences in schema base to ${who}`);
    }
    await su.query(`grant usage on schema base to ${role.stranger}`);
  } finally {
    await su.end();
  }

  // The deploy: the hosted runner, as the migration login, applies 0749.
  const owner = new pg.Client({ connectionString: at(role.owner) });
  await owner.connect();
  owner.on("notice", () => {});
  try {
    const report = await migrate(owner, migrations);
    assert.deepEqual(report.applied, deployed.map((m) => m.name));
    // Keep the default PUBLIC grant from masking a missing explicit grant.
    await owner.query("revoke execute on function base.cm_ledger_total_minor from public");
  } finally {
    await owner.end();
  }

  const seed = createDb(at("superuser"), 2);
  seed.pool.on("error", () => {});
  try {
    a = await credentialedShop(seed, "a");
    b = await credentialedShop(seed, "b");
  } finally {
    await seed.pool.end();
  }
});

after(async () => {
  for (const pool of Object.values(logins)) await pool.end().catch(() => {});
  await admin.query(`drop database if exists "${name}" with (force)`);
  for (const who of Object.values(role)) await admin.query(`drop owned by ${who} cascade`).catch(() => {});
  for (const who of Object.values(role)) await admin.query(`drop role if exists ${who}`);
  await admin.end();
});

test("0865 and 0866 give existing app and runtime logins access to PayPal, tip columns and the ledger total function", async () => {
  for (const who of [role.runtime, role.app, role.stranger]) {
    const allowed = who !== role.stranger;
    assert.equal(await code(login(who).query(paypalLookup)), allowed ? "ok" : "42501", who);
    assert.equal(await code(login(who).query(ledgerTotal)), allowed ? "ok" : "42501", who);
    const { rows } = await login(who).query(`
      select privilege, has_table_privilege('base.cm__paypal_connect_states', privilege) as granted
      from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) as p(privilege)`);
    for (const { privilege, granted } of rows) {
      assert.equal(granted, allowed && privilege !== "TRUNCATE", `${who}: ${privilege}`);
    }
    for (const table of ["checkouts", "orders"]) {
      assert.equal(await code(login(who).query(`select tip_minor from base.cm__${table} limit 0`)), allowed ? "ok" : "42501", who);
    }
  }
});

test("0869 grants only segment CRUD to existing serving logins", async () => {
  for (const who of [role.runtime, role.app, role.stranger]) {
    const { rows } = await login(who).query(`
      select privilege, has_table_privilege('base.cm__customer_segments', privilege) as granted
      from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(privilege)`);
    for (const { privilege, granted } of rows) {
      assert.equal(granted, who !== role.stranger && ["SELECT", "INSERT", "UPDATE", "DELETE"].includes(privilege), `${who}: ${privilege}`);
    }
  }
});

test("0870 gives existing app and runtime logins the managed shipping tables and lookup, with no delete and a ledger they cannot change", async () => {
  const privileges = { cm__shipping_accounts: ["SELECT", "INSERT", "UPDATE"], cm__shipping_label_ledger: ["SELECT", "INSERT"] };
  for (const who of [role.runtime, role.app, role.stranger]) {
    const allowed = who !== role.stranger;
    assert.equal(await code(login(who).query(shippingLookup)), allowed ? "ok" : "42501", who);
    for (const [table, expected] of Object.entries(privileges)) {
      const { rows } = await login(who).query(`select privilege from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) as p(privilege)
        where has_table_privilege('base.${table}', privilege)`);
      assert.deepEqual(rows.map((r) => r.privilege), allowed ? expected : [], `${who}: ${table}`);
    }
  }
});

test("after the core migrations, the owner and a separate runtime login that bypasses row-level security run the lookups", async () => {
  await answersAsBefore(role.owner);
  await answersAsBefore(role.runtime);
});

test("granting the app login first keeps the serving login working at every step of the three-login activation", async () => {
  const owner = at(role.owner);
  await runActivation(owner, "tenant_rls.sql");
  await answersAsBefore(role.runtime);
  await login(role.owner).query(`revoke execute on function base.cm_preorg_paypal_merchant(text, boolean) from ${role.app}`);
  await login(role.owner).query(`revoke execute on function base.cm_ledger_total_minor from ${role.app}`);
  await login(role.owner).query(`revoke execute on function base.cm_preorg_shipping_account_org(text, text, text) from ${role.app}`);
  await login(role.owner).query(`grant update, delete on base.cm__shipping_label_ledger to ${role.app}`);
  assert.equal(await code(login(role.app).query(shippingLookup)), "42501");
  assert.equal(await code(login(role.app).query(paypalLookup)), "42501");
  assert.equal(await code(login(role.app).query(ledgerTotal)), "42501");
  await login(role.owner).query(`revoke all on base.cm__customer_segments from ${role.app}`);
  await runActivation(owner, "grant_app_role.sql", role.app);
  await bound(role.app, a.orgId, async client => {
    await client.query(`insert into base.cm__customer_segments (org_id, name, query_ast)
      values ($1, 'VIP', '{"combinator":"all","predicates":[{"field":"tag","op":"has","value":"vip"}]}')`, [a.orgId]);
    assert.equal((await client.query("update base.cm__customer_segments set name = 'Tagged' returning id")).rowCount, 1);
    assert.equal((await client.query("delete from base.cm__customer_segments")).rowCount, 1);
  });
  assert.equal(await code(login(role.app).query(shippingLookup)), "ok");
  assert.equal(await code(login(role.app).query("update base.cm__shipping_label_ledger set currency = currency")), "42501", "activation takes the ledger's UPDATE back");
  assert.equal(await code(login(role.app).query(ledgerTotal)), "ok");
  assert.deepEqual((await login(role.app).query(paypalLookup)).rows, []);
  await answersAsBefore(role.runtime);
  await runActivation(owner, "grant_app_role.sql", role.runtime);
  await answersAsBefore(role.runtime);
  const notices = await runActivation(owner, "revoke_public_lookups.sql");
  assert.ok(notices.includes(role.stranger));
  assert.ok(!notices.includes(role.app) && !notices.includes(role.runtime));

  await answersAsBefore(role.owner);
  await answersAsBefore(role.runtime);

  // The restricted login: unbound (a system job) it may run every one; bound to A it gets A's rows only, and the three that answer for
  // more than one shop refuse another shop and every shop.
  assert.deepEqual(await lookups({ pool: login(role.app) }, b), all(b.orgId), "app, unbound: B's credentials name B");
  assert.equal(await code(login(role.app).query(...SYSTEM.reconcile_shop_order(null))), "ok", "app, unbound: the shop order");
  await bound(role.app, a.orgId, async (c) => {
    const pool = { query: c.query.bind(c) } as unknown as pg.Pool;
    assert.deepEqual(await lookups({ pool }, a), all(a.orgId), "app bound to A: A's credentials");
    assert.deepEqual(await lookups({ pool }, b), none(), "app bound to A: nothing of B's");
  });
  for (const [orgId, expected] of [[a.orgId, "ok"], [b.orgId, "42501"], [null, "42501"]] as const) {
    for (const [fn, call] of systemCalls(orgId)) {
      if (fn === "reconcile_shop_order" && orgId !== null) continue;
      const got = await bound(role.app, a.orgId, (c) => code(c.query(...call)));
      assert.equal(got, expected, `app bound to A: ${fn}(${orgId === a.orgId ? "A" : orgId === b.orgId ? "B" : "every shop"})`);
    }
  }

  // PUBLIC lost EXECUTE at activation: a login that was granted nothing runs none of them.
  const refused: [string, string][] = [];
  for (const sql of LOOKUP_CALLS) refused.push([sql, await code(login(role.stranger).query(sql))]);
  assert.deepEqual(refused.filter(([, got]) => got !== "42501"), [], "a login with no grant: 42501 from every one");
});
