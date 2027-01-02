import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { sql, type SQL } from "drizzle-orm";
import pg from "pg";
import { seedShop, testDatabase } from "../checkout/test-support.ts";
import { platformShopRoutes } from "../shop/platform.ts";
import { runActivation } from "./app-role-grant.ts";
import { withTx } from "./client.ts";
import { runMigrationFile } from "./migration-sql.ts";
import { assertTenantRlsPosture } from "./org-scope.ts";
import { checkoutHandleOrg } from "./preorg.ts";
import { credentialedShop, LOOKUP_CALLS } from "./preorg-test-support.ts";
import { assertRestricted, grantAppRole, isPolicyViolation, makeAppRole } from "./rls-test-support.ts";
import { exceptions, platformTables, inventory, policyGaps } from "./tenant-rls-catalog-test-support.ts";

const activation = new URL("../../db/activation/tenant_rls.sql", import.meta.url);
const rollback = new URL("../../db/activation/rollback_tenant_rls.sql", import.meta.url);
const helperMigration = () => readFileSync(new URL("../../db/0944_rls_org_helper_and_table_comments.sql", import.meta.url), "utf8");

test("every Commerce tenant table has the forced tenant policy", async (t) => {
  const db = await testDatabase("rls_catalog");
  t.after(db.drop);
  const tables = await inventory(db.pool);
  assert.ok(tables.some(({ name }) => name === "cm__orders"));
  assert.ok(tables.some(({ name }) => name === "cm__mod_loyalty_earned_orders"));
  assert.deepEqual(policyGaps(tables), []);

  await db.pool.query("create table base.cm__unprotected_probe (org_id uuid not null)");
  assert.deepEqual(policyGaps(await inventory(db.pool)), ["cm__unprotected_probe: needs one forced RLS policy"]);

  await runActivation(db.url, "tenant_rls.sql");
  const activated = await inventory(db.pool);
  assert.deepEqual(policyGaps(activated), []);
  assert.deepEqual(activated.filter(({ name }) => name !== "cm__unprotected_probe"), tables);

  await runActivation(db.url, "tenant_rls.sql");
  assert.deepEqual(await inventory(db.pool), activated);
});

test("checkout blocks inherit the forced policy when installed after tenant activation", async (t) => {
  const db = await testDatabase("rls_checkout_upgrade");
  t.after(db.drop);
  const migration = readFileSync(new URL("../../db/0792_checkout_blocks.sql", import.meta.url), "utf8");
  await db.pool.query("alter table base.cm__checkout_blocks rename to cm__previous_checkout_blocks");
  await db.pool.query(migration);
  const upgraded = await inventory(db.pool);
  assert.ok(upgraded.some(({ name }) => name === "cm__checkout_blocks"));
  assert.deepEqual(policyGaps(upgraded, { allowLegacyExpression: true }), []);

  await db.pool.query(migration);
  assert.deepEqual(await inventory(db.pool), upgraded);
  await db.pool.query(helperMigration());
  assert.deepEqual(policyGaps(await inventory(db.pool)), []);
});

test("checkout links inherit the forced policy when installed after tenant activation, and replay changes nothing", async (t) => {
  const db = await testDatabase("rls_checkout_links_upgrade");
  t.after(db.drop);
  const migration = readFileSync(new URL("../../db/0813_checkout_links.sql", import.meta.url), "utf8");
  await db.pool.query("drop table base.cm__checkout_links");
  await db.pool.query(migration);
  const upgraded = await inventory(db.pool);
  assert.ok(upgraded.some(({ name }) => name === "cm__checkout_links"));
  assert.deepEqual(policyGaps(upgraded, { allowLegacyExpression: true }), []);

  await db.pool.query(migration);
  assert.deepEqual(await inventory(db.pool), upgraded);
  await db.pool.query(helperMigration());
  assert.deepEqual(policyGaps(await inventory(db.pool)), []);
});

// Use the same account IDs and remote IDs in both shops to exercise tenant scoping.
function paymentRows(orgId: string, id: string) {
  const route = sql`${orgId}, 'stripe', ${id}, ${id}`;
  return {
    cm__payment_accounts: sql`(org_id, id, payment_provider, merchant_ref, live)
      values (${orgId}, ${id}, 'stripe', ${"acct_" + orgId}, false)`,
    cm__payment_merchant_accounts: sql`(org_id, payment_provider, provider_account_id, id, external_ref)
      values (${route}, ${"acct_" + orgId})`,
    cm__provider_operations: sql`(org_id, payment_provider, provider_account_id, merchant_account_id,
      operation_key, operation, request_digest, state) values (${route}, 'purchase', 'create', 'digest', 'prepared')`,
    cm__tax_accounts: sql`(org_id, id, tax_provider, account_ref) values (${orgId}, ${id}, 'stripe_tax', 'tax')`,
    cm__tax_operations: sql`(org_id, tax_provider, tax_account_id, operation_key, operation, request_digest, state)
      values (${orgId}, 'stripe_tax', ${id}, 'sale', 'commit', 'digest', 'prepared')`,
    cm__payment_consents: sql`(org_id, id, customer_id, scope, version, text_hash, accepted_at)
      values (${orgId}, ${id}, ${id}, 'stored_credential', '1', 'hash', now())`,
    cm__payment_snapshots: sql`(org_id, id, money, lines, tax, currency, customer_details_ciphertext)
      values (${orgId}, ${id}, '{"minor":"100"}', '[]', '{}', 'USD', 'ciphertext')`,
    cm__provider_payouts: sql`(org_id, payment_provider, provider_account_id, merchant_account_id,
      provider_payout_id, kind, status, amount_minor, currency, provider_created_at, livemode)
      values (${route}, 'po_1', 'payout', 'paid', 100, 'USD', now(), false)`,
    cm__provider_balance_transactions: sql`(org_id, payment_provider, provider_account_id, merchant_account_id,
      provider_balance_txn_id, provider_payout_id, provider_type, gross_minor, fee_minor, net_minor,
      currency, status, provider_created_at, livemode)
      values (${route}, 'txn_1', 'po_1', 'charge', 100, 0, 100, 'USD', 'available', now(), false)`,
    cm__provider_finance_state: sql`(org_id, payment_provider, provider_account_id, merchant_account_id, feed)
      values (${route}, 'payouts')`,
  };
}

for (const install of ["fresh", "upgrade"]) {
  test(`payment tables on ${install} enforce tenant isolation and replay without policy changes`, async (t) => {
    const admin = await testDatabase(`rls_payment_${install}`);
    const { role, roleDb } = await makeAppRole(t, admin);
    const { orgId: a } = await seedShop(admin.db);
    const { orgId: b } = await seedShop(admin.db);
    const id = randomUUID();
    const rows = paymentRows(a, id);
    const otherRows = paymentRows(b, id);
    const names = Object.keys(rows) as (keyof typeof rows)[];
    const fresh = await inventory(admin.pool);
    assert.deepEqual(policyGaps(fresh), []);
    for (const name of names) assert.ok(fresh.some(table => table.name === name), name);

    const migrate = async () => {
      const client = await admin.pool.connect();
      try {
        for (const file of [
          "0835_payment_routing_and_accounts.sql", "0836_payment_subscriptions_and_finance.sql",
          "0837_payment_identity_unique_indexes.sql", "0838_payment_lookup_and_replay_indexes.sql",
          "0839_payment_route_and_engine_constraints.sql", "0840_preorg_checkout_handle_lookup.sql",
          "0841_payment_immutability_and_constraints_cutover.sql", "0842_money_timeline_and_neutral_projections.sql",
          "0843_payment_cutover_completeness.sql",
        ]) {
          await runMigrationFile(client, readFileSync(new URL(`../../db/${file}`, import.meta.url), "utf8"));
        }
      } finally {
        client.release();
      }
    };
    if (install === "fresh") await runActivation(admin.url, "rollback_tenant_rls.sql");
    const paymentView = (await admin.pool.query("SELECT pg_get_viewdef('base.cm__payment_acceptance_v'::regclass) AS definition")).rows[0].definition;
    // Recreate the dependent route FKs from 0839 along with the account tables in this fixture.
    await admin.pool.query(`drop table ${names.map(name => `base.${pg.escapeIdentifier(name)}`).join(", ")} cascade`);
    await migrate();
    await admin.pool.query(`CREATE VIEW base.cm__payment_acceptance_v WITH (security_invoker=true) AS ${paymentView}`);
    if (install === "fresh") {
      const inactive = await inventory(admin.pool);
      assert.ok(inactive.every(table => !table.enabled && !table.forced && !table.policies.length));
      await runActivation(admin.url, "tenant_rls.sql");
    } else {
      assert.deepEqual(policyGaps(await inventory(admin.pool), { allowLegacyExpression: true }), []);
      await admin.pool.query(helperMigration());
    }
    assert.deepEqual(await inventory(admin.pool), fresh);
    await grantAppRole(admin.pool, role);
    await assertRestricted(roleDb.pool, role);

    const blocked = (error: unknown) => isPolicyViolation((error as Error).cause);
    for (const name of names) await t.test(name, async () => {
      const table = sql`base.${sql.identifier(name)}`;
      const insert = sql`insert into ${table} ${rows[name]}`;
      const read = sql`select org_id from ${table}`;
      const update = sql`update ${table} set org_id = org_id where org_id = ${a}`;
      await assert.rejects(async () => roleDb.db.execute(insert), blocked);
      await assert.rejects(withTx(roleDb.db, tx => tx.execute(insert), { orgId: b }), blocked);
      await withTx(roleDb.db, async tx => {
        assert.equal((await tx.execute(insert)).rowCount, 1);
        assert.equal((await tx.execute(update)).rowCount, 1);
      }, { orgId: a });
      assert.deepEqual((await roleDb.db.execute(read)).rows, []);
      assert.equal((await roleDb.db.execute(update)).rowCount, 0);
      await assert.rejects(withTx(roleDb.db, tx => tx.execute(
        sql`update ${table} set org_id = ${b} where org_id = ${a}`,
      ), { orgId: a }), (error: Error) => blocked(error) || (
        error.cause instanceof pg.DatabaseError && error.cause.code === "23514"
        && error.cause.message.includes(`immutable_column: ${name}.org_id`)
      ));
      await withTx(roleDb.db, async tx => {
        assert.deepEqual((await tx.execute(read)).rows, []);
        assert.equal((await tx.execute(update)).rowCount, 0);
        await tx.execute(sql`insert into ${table} ${otherRows[name]}`);
        assert.deepEqual((await tx.execute(read)).rows, [{ org_id: b }]);
      }, { orgId: b });
    });

    await migrate();
    assert.deepEqual(await inventory(admin.pool), fresh);
    await withTx(roleDb.db, async tx => {
      for (const name of [...names, "cm__finance_payouts_v", "cm__finance_balance_transactions_v"]) {
        const result = await tx.execute(sql`select org_id from base.${sql.identifier(name)}`);
        assert.deepEqual(result.rows, [{ org_id: a }], name);
      }
      await assert.rejects(tx.transaction(sp => sp.execute(sql`update base.cm__payment_snapshots set money = '{}'`)),
        (error: Error) => error.cause instanceof pg.DatabaseError && error.cause.code === "23514"
          && error.cause.message.includes("immutable_column: cm__payment_snapshots.money"));
      const erased = await tx.execute(sql`update base.cm__payment_snapshots
        set customer_details_ciphertext = null, erased_at = now() returning money, customer_details_ciphertext`);
      assert.deepEqual(erased.rows, [{ money: { minor: "100" }, customer_details_ciphertext: null }]);
    }, { orgId: a });
  });
}
function fraudRows(orgId: string, id: string) {
  return {
    cm__fraud_accounts: sql`(org_id, id, fraud_provider, account_ref) values (${orgId}, ${id}, 'signifyd', ${"sig_" + orgId})`,
    cm__fraud_evaluations: sql`(org_id, id, fraud_provider, fraud_account_id, checkout_id, mode, state, idempotency_key, hold_until_decision)
      values (${orgId}, ${id}, 'signifyd', ${id}, ${id}, 'pre_auth', 'queued', 'pre_auth:1', true)`,
    cm__fraud_operations: sql`(org_id, fraud_provider, fraud_account_id, operation_key, operation, request_digest, state, evaluation_id)
      values (${orgId}, 'signifyd', ${id}, 'sale:1', 'sale', 'digest', 'prepared', ${id})`,
  };
}

for (const install of ["fresh", "upgrade"]) {
  test(`fraud tables on ${install} enforce tenant isolation with app.org_id unset, wrong and matching, and replay without policy changes`, async (t) => {
    const admin = await testDatabase(`rls_fraud_${install}`);
    const { role, roleDb } = await makeAppRole(t, admin);
    const { orgId: a } = await seedShop(admin.db);
    const { orgId: b } = await seedShop(admin.db);
    const id = randomUUID();
    for (const org of [a, b]) {
      const cart = randomUUID();
      await admin.pool.query("insert into base.cm__carts (org_id, id, token, key_sha256, currency) values ($1, $2, $3, $4, 'CAD')",
        [org, cart, randomBytes(12).toString("hex"), randomBytes(32).toString("hex")]);
      await admin.pool.query(`insert into base.cm__checkouts (org_id, id, cart_id, cart_version, currency, subtotal_minor, lines, expires_at)
        values ($1, $2, $3, 1, 'CAD', 0, '[]'::jsonb, now() + interval '1 hour')`, [org, id, cart]);
    }
    const rows = fraudRows(a, id);
    const otherRows = fraudRows(b, id);
    const names = Object.keys(rows) as (keyof typeof rows)[];
    const fresh = await inventory(admin.pool);
    assert.deepEqual(policyGaps(fresh), []);
    for (const name of names) assert.ok(fresh.some(table => table.name === name), name);
    const migrate = async () => {
      const client = await admin.pool.connect();
      try {
        await runMigrationFile(client, readFileSync(new URL("../../db/0855_fraud_provider_accounts_and_evaluations.sql", import.meta.url), "utf8"));
      } finally {
        client.release();
      }
    };
    if (install === "fresh") await runActivation(admin.url, "rollback_tenant_rls.sql");
    await admin.pool.query(`drop table ${names.map(name => `base.${pg.escapeIdentifier(name)}`).join(", ")} cascade`);
    await migrate();
    if (install === "fresh") {
      const inactive = await inventory(admin.pool);
      assert.ok(inactive.filter(table => names.includes(table.name as never)).every(table => !table.enabled && !table.forced && !table.policies.length));
      await runActivation(admin.url, "tenant_rls.sql");
    } else {
      assert.deepEqual(policyGaps(await inventory(admin.pool), { allowLegacyExpression: true }), []);
      await admin.pool.query(helperMigration());
    }
    assert.deepEqual(await inventory(admin.pool), fresh);
    await grantAppRole(admin.pool, role);
    await assertRestricted(roleDb.pool, role);

    const blocked = (error: unknown) => isPolicyViolation((error as Error).cause);
    for (const name of names) await t.test(name, async () => {
      const table = sql`base.${sql.identifier(name)}`;
      const insert = sql`insert into ${table} ${rows[name]}`;
      const read = sql`select org_id from ${table}`;
      await assert.rejects(async () => roleDb.db.execute(insert), blocked, "app.org_id unset");
      await assert.rejects(withTx(roleDb.db, tx => tx.execute(insert), { orgId: b }), blocked, "app.org_id names the other shop");
      await withTx(roleDb.db, async tx => assert.equal((await tx.execute(insert)).rowCount, 1), { orgId: a });
      assert.deepEqual((await roleDb.db.execute(read)).rows, [], "unset reads nothing");
      await withTx(roleDb.db, async tx => {
        assert.deepEqual((await tx.execute(read)).rows, [], "the other shop reads nothing");
        await tx.execute(sql`insert into ${table} ${otherRows[name]}`);
        assert.deepEqual((await tx.execute(read)).rows, [{ org_id: b }]);
      }, { orgId: b });
      await withTx(roleDb.db, async tx => assert.deepEqual((await tx.execute(read)).rows, [{ org_id: a }]), { orgId: a });
    });

    await migrate();
    assert.deepEqual(await inventory(admin.pool), fresh, "replaying 0855 changes no policy");
  });
}

test("the platform app catalogue gets its forced platform policies from 0846 when installed after tenant activation", async (t) => {
  const db = await testDatabase("rls_platform_apps_upgrade");
  t.after(db.drop);
  const activated = await inventory(db.pool);
  assert.deepEqual(policyGaps(activated), []);
  await db.pool.query(`drop policy platform_apps_read on base.cm__platform_apps; drop policy platform_apps_write on base.cm__platform_apps;
    drop policy platform_apps_update on base.cm__platform_apps; alter table base.cm__platform_apps no force row level security, disable row level security`);
  assert.deepEqual(policyGaps(await inventory(db.pool)), ["cm__platform_apps: needs forced RLS with the platform policies"]);
  const migration = readFileSync(new URL("../../db/0846_platform_apps.sql", import.meta.url), "utf8");
  await db.pool.query(migration);
  const preHelper = await inventory(db.pool);
  assert.deepEqual(policyGaps(preHelper, { allowLegacyExpression: true }), []);
  await db.pool.query(migration);
  assert.deepEqual(await inventory(db.pool), preHelper);
  await db.pool.query(helperMigration());
  assert.deepEqual(await inventory(db.pool), activated);
});

test("only a session bound to the platform org writes the platform app catalogue, every session reads it, and none deletes it", async (t) => {
  const db = await testDatabase("rls_platform_apps");
  const { role, roleDb } = await makeAppRole(t, db);
  await db.pool.query(`grant usage on schema base to ${role}; grant select, insert, update, delete on all tables in schema base to ${role}`);
  await runActivation(db.url, "grant_app_role.sql", role);
  await assertRestricted(roleDb.pool, role);
  const platformOrg = "00000000-0000-8000-8000-000000000001";
  const id = randomUUID();
  await db.pool.query("insert into base.cm__platform_apps (id, handle, title, client_id) values ($1, 'rls-probe', 'Probe', $2)", [id, randomBytes(16).toString("hex")]);
  const refused = { code: "42501" };
  for (const orgId of [randomUUID(), undefined]) {
    await withTx(roleDb.db, async (tx) => {
      assert.deepEqual((await tx.execute(sql`select handle from base.cm__platform_apps where id = ${id} for share`)).rows, [{ handle: "rls-probe" }]);
      const attempt = (statement: SQL) => tx.transaction((sp) => sp.execute(statement)).catch((e: { cause?: unknown }) => { throw e.cause ?? e; });
      await assert.rejects(attempt(sql`insert into base.cm__platform_apps (id, handle, title, client_id) values (${randomUUID()}, 'rls-intruder', 'x', ${randomBytes(16).toString("hex")})`), refused);
      await assert.rejects(attempt(sql`update base.cm__platform_apps set title = 'Hijacked' where id = ${id}`), refused);
      await assert.rejects(attempt(sql`delete from base.cm__platform_apps where id = ${id}`), refused);
    }, orgId ? { orgId } : undefined);
  }
  await withTx(roleDb.db, async (tx) => {
    assert.equal((await tx.execute(sql`update base.cm__platform_apps set title = 'Renamed' where id = ${id}`)).rowCount, 1);
    await assert.rejects(tx.transaction((sp) => sp.execute(sql`delete from base.cm__platform_apps where id = ${id}`)), (e: { cause?: { code?: string } }) => e.cause?.code === "42501");
  }, { orgId: platformOrg });
  assert.deepEqual((await db.pool.query("select title from base.cm__platform_apps where id = $1", [id])).rows, [{ title: "Renamed" }]);
});

test("legacy upgrades repair seven missing policies only after tenant activation", async (t) => {
  const db = await testDatabase("rls_legacy_upgrade");
  t.after(db.drop);
  const migration = readFileSync(new URL("../../db/0802_legacy_org_rls.sql", import.meta.url), "utf8");
  const legacy = [
    "cm__customer_payment_methods",
    "cm__discount_redeem_code_bulk_creations",
    "cm__discount_redeem_codes",
    "cm__subscription_cycle_charge_attempts",
    "cm__subscription_cycle_charges",
    "cm__subscription_discounts",
    "cm__subscription_drafts",
  ];
  const fresh = await inventory(db.pool);
  await runActivation(db.url, "rollback_tenant_rls.sql");
  const inactive = await inventory(db.pool);
  await db.pool.query(migration);
  assert.deepEqual(await inventory(db.pool), inactive);

  // Simulate the seven tables arriving after activation without rebuilding the database.
  for (const name of legacy) await db.pool.query(`alter table base.${name} rename to pending_${name}`);
  await runActivation(db.url, "tenant_rls.sql");
  for (const name of legacy) await db.pool.query(`alter table base.pending_${name} rename to ${name}`);
  assert.deepEqual(policyGaps(await inventory(db.pool)), legacy.map((name) => `${name}: needs one forced RLS policy`));

  await db.pool.query(migration);
  const upgraded = await inventory(db.pool);
  assert.deepEqual(policyGaps(upgraded, { allowLegacyExpression: true }), []);
  await db.pool.query(migration);
  assert.deepEqual(await inventory(db.pool), upgraded);
  await db.pool.query(helperMigration());
  assert.deepEqual(await inventory(db.pool), fresh);
});

test("0803 leaves inactive tenant tables unchanged", async (t) => {
  const db = await testDatabase("rls_money_inactive");
  t.after(db.drop);
  await runActivation(db.url, "rollback_tenant_rls.sql");
  const inactive = await inventory(db.pool);
  assert.ok(inactive.every(table => !table.enabled && !table.forced && !table.policies.length));
  await db.pool.query(readFileSync(new URL("../../db/0803_legacy_money_rls.sql", import.meta.url), "utf8"));
  assert.deepEqual(await inventory(db.pool), inactive);
});

test("activation fails if a required loyalty table is missing", async (t) => {
  const db = await testDatabase("rls_loyalty");
  t.after(db.drop);
  await db.pool.query("alter table base.cm__mod_loyalty_earned_orders rename to loyalty_earned_orders_hidden");
  await db.pool.query("create table base.cm__unprotected_probe (org_id uuid not null)");
  const before = await inventory(db.pool);

  await assert.rejects(runActivation(db.url, "tenant_rls.sql"), {
    status: 3,
    message: /P0001.*cm__mod_loyalty_earned_orders/,
  });
  assert.deepEqual(await inventory(db.pool), before);
});

test("checkout handles respect both the verified host and the bound shop after PUBLIC revocation", async (t) => {
  const admin = await testDatabase("rls_checkout_handle");
  const { role, roleDb } = await makeAppRole(t, admin, { grantAll: true });
  const a = await credentialedShop(admin, "a");
  const b = await credentialedShop(admin, "b");
  await runActivation(admin.url, "revoke_public_lookups.sql");
  const signature = "base.cm_preorg_checkout_handle_orgs(text, uuid)";
  const publicAccess = async () => (await admin.pool.query(
    "select has_function_privilege('public', $1, 'EXECUTE') as allowed", [signature],
  )).rows[0].allowed;
  assert.equal(await publicAccess(), false);

  // Simulate installation after the session lookup already has a restricted grant list.
  await admin.pool.query(`revoke execute on function ${signature} from ${role}`);
  await admin.pool.query(readFileSync(new URL("../../db/0840_preorg_checkout_handle_lookup.sql", import.meta.url), "utf8"));
  assert.equal(await publicAccess(), false);
  assert.equal(await checkoutHandleOrg(roleDb.db, a.checkoutHandle), a.orgId);
  assert.equal(await checkoutHandleOrg(roleDb.db, b.checkoutHandle, b.orgId), b.orgId);
  assert.equal(await checkoutHandleOrg(roleDb.db, b.checkoutHandle, a.orgId), undefined);
  assert.equal(await checkoutHandleOrg(roleDb.db, "missing"), undefined);
  await withTx(roleDb.db, async tx => {
    assert.equal(await checkoutHandleOrg(tx, a.checkoutHandle), a.orgId);
    assert.equal(await checkoutHandleOrg(tx, b.checkoutHandle), undefined);
    assert.equal(await checkoutHandleOrg(tx, b.checkoutHandle, b.orgId), undefined);
  }, { orgId: a.orgId });
});

test("a nonexistent app login fails without changing any lookup privileges", async (t) => {
  const db = await testDatabase("rls_grant");
  t.after(db.drop);
  const privileges = async () => (await db.pool.query(`
    select oid::regprocedure::text as lookup, proacl::text as acl from pg_proc
    where pronamespace = 'base'::regnamespace and prosecdef order by 1`)).rows;
  const before = await privileges();
  assert.equal(before.length, LOOKUP_CALLS.length);
  const missing = `missing_${randomBytes(8).toString("hex")}`;
  await assert.rejects(runActivation(db.url, "grant_app_role.sql", missing), { status: 3, message: new RegExp(missing) });
  assert.deepEqual(await privileges(), before);
  await assert.rejects(runActivation(db.url, "grant_app_role.sql"), { status: 3 });
  assert.deepEqual(await privileges(), before);
});

const restrictedLookups = [
  "base.cm_preorg_console_binding(text, text)",
  "base.cm_preorg_domain_owner(text)",
  "base.cm_preorg_stripe_connect_account(text, boolean)",
  "base.cm_preorg_paypal_merchant(text, boolean)",
  "base.cm_preorg_shipping_account_org(text, text, text)",
  "base.cm_gov_outcome_claim_for_mode(uuid, timestamptz, timestamptz, bigint, uuid, text)",
];
const restrictedCalls = LOOKUP_CALLS.filter(call => restrictedLookups.some(signature => call.includes(signature.split("(")[0])));

test("an early PUBLIC revoke names and blocks the serving login until it inherits EXECUTE", async (t) => {
  const db = await testDatabase("rls_early");
  const { role, roleDb } = await makeAppRole(t, db);
  const app = `new_app_${randomBytes(8).toString("hex")}`;
  await db.pool.query(`create role ${app} login`);
  try {
    await db.pool.query(`grant usage on schema base to ${role}, ${app}; grant select on all tables in schema base to ${role}`);
    await runActivation(db.url, "grant_app_role.sql", app);
    assert.equal(restrictedCalls.length, restrictedLookups.length);
    for (const sql of LOOKUP_CALLS) {
      if (restrictedCalls.includes(sql)) await assert.rejects(roleDb.pool.query(sql), { code: "42501" });
      else await roleDb.pool.query(sql);
    }
    const notices = await runActivation(db.url, "revoke_public_lookups.sql");
    assert.ok(notices.includes(role) && !notices.includes(app), notices);
    for (const sql of LOOKUP_CALLS) await assert.rejects(roleDb.pool.query(sql), { code: "42501" });

    await db.pool.query(`grant ${app} to ${role}`);
    const repeated = await runActivation(db.url, "revoke_public_lookups.sql");
    assert.ok(!repeated.includes(role), repeated);
    for (const sql of LOOKUP_CALLS) await roleDb.pool.query(sql);
  } finally {
    await db.pool.query(`drop owned by ${app}; drop role ${app}`);
  }
});

test("rollback removes tenant policies and both RLS flags and restores only previously public lookups to a table-only login", async (t) => {
  const db = await testDatabase("rls_rollback");
  const { role, roleDb } = await makeAppRole(t, db);
  await db.pool.query(`grant usage on schema base to ${role}; grant select on all tables in schema base to ${role}`);
  await db.pool.query("create table base.cm__rollback_probe (org_id uuid not null)");
  await runActivation(db.url, "tenant_rls.sql");
  await runActivation(db.url, "revoke_public_lookups.sql");
  for (const sql of LOOKUP_CALLS) await assert.rejects(roleDb.pool.query(sql), { code: "42501" });
  const activated = await inventory(db.pool);
  assert.deepEqual(policyGaps(activated), []);

  const clean = activated.map(table => ({ ...table, enabled: false, forced: false, policies: [] }));
  const restored = async () => {
    for (const sql of LOOKUP_CALLS) {
      if (restrictedCalls.includes(sql)) await assert.rejects(roleDb.pool.query(sql), { code: "42501" });
      else await roleDb.pool.query(sql);
    }
    const { rows } = await db.pool.query(`select has_function_privilege('public', f, 'EXECUTE') as allowed
      from unnest($1::text[]) f`, [restrictedLookups]);
    assert.deepEqual(rows, restrictedLookups.map(() => ({ allowed: false })));
  };
  await runActivation(db.url, "rollback_tenant_rls.sql");
  await restored();
  assert.deepEqual(await inventory(db.pool), clean);
  await runActivation(db.url, "rollback_tenant_rls.sql");
  await restored();
  assert.deepEqual(await inventory(db.pool), clean);
});

test("rollback takes no lock on the tables activation leaves alone, so a running cron does not abort it", async (t) => {
  const db = await testDatabase("rls_rollback_locks");
  t.after(db.drop);
  const cron = await db.pool.connect();
  try {
    // A cron dispatcher mid-transaction on both rotation tables, as runHourlyReconcile and queueSchedule hold them.
    await cron.query("begin; lock table base.cm__reconcile_schedule in row exclusive mode; lock table base.cm__shop_cron_schedule in row exclusive mode");
    await runActivation(db.url, "rollback_tenant_rls.sql");
    const { rows } = await db.pool.query("select count(*)::int as n from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'base' and c.relrowsecurity");
    assert.equal(rows[0].n, 0);
  } finally {
    await cron.query("rollback");
    cron.release();
  }
  for (const name of Object.keys(exceptions)) assert.match(readFileSync(rollback, "utf8"), new RegExp(`'${name}'`), `rollback excludes ${name}, as activation does`);
});

test("rollback also releases the cron rotation tables when the activation text of e8c0c0c4 put its policy on them", async (t) => {
  const db = await testDatabase("rls_rollback_e8c0");
  t.after(db.drop);
  // e8c0c0c4's tenant_rls.sql: the same SQL with no exception for the two cron rotation tables.
  const current = readFileSync(activation, "utf8");
  const earlier = current.replace(/'cm__schema_migrations', -- Global migration ledger\.\n\s*'cm__reconcile_schedule', --[^\n]*\n\s*'cm__shop_cron_schedule'  --[^\n]*\n/,
    "'cm__schema_migrations'  -- Global migration ledger.\n");
  assert.notEqual(earlier, current);
  await db.pool.query(earlier);
  const activated = await inventory(db.pool);
  assert.deepEqual(activated.filter(({ name }) => name === "cm__reconcile_schedule" || name === "cm__shop_cron_schedule").map(({ forced }) => forced), [true, true]);

  await runActivation(db.url, "rollback_tenant_rls.sql");
  assert.deepEqual(await inventory(db.pool), activated.map(table => ({ ...table, enabled: false, forced: false, policies: [] })));
});

test("the app role sees its org in withTx and cannot reuse a prior bind", async (t) => {
  const db = await testDatabase("rls_client");
  const { role, roleDb } = await makeAppRole(t, db);
  const a = await seedShop(db.db);
  const b = await seedShop(db.db);
  await db.pool.query(`
    grant usage on schema base to ${role};
    grant select on base.cm__shops to ${role};
    grant select, insert, update, delete on base.cm__catalog_versions to ${role};
    grant select, insert, update, delete on base.cm__products to ${role};
    alter table base.cm__locations owner to ${role}
  `);
  await assertRestricted(roleDb.pool, role);
  const getProducts = "select org_id from base.cm__products order by org_id";
  const getLocations = "select org_id from base.cm__locations order by org_id";
  assert.deepEqual((await db.pool.query(getProducts)).rows, [a.orgId, b.orgId].sort().map(org_id => ({ org_id })));
  assert.deepEqual((await roleDb.pool.query(getProducts)).rows, []);

  const sameOrg = (org_id: string) => [{ org_id }];
  const read = (orgId: string) => withTx(roleDb.db, async tx => ({
    products: (await tx.execute(sql.raw(getProducts))).rows,
    locations: (await tx.execute(sql.raw(getLocations))).rows,
  }), { orgId, accessMode: "read only" });
  assert.deepEqual(await read(a.orgId), { products: sameOrg(a.orgId), locations: sameOrg(a.orgId) });
  assert.deepEqual((await roleDb.pool.query(getProducts)).rows, []);
  assert.deepEqual(await read(b.orgId), { products: sameOrg(b.orgId), locations: sameOrg(b.orgId) });
  await assert.rejects(withTx(roleDb.db, async tx => {
    assert.deepEqual((await tx.execute(sql.raw(getProducts))).rows, sameOrg(a.orgId));
    throw new Error("rollback probe");
  }, { orgId: a.orgId }), /rollback probe/);
  assert.deepEqual((await roleDb.pool.query(getProducts)).rows, []);
  assert.deepEqual(await withTx(roleDb.db, async tx => (await tx.execute(sql.raw(getProducts))).rows), []);
  await assert.rejects(withTx(roleDb.db, async () => assert.fail("entered an invalid org"), { orgId: "" }), /Invalid transaction org ID/);

  const otherProduct = randomUUID();
  await assert.rejects(withTx(roleDb.db, tx => tx.execute(sql`
    insert into base.cm__products (org_id, id, legacy_id, handle, title)
    values (${b.orgId}, ${otherProduct}, 101, 'probe', 'Probe')
  `), { orgId: a.orgId }), error => isPolicyViolation((error as Error).cause));
  const ownProduct = await withTx(roleDb.db, tx => tx.execute(sql`
    insert into base.cm__products (org_id, id, legacy_id, handle, title)
    values (${a.orgId}, ${otherProduct}, 101, 'probe', 'Probe') returning org_id
  `), { orgId: a.orgId });
  assert.deepEqual(ownProduct.rows, sameOrg(a.orgId));

  const platformKey = `cmplat_${randomBytes(32).toString("base64url")}`;
  const response = await platformShopRoutes(roleDb.db, platformKey).request("/admin/v1/platform/shops", {
    headers: { authorization: `Bearer ${platformKey}` },
  });
  assert.equal(response.status, 200);
  const { shops } = await response.json() as { shops: { orgId: string }[] };
  assert.deepEqual(shops.map(({ orgId }) => orgId), [a.orgId, b.orgId].sort());
});

// Isolate policy behavior from the business constraints on disposable sentinel rows.
// The login, base tables, and RLS definitions are the same as in the catalog test.
async function seedPolicySentinels(pool: pg.Pool, names: string[], orgIds: string[]) {
  const { rows: constraints } = await pool.query<{ name: string; constraint: string }>(`
    select c.relname as name, k.conname as constraint
    from pg_constraint k join pg_class c on c.oid = k.conrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'base' and (
      (c.relname = any($1) and k.contype in ('f', 'p', 'u', 'c', 'x'))
      -- The shops directory is outside the sweep but references the account keys.
      or (c.relname = 'cm__shops' and k.contype = 'f' and k.confrelid in
        ('base.cm__payment_accounts'::regclass, 'base.cm__tax_accounts'::regclass, 'base.cm__landed_cost_accounts'::regclass, 'base.cm__fraud_accounts'::regclass))
    )
    order by (k.contype = 'f') desc, c.relname, k.conname`, [names]);
  for (const row of constraints) {
    await pool.query(`alter table base.${pg.escapeIdentifier(row.name)} drop constraint ${pg.escapeIdentifier(row.constraint)}`);
  }

  const { rows: columns } = await pool.query<{ name: string; columns: string[] }>(`
    select c.relname as name, array_agg(a.attname::text order by a.attnum) as columns
    from pg_attribute a join pg_class c on c.oid = a.attrelid join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'base' and c.relname = any($1)
      and a.attnum > 0 and not a.attisdropped and a.attnotnull and a.attidentity = '' and a.attname <> 'org_id'
    group by c.relname`, [names]);
  for (const row of columns) {
    const actions = row.columns.map(column => `alter column ${pg.escapeIdentifier(column)} drop not null`);
    await pool.query(`alter table base.${pg.escapeIdentifier(row.name)} ${actions.join(", ")}`);
  }
  for (const name of names) {
    const table = `base.${pg.escapeIdentifier(name)}`;
    await pool.query(`alter table ${table} disable trigger user`);
    await pool.query(`insert into ${table} (org_id) values ($1), ($2)`, orgIds);
  }
}

test("the restricted app role cannot read or change other shops on any policy table", async (t) => {
  const admin = await testDatabase("rls_sweep");
  const { role, roleDb } = await makeAppRole(t, admin);
  await admin.pool.query(`grant usage on schema base to ${role};
    grant select, insert, update, delete on all tables in schema base to ${role};
    grant usage on all sequences in schema base to ${role}`);
  await assertRestricted(roleDb.pool, role);

  const tables = await inventory(admin.pool);
  assert.deepEqual(policyGaps(tables), []);
  const names = tables.filter(({ name }) => !Object.hasOwn(exceptions, name) && !Object.hasOwn(platformTables, name)).map(({ name }) => name);
  const [a, b] = [randomUUID(), randomUUID()].sort();
  await seedPolicySentinels(admin.pool, names, [a, b]);

  for (const name of names) await t.test(name, async () => {
    const read = `select org_id from base.${pg.escapeIdentifier(name)} where org_id in ($1, $2) order by org_id`;
    assert.deepEqual((await admin.pool.query(read, [a, b])).rows, [{ org_id: a }, { org_id: b }]);
    assert.deepEqual((await roleDb.pool.query(read, [a, b])).rows, []);
    const table = sql`base.${sql.identifier(name)}`;
    await withTx(roleDb.db, async tx => {
      assert.deepEqual((await tx.execute(sql`select org_id from ${table}`)).rows, [{ org_id: a }]);
      assert.equal((await tx.execute(sql`update ${table} set org_id = org_id where org_id = ${b}`)).rowCount, 0);
      assert.equal((await tx.execute(sql`delete from ${table} where org_id = ${b}`)).rowCount, 0);
      const blocked = (error: unknown) => isPolicyViolation((error as Error).cause);
      await assert.rejects(tx.transaction(sp => sp.execute(sql`insert into ${table} (org_id) values (${b})`)), blocked);
      await assert.rejects(tx.transaction(sp => sp.execute(sql`update ${table} set org_id = ${b} where org_id = ${a}`)), blocked);
    }, { orgId: a });
    assert.deepEqual((await admin.pool.query(read, [a, b])).rows, [{ org_id: a }, { org_id: b }]);
  });
});

test("routing rules and fallbacks force tenant isolation even before RLS activation", async (t) => {
  const admin = await testDatabase("rls_routing");
  await runActivation(admin.url, "rollback_tenant_rls.sql");
  const { role, roleDb } = await makeAppRole(t, admin);
  const { orgId } = await seedShop(admin.db);
  const { orgId: other } = await seedShop(admin.db);
  const migration = readFileSync(new URL("../../db/0857_payment_routing_rules.sql", import.meta.url), "utf8");
  await admin.pool.query(migration);
  await grantAppRole(admin.pool, role);
  const routing = (await inventory(admin.pool)).filter(row => row.name.startsWith("cm__payment_routing_"));
  assert.equal(routing.length, 2);
  assert.deepEqual(policyGaps(routing, { allowLegacyExpression: true }), []);
  await admin.pool.query(helperMigration());
  assert.deepEqual(policyGaps((await inventory(admin.pool)).filter(row => row.name.startsWith("cm__payment_routing_"))), []);
  const id = randomUUID();
  const fallback = randomUUID();
  const rows = paymentRows(orgId, id);
  await admin.db.execute(sql`insert into base.cm__payment_accounts ${rows.cm__payment_accounts}`);
  await admin.db.execute(sql`insert into base.cm__payment_merchant_accounts ${rows.cm__payment_merchant_accounts}`);
  await admin.db.execute(sql`insert into base.cm__payment_merchant_accounts
    (org_id, payment_provider, provider_account_id, id, external_ref) values (${orgId}, 'stripe', ${id}, ${fallback}, 'second')`);
  const inserts = {
    rules: sql`(org_id, id, priority, name, payment_provider, provider_account_id, merchant_account_id, created_by)
      values (${orgId}, ${id}, 1, 'primary', 'stripe', ${id}, ${id}, 'test')`,
    fallbacks: sql`(org_id, rule_id, position, payment_provider, provider_account_id, merchant_account_id)
      values (${orgId}, ${id}, 1, 'stripe', ${id}, ${fallback})`,
  };
  for (const [suffix, values] of Object.entries(inserts)) {
    const table = sql`base.${sql.identifier("cm__payment_routing_" + suffix)}`;
    const insert = sql`insert into ${table} ${values}`;
    const read = sql`select org_id from ${table}`;
    await assert.rejects(withTx(roleDb.db, tx => tx.execute(insert), { orgId: other }),
      (error: Error) => isPolicyViolation(error.cause));
    await withTx(roleDb.db, async tx => {
      await tx.execute(insert);
      assert.deepEqual((await tx.execute(read)).rows, [{ org_id: orgId }]);
    }, { orgId });
    assert.deepEqual((await roleDb.db.execute(read)).rows, []);
    assert.deepEqual((await withTx(roleDb.db, tx => tx.execute(read), { orgId: other })).rows, []);
  }
});

test("0865 forces PayPal state isolation before activation and preserves it on replay", async (t) => {
  const admin = await testDatabase("rls_paypal");
  await runActivation(admin.url, "rollback_tenant_rls.sql");
  const { role, roleDb } = await makeAppRole(t, admin);
  await admin.pool.query(`grant usage on schema base to ${role}; grant update on base.cm__gov_keys to ${role}`);
  const migration = readFileSync(new URL("../../db/0865_paypal_complete_payments.sql", import.meta.url), "utf8");
  await admin.pool.query(migration);
  const states = async () => (await inventory(admin.pool)).filter(row => row.name === "cm__paypal_connect_states");
  const policies = await states();
  assert.equal(policies.length, 1);
  assert.deepEqual(policyGaps(policies, { allowLegacyExpression: true }), []);
  const { orgId } = await seedShop(admin.db);
  const { orgId: other } = await seedShop(admin.db);
  const insert = sql`insert into base.cm__paypal_connect_states
    (org_id, id, state_sha256, nonce_sha256, actor_key_id, live, return_origin, expires_at)
    values (${orgId}, gen_random_uuid(), 'state', 'nonce', gen_random_uuid(), false, 'https://shop.test', now() + interval '1 hour')`;
  const read = sql`select org_id from base.cm__paypal_connect_states`;
  await assert.rejects(withTx(roleDb.db, tx => tx.execute(insert), { orgId: other }),
    (error: Error) => isPolicyViolation(error.cause));
  await withTx(roleDb.db, tx => tx.execute(insert), { orgId });
  await admin.pool.query(migration);
  assert.deepEqual(await states(), policies);
  assert.deepEqual((await roleDb.db.execute(read)).rows, []);
  assert.deepEqual((await withTx(roleDb.db, tx => tx.execute(read), { orgId: other })).rows, []);
  assert.deepEqual((await withTx(roleDb.db, tx => tx.execute(read), { orgId })).rows, [{ org_id: orgId }]);
});

test("0869 isolates segments even before activation and on replay", async (t) => {
  const admin = await testDatabase("rls_segments");
  await runActivation(admin.url, "rollback_tenant_rls.sql");
  const { role, roleDb } = await makeAppRole(t, admin);
  await admin.pool.query(`grant usage on schema base to ${role}; grant update on base.cm__customers to ${role}`);
  const migration = readFileSync(new URL("../../db/0869_customer_segments.sql", import.meta.url), "utf8");
  await admin.pool.query(migration);
  const { orgId } = await seedShop(admin.db);
  const { orgId: other } = await seedShop(admin.db);
  const insert = sql`insert into base.cm__customer_segments (org_id, name, query_ast)
    values (${orgId}, 'VIP', '{"combinator":"all","predicates":[{"field":"tag","op":"has","value":"vip"}]}')`;
  const read = sql`select org_id from base.cm__customer_segments`;
  await assert.rejects(withTx(roleDb.db, tx => tx.execute(insert), { orgId: other }),
    (error: Error) => isPolicyViolation(error.cause));
  await withTx(roleDb.db, tx => tx.execute(insert), { orgId });
  await admin.pool.query(migration);
  assert.deepEqual((await roleDb.db.execute(read)).rows, []);
  assert.deepEqual((await withTx(roleDb.db, tx => tx.execute(read), { orgId: other })).rows, []);
  await withTx(roleDb.db, async tx => {
    assert.equal((await tx.execute(sql`delete from base.cm__customer_segments`)).rowCount, 0);
  }, { orgId: other });
  assert.deepEqual((await withTx(roleDb.db, tx => tx.execute(read), { orgId })).rows, [{ org_id: orgId }]);
  await assert.rejects(withTx(roleDb.db, tx => tx.execute(sql`update base.cm__customer_segments set org_id = ${other}`), { orgId }),
    (error: Error) => isPolicyViolation(error.cause));
});

test("0914 isolates saved searches even before activation and on replay", async (t) => {
  const admin = await testDatabase("rls_saved_searches");
  await runActivation(admin.url, "rollback_tenant_rls.sql");
  const { role, roleDb } = await makeAppRole(t, admin);
  await admin.pool.query(`grant usage on schema base to ${role}; grant update on base.cm__products to ${role}`);
  const migration = readFileSync(new URL("../../db/0914_saved_searches.sql", import.meta.url), "utf8");
  await admin.pool.query(migration);
  const { orgId } = await seedShop(admin.db);
  const { orgId: other } = await seedShop(admin.db);
  const insert = sql`insert into base.cm__saved_searches (org_id, name, resource_type, query)
    values (${orgId}, 'Winter', 'PRODUCT', 'tag:winter')`;
  const read = sql`select org_id from base.cm__saved_searches`;
  await assert.rejects(withTx(roleDb.db, tx => tx.execute(insert), { orgId: other }),
    (error: Error) => isPolicyViolation(error.cause));
  await withTx(roleDb.db, tx => tx.execute(insert), { orgId });
  await admin.pool.query(migration);
  assert.deepEqual((await roleDb.db.execute(read)).rows, []);
  assert.deepEqual((await withTx(roleDb.db, tx => tx.execute(read), { orgId: other })).rows, []);
  await withTx(roleDb.db, async tx => {
    assert.equal((await tx.execute(sql`delete from base.cm__saved_searches`)).rowCount, 0);
  }, { orgId: other });
  assert.deepEqual((await withTx(roleDb.db, tx => tx.execute(read), { orgId })).rows, [{ org_id: orgId }]);
  await assert.rejects(withTx(roleDb.db, tx => tx.execute(sql`update base.cm__saved_searches set org_id = ${other}`), { orgId }),
    (error: Error) => isPolicyViolation(error.cause));
});

test("0870 forces managed shipping isolation before activation, preserves it on replay, and keeps the label ledger append-only", async (t) => {
  const admin = await testDatabase("rls_shipping");
  await runActivation(admin.url, "rollback_tenant_rls.sql");
  const { role, roleDb } = await makeAppRole(t, admin);
  await admin.pool.query(`grant usage on schema base to ${role}; grant update on base.cm__gov_keys to ${role}`);
  const migration = readFileSync(new URL("../../db/0870_archway_shipping_managed.sql", import.meta.url), "utf8");
  await admin.pool.query(migration);
  const shipping = async () => (await inventory(admin.pool)).filter(row => row.name === "cm__shipping_accounts" || row.name === "cm__shipping_label_ledger");
  const policies = await shipping();
  assert.equal(policies.length, 2);
  assert.deepEqual(policyGaps(policies, { allowLegacyExpression: true }), []);
  const { orgId } = await seedShop(admin.db);
  const { orgId: other } = await seedShop(admin.db);

  const account = (org: string, external = "user_a", mode = "test") => sql`insert into base.cm__shipping_accounts (org_id, provider, external_account_id, mode)
    values (${org}, 'easypost_managed', ${external}, ${mode}) returning id, billing_mode, markup_bps, status`;
  await assert.rejects(withTx(roleDb.db, tx => tx.execute(account(orgId)), { orgId: other }), (error: Error) => isPolicyViolation(error.cause));
  const { rows: [made] } = await withTx(roleDb.db, tx => tx.execute<{ id: string }>(account(orgId)), { orgId });
  assert.deepEqual({ ...made, id: null }, { id: null, billing_mode: "merchant_wallet", markup_bps: 0, status: "active" });
  const pgCode = (code: string) => (error: Error) => (error.cause as { code?: string }).code === code;
  await assert.rejects(withTx(roleDb.db, tx => tx.execute(account(orgId, "user_b")), { orgId }), pgCode("23505"), "one open account per mode");
  await assert.rejects(withTx(roleDb.db, tx => tx.execute(account(other)), { orgId: other }), pgCode("23505"), "an open account belongs to one shop");

  // The ledger row's label and account must be the row's own shop's; the label's own foreign keys are not what is tested here.
  const label = randomUUID();
  await admin.pool.query("alter table base.cm__shipping_labels disable trigger all");
  await admin.pool.query(`insert into base.cm__shipping_labels (org_id, id, order_id, direction, reference, provider) values ($1, $2, gen_random_uuid(), 'outbound', 'out:x:1', 'archway_shipping')`, [orgId, label]);
  await admin.pool.query("alter table base.cm__shipping_labels enable trigger all");
  const entry = (org: string, billed = 730) => sql`insert into base.cm__shipping_label_ledger
    (org_id, shipping_label_id, shipping_account_id, entry_type, currency, carrier_cost_minor, platform_fee_minor, billed_minor, billing_mode)
    values (${org}, ${label}, ${made.id}, 'purchase', 'USD', 700, 30, ${billed}, 'platform_consolidated')`;
  await assert.rejects(withTx(roleDb.db, tx => tx.execute(entry(orgId)), { orgId: other }), (error: Error) => isPolicyViolation(error.cause));
  await assert.rejects(withTx(roleDb.db, tx => tx.execute(entry(other)), { orgId: other }), pgCode("23503"), "another shop's label");
  await assert.rejects(withTx(roleDb.db, tx => tx.execute(entry(orgId, 731)), { orgId }), pgCode("23514"), "billed is cost plus fee");
  await withTx(roleDb.db, tx => tx.execute(entry(orgId)), { orgId });
  await assert.rejects(withTx(roleDb.db, tx => tx.execute(entry(orgId)), { orgId }), pgCode("23505"), "one purchase per label");
  await assert.rejects(admin.pool.query("update base.cm__shipping_label_ledger set billed_minor = 1, carrier_cost_minor = -29"), /immutable_column/);
  for (const statement of ["delete from base.cm__shipping_label_ledger", "truncate base.cm__shipping_label_ledger"]) {
    await assert.rejects(admin.pool.query(statement), /append_only/);
    await assert.rejects(withTx(roleDb.db, tx => tx.execute(sql.raw(statement)), { orgId }), pgCode("42501"));
  }

  const lookup = async (external = "user_a", mode = "test") =>
    (await roleDb.pool.query("select base.cm_preorg_shipping_account_org('easypost_managed', $1, $2) as org", [mode, external])).rows[0].org;
  assert.deepEqual([await lookup(), await lookup("user_a", "live"), await lookup("user_z")], [orgId, null, null]);
  const disconnect = (org: string) => admin.pool.query("update base.cm__shipping_accounts set status = 'disconnected', disconnected_at = now() where org_id = $1", [org]);
  await disconnect(orgId);
  assert.equal(await lookup(), orgId, "late refunds and tracking still find the shop");
  await admin.db.execute(account(other));
  assert.equal(await lookup(), other, "the open account wins");
  await disconnect(other);
  assert.equal(await lookup(), null, "two shops' past accounts name none");

  await admin.pool.query(migration);
  assert.deepEqual(await shipping(), policies);
  for (const table of ["cm__shipping_accounts", "cm__shipping_label_ledger"]) {
    const read = sql.raw(`select distinct org_id from base.${table}`);
    assert.deepEqual((await roleDb.db.execute(read)).rows, []);
    assert.deepEqual((await withTx(roleDb.db, tx => tx.execute(read), { orgId })).rows, [{ org_id: orgId }]);
  }
});

test("base.archway_org_id() helper enforces PG18 catalog posture, InitPlan, malformed UUID 22P02, and single-backend savepoint pooling under NOBYPASSRLS", async (t) => {
  const admin = await testDatabase("rls_archway_org_id");
  const { role, roleDb } = await makeAppRole(t, admin, { grantAll: true, max: 1 });
  await assertRestricted(roleDb.pool, role);

  // 1. Catalog verification: STABLE, SECURITY INVOKER, PARALLEL RESTRICTED, search_path=pg_catalog, COMMENT ON FUNCTION.
  const { rows: [fn] } = await admin.pool.query<{
    provolatile: string;
    prosecdef: boolean;
    proparallel: string;
    proconfig: string[];
    comment: string | null;
  }>(`
    select p.provolatile, p.prosecdef, p.proparallel, p.proconfig, obj_description(p.oid, 'pg_proc') as comment
    from pg_catalog.pg_proc p
    where p.oid = 'base.archway_org_id()'::regprocedure`);
  assert.deepEqual(
    { provolatile: fn.provolatile, prosecdef: fn.prosecdef, proparallel: fn.proparallel, proconfig: fn.proconfig },
    { provolatile: "s", prosecdef: false, proparallel: "r", proconfig: ["search_path=pg_catalog"] },
  );
  assert.ok(fn.comment && fn.comment.length > 10, "base.archway_org_id() must carry a COMMENT ON FUNCTION");

  // 2. Every base.cm__* table (including installed loyalty module tables) carries a non-empty COMMENT ON TABLE.
  const { rows: undocumented } = await admin.pool.query<{ relname: string }>(`
    select c.relname
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'base'
      and c.relkind in ('r', 'p')
      and starts_with(c.relname, 'cm__')
      and coalesce(btrim(obj_description(c.oid, 'pg_class')), '') = ''
    order by c.relname`);
  assert.deepEqual(undocumented.map((r) => r.relname), []);

  // 3. Re-running db/activation/tenant_rls.sql preserves canonical (SELECT base.archway_org_id()) policies (never downgrades to raw current_setting).
  await runActivation(admin.url, "tenant_rls.sql");
  const postReactivation = await inventory(admin.pool);
  assert.deepEqual(policyGaps(postReactivation), []);
  for (const table of postReactivation) {
    for (const p of table.policies) {
      assert.doesNotMatch(p.using ?? "", /current_setting/i, `${table.name}.${p.name} USING downgraded to raw current_setting`);
      assert.doesNotMatch(p.check ?? "", /current_setting/i, `${table.name}.${p.name} WITH CHECK downgraded to raw current_setting`);
    }
  }

  // 4. Two-org isolation, missing scope denial, malformed UUID 22P02, InitPlan, and single-backend commit/rollback/savepoint pooling.
  const a = await seedShop(admin.db);
  const b = await seedShop(admin.db);
  const client = await roleDb.pool.connect();
  try {
    const { rows: [pidRow] } = await client.query<{ pid: number }>("select pg_backend_pid() as pid");
    const backendPid = pidRow.pid;

    // Missing scope: 0 rows read, insert rejected with 42501.
    assert.deepEqual((await client.query("select org_id from base.cm__products")).rows, []);
    await assert.rejects(
      client.query("insert into base.cm__products (org_id, id, legacy_id, handle, title) values ($1, gen_random_uuid(), 9901, 'unscoped', 'Unscoped')", [a.orgId]),
      isPolicyViolation,
    );

    // Malformed UUID in app.org_id raises 22P02 on policy evaluation and on direct helper call.
    await client.query("begin");
    await client.query("select set_config('app.org_id', 'not-a-valid-uuid', true)");
    await assert.rejects(client.query("select base.archway_org_id()"), { code: "22P02" });
    await client.query("rollback");

    await client.query("begin");
    await client.query("select set_config('app.org_id', 'not-a-valid-uuid', true)");
    await assert.rejects(client.query("select org_id from base.cm__products"), { code: "22P02" });
    await client.query("rollback");

    // EXPLAIN (VERBOSE) under the restricted role confirms InitPlan evaluation of base.archway_org_id().
    await client.query("begin");
    await client.query("select set_config('app.org_id', $1, true)", [a.orgId]);
    const explain = (await client.query<{ "QUERY PLAN": string }>("explain (verbose) select id from base.cm__products")).rows
      .map((r) => r["QUERY PLAN"]).join("\n");
    assert.match(explain, /InitPlan/i, `expected InitPlan in EXPLAIN output:\n${explain}`);
    assert.match(explain, /archway_org_id/i, `expected archway_org_id in EXPLAIN output:\n${explain}`);
    await client.query("commit");

    // Single-backend savepoint semantics: ROLLBACK TO SAVEPOINT restores outer org; RELEASE SAVEPOINT retains inner org; COMMIT clears scope.
    await client.query("begin");
    assert.equal((await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid, backendPid);
    await client.query("select set_config('app.org_id', $1, true)", [a.orgId]);
    assert.deepEqual((await client.query("select org_id from base.cm__products")).rows, [{ org_id: a.orgId }]);

    await client.query("savepoint sp_rollback");
    await client.query("select set_config('app.org_id', $1, true)", [b.orgId]);
    assert.deepEqual((await client.query("select org_id from base.cm__products")).rows, [{ org_id: b.orgId }]);
    await client.query("rollback to savepoint sp_rollback");
    await client.query("release savepoint sp_rollback");
    assert.equal((await client.query<{ org: string }>("select base.archway_org_id()::text as org")).rows[0].org, a.orgId);
    assert.deepEqual((await client.query("select org_id from base.cm__products")).rows, [{ org_id: a.orgId }]);

    await client.query("savepoint sp_release");
    await client.query("select set_config('app.org_id', $1, true)", [b.orgId]);
    await client.query("release savepoint sp_release");
    assert.equal((await client.query<{ org: string }>("select base.archway_org_id()::text as org")).rows[0].org, b.orgId);
    assert.deepEqual((await client.query("select org_id from base.cm__products")).rows, [{ org_id: b.orgId }]);
    await client.query("commit");

    // After COMMIT on the exact same pooled backend, app.org_id is empty and sees 0 rows.
    assert.equal((await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid, backendPid);
    assert.equal((await client.query<{ org: string | null }>("select base.archway_org_id() as org")).rows[0].org, null);
    assert.deepEqual((await client.query("select org_id from base.cm__products")).rows, []);

    // After ROLLBACK on the exact same pooled backend, app.org_id is also cleared.
    await client.query("begin");
    await client.query("select set_config('app.org_id', $1, true)", [a.orgId]);
    assert.deepEqual((await client.query("select org_id from base.cm__products")).rows, [{ org_id: a.orgId }]);
    await client.query("rollback");
    assert.equal((await client.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0].pid, backendPid);
    assert.equal((await client.query<{ org: string | null }>("select base.archway_org_id() as org")).rows[0].org, null);
    assert.deepEqual((await client.query("select org_id from base.cm__products")).rows, []);
  } finally {
    client.release();
  }
});

test("assertTenantRlsPosture fails if any base.cm__* tenant table or cm__platform_apps lacks forced RLS", async (t) => {
  const admin = await testDatabase("rls_posture_full_catalog");
  const { roleDb } = await makeAppRole(t, admin, { grantAll: true });
  const env = { ARCHWAY_REQUIRE_TENANT_RLS: "1" };

  await assertTenantRlsPosture(roleDb.pool, env);

  // Any newly introduced tenant table with org_id uuid lacking forced RLS fails posture verification.
  await admin.pool.query("create table base.cm__unprotected_posture_probe (org_id uuid not null)");
  await assert.rejects(
    assertTenantRlsPosture(roleDb.pool, env),
    /Tenant RLS must be enabled and forced on cm__unprotected_posture_probe/,
  );
  await admin.pool.query("drop table base.cm__unprotected_posture_probe");
  await assertTenantRlsPosture(roleDb.pool, env);

  // Losing FORCE ROW LEVEL SECURITY on cm__platform_apps also fails posture verification.
  await admin.pool.query("alter table base.cm__platform_apps no force row level security");
  await assert.rejects(
    assertTenantRlsPosture(roleDb.pool, env),
    /Tenant RLS must be enabled and forced on cm__platform_apps/,
  );
  await admin.pool.query("alter table base.cm__platform_apps force row level security");
  await assertTenantRlsPosture(roleDb.pool, env);
});
