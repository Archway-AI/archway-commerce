import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import pg from "pg";
import { loadMigrations, migrate } from "../../scripts/lib/migrate.ts";
import { databaseAt } from "../../scripts/lib/test-templates.ts";
import { createDb } from "../db/client.ts";
import { isNoTransaction, runMigrationFile } from "../db/migration-sql.ts";
import { withOrg } from "../db/org-scope.ts";
import { stripeConnectAccount } from "../db/preorg.ts";
import { assertRestricted, isPolicyViolation, makeAppRole } from "../db/rls-test-support.ts";
import { checkInvariants } from "../checkout/invariants.ts";
import { newCart, seedShop, testDatabase } from "../checkout/test-support.ts";
import { append, readEntries, readHeader } from "../money/append.ts";
import { ruleRows } from "../money/ledger-test-support.ts";
import { derive } from "../money/ledger.ts";
import { bootstrapStripeAccount } from "./backfill.ts";

async function fixture(t: TestContext) {
  const admin = await testDatabase("wave4ddl");
  t.after(() => admin.drop());
  const shop = await seedShop(admin.db);
  const { orgId } = shop;
  const merchantRef = `acct_${orgId.replaceAll("-", "")}`;
  await admin.pool.query("update base.cm__shops set stripe_account_id = $2 where org_id = $1", [orgId, merchantRef]);
  const route = await bootstrapStripeAccount(admin.pool, { orgId, live: false });
  assert.equal(route.status, "ready");
  return { ...admin, shop, orgId, route, merchantRef };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function order({ pool, orgId, route }: Fixture, number: number, total = 100, imported = false) {
  const id = randomUUID();
  const line = randomUUID();
  await pool.query(`insert into base.cm__orders
    (org_id, id, legacy_id, number, currency, subtotal_minor, total_minor, stripe_amount_total_minor,
     financial_status, stripe_checkout_session_id, placed_at, capture_method, authorized_minor,
     payment_provider, provider_account_id, merchant_account_id, source, source_id)
    values ($1, $2, $3::bigint, $3::int, 'CAD', $4, $4, 100, 'pending', $5, now(), $6, 100,
      'stripe', $7, $8, $9, $10)`,
    [orgId, id, number, total, `cs_${id}`, imported ? "automatic" : "manual",
      route.providerAccountId, route.merchantAccountId, imported ? "shopify" : null, imported ? id : null]);
  await pool.query(`insert into base.cm__order_lines
    (org_id, id, order_id, product_title, variant_title, quantity, unit_price_minor)
    values ($1, $2, $3, 'Book', 'Hardcover', 1, $4)`, [orgId, line, id, total]);
  return { id, line };
}

async function payment(db: pg.Pool | pg.PoolClient, { orgId, route }: Fixture, id: string,
  kind: "authorization" | "capture" | "sale", amount = 100, prefix = kind === "capture" ? "manual_capture" : "evt") {
  const txnId = randomUUID();
  await db.query(`insert into base.cm__payment_transactions
    (org_id, id, order_id, kind, status, amount_minor, currency, provider, stripe_object_id, provider_event_id,
     provider_account_id, merchant_account_id, provider_payment_id)
    values ($1, $2, $3, $4, 'succeeded', $5, 'CAD', 'stripe', $6, $7, $8, $9, $10)`,
    [orgId, txnId, id, kind, amount, `ch_${txnId}`, `${prefix}:${txnId}`, route.providerAccountId, route.merchantAccountId, `pi_${kind === "sale" ? txnId : id}`]);
  return txnId;
}

async function checkout({ pool, orgId, shop }: Fixture, method: string) {
  const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
  const { rows: [row] } = await pool.query<{ id: string }>(`insert into base.cm__checkouts
    (org_id, id, cart_id, cart_version, currency, subtotal_minor, lines, expires_at, capture_method)
    values ($1, gen_random_uuid(), $2, 1, 'CAD', 2000, '[]', now() + interval '1 hour', $3) returning id`, [orgId, cart.id, method]);
  return row.id;
}

test("account and checkout policies are immutable snapshots and counters cannot go negative", async t => {
  const f = await fixture(t);
  const { pool, orgId } = f;
  await checkout(f, "manual_on_fulfill");
  const { id } = await order(f, 1);
  for (const [table, column, value] of [
    ["payment_accounts", "auth_mode", "connect_standard"],
    ["checkouts", "capture_method", "automatic"],
    ["orders", "capture_method", "automatic"],
  ] as const) {
    await assert.rejects(pool.query(`update base.cm__${table} set ${column} = $2 where org_id = $1`, [orgId, value]),
      { code: "23514", message: `immutable_column: cm__${table}.${column}` });
  }
  await assert.rejects(pool.query(`insert into base.cm__payment_accounts
    (org_id, id, payment_provider, merchant_ref, live, auth_mode)
    values ($1, gen_random_uuid(), 'adyen', 'merchant', false, 'connect_standard')`, [orgId]),
    { code: "23514", constraint: "cm__payment_accounts_auth_mode_ck" });
  await assert.rejects(pool.query("update base.cm__shops set capture_method = 'invalid' where org_id = $1", [orgId]),
    { code: "23514", constraint: "cm__shops_capture_method_ck" });
  await assert.rejects(pool.query("update base.cm__orders set authorized_minor = -1 where org_id = $1", [orgId]),
    { code: "23514", constraint: "cm__orders_authorized_minor_ck" });
  await assert.rejects(pool.query(`insert into base.cm__disputes
    (org_id, id, order_id, stripe_dispute_id, kind, amount_minor, currency, reason, status, opened_at, evidence_submission_count)
    values ($1, gen_random_uuid(), $2, 'dp_test', 'chargeback', 100, 'CAD', 'general', 'needs_response', now(), -1)`,
    [orgId, id]), { code: "23514", constraint: "cm__disputes_evidence_submission_count_ck" });
});

test("concurrent authorization and manual capture each settle once while imported captures may repeat", async t => {
  const f = await fixture(t);
  const { id } = await order(f, 1);
  for (const [kind, constraint] of [
    ["authorization", "cm__payment_txns_provider_authorization_ux"],
    ["capture", "cm__payment_txns_manual_capture_order_ux"],
  ] as const) {
    const write = () => payment(f.pool, f, id, kind);
    const results = await Promise.allSettled([write(), write()]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.equal(results.find(r => r.status === "rejected")?.reason.constraint, constraint);
  }
  const imported = await order(f, 2, 100, true);
  await payment(f.pool, f, imported.id, "capture", 40, "import");
  await payment(f.pool, f, imported.id, "capture", 60, "import");
});

test("appended money, TypeScript and P11 agree on authorized, paid, cancelled and imported orders", async t => {
  const f = await fixture(t);
  const { pool, orgId } = f;
  const tx = await pool.connect();
  try {
    const cases = [
      ["authorized", 100, 0], ["paid", 100, 0], ["voided", 100, 0], ["pending", 100, 0],
      ["paid", 65, 0], ["paid", 0, 0], ["partially_refunded", 100, 40], ["refunded", 100, 100],
    ] as const;
    for (const [number, [expected, total, refunded]] of cases.entries()) {
      const { id, line } = await order(f, number + 1, total, expected === "pending");
      await tx.query("begin");
      await payment(tx, f, id, "authorization");
      const place = await append(tx, orgId, id, { type: "place", key: "place", lines: [{ line, qty: 1n, amount: BigInt(total) }] });
      assert.ok("entries" in place);
      if (total && (expected === "paid" || refunded)) {
        const txnId = await payment(tx, f, id, "capture", total);
        await tx.query("update base.cm__orders set captured_minor = $3 where org_id = $1 and id = $2", [orgId, id, total]);
        const pay = await append(tx, orgId, id, { type: "pay", key: "pay", txnId, ref: `pi_${id}`, amount: BigInt(total) });
        assert.ok("entries" in pay);
        if (refunded) {
          const amount = BigInt(refunded);
          const refundId = randomUUID();
          const refund = await append(tx, orgId, id, { type: "refund", key: "refund", refundId,
            G: amount, legs: [{ tender: "stripe", ref: `pi_${id}`, amount }] });
          assert.ok("entries" in refund, "refused" in refund ? refund.refused.message : undefined);
          const booked = await append(tx, orgId, id, { type: "book_refund", key: "book", refundId,
            scope: refund.entries[0].group_seq, ref: `pi_${id}`, amount });
          assert.ok("entries" in booked);
          await tx.query(
            "insert into base.cm__refunds (org_id, id, order_id, amount_minor, shipping_minor, status) values ($1, $2, $3, $4, 0, 'succeeded')",
            [orgId, refundId, id, refunded],
          );
        }
      } else if (expected === "voided") {
        await tx.query("update base.cm__orders set status = 'cancelled' where org_id = $1 and id = $2", [orgId, id]);
        const cancel = await append(tx, orgId, id, { type: "cancel", key: "cancel" });
        assert.ok("entries" in cancel);
      }
      const entries = await readEntries(tx, orgId, id);
      const header = await readHeader(tx, orgId, id, entries);
      assert.equal(header.authorizedMinor, 100n);
      assert.equal(header.importedStatus, expected);
      assert.equal(derive(header, entries).status, expected);
      assert.deepEqual(await ruleRows(tx, orgId, id), []);
      if (!header.imported) {
        await tx.query("update base.cm__orders set financial_status = 'pending' where org_id = $1 and id = $2", [orgId, id]);
        assert.deepEqual(await ruleRows(tx, orgId, id), [{ rule: "P11_status", detail: { stored: "pending", derived: expected } }]);
      }
      await tx.query("rollback");
    }
  } finally {
    tx.release(true);
  }
});

test("money invariants accept authorized, full and reduced captures and flag bad balances and duplicate settlements", async t => {
  const f = await fixture(t);
  const { pool, orgId } = f;
  const { id } = await order(f, 1);
  await payment(pool, f, id, "authorization");
  await pool.query("update base.cm__orders set financial_status = 'authorized' where org_id = $1", [orgId]);
  for (const [number, amount] of [[2, 100], [3, 65]] as const) {
    const paid = await order(f, number, amount);
    await payment(pool, f, paid.id, "authorization");
    await payment(pool, f, paid.id, "capture", amount);
    await pool.query("update base.cm__orders set financial_status = 'paid', captured_minor = $3 where org_id = $1 and id = $2",
      [orgId, paid.id, amount]);
  }
  assert.deepEqual(await checkInvariants(pool), []);
  const checkoutId = await checkout(f, "manual");
  await pool.query("update base.cm__checkouts set status = 'completed' where org_id = $1 and id = $2", [orgId, checkoutId]);
  await pool.query("update base.cm__orders set checkout_id = $2 where org_id = $1 and number = 3", [orgId, checkoutId]);
  assert.deepEqual((await checkInvariants(pool)).map(v => v.invariant),
    ["mismatched_payment_is_held", "order_matches_stripe_or_is_flagged"]);
  await pool.query("update base.cm__orders set hold_reason = 'mismatch', attention_reason = 'mismatch' where org_id = $1 and number = 3", [orgId]);
  assert.deepEqual(await checkInvariants(pool), []);
  await pool.query(`update base.cm__orders set authorized_minor = case when number = 1 then 0 else authorized_minor end,
    financial_status = case when number = 2 then 'authorized' else financial_status end,
    captured_minor = case when number = 3 then 64 else captured_minor end where org_id = $1`, [orgId]);
  const failures = await checkInvariants(pool);
  assert.deepEqual(failures.filter(v => v.invariant === "financial_status_matches_money").map(v => v.ref), ["#1", "#2", "#3"]);
  await payment(pool, f, id, "capture");
  await payment(pool, f, id, "sale");
  const imported = await order(f, 4, 100, true);
  await payment(pool, f, imported.id, "sale");
  await payment(pool, f, imported.id, "sale");
  const duplicates = (await checkInvariants(pool)).filter(v => v.invariant === "order_single_settled_sale");
  assert.deepEqual(duplicates.map(v => v.ref).sort(), [id, imported.id].map(key => `${orgId}/${key}`).sort());
});

const migrations = loadMigrations(new URL("../../db/", import.meta.url));
const pack = migrations.filter(m => /^086[234]_/.test(m.name));

test("clean expansion grants only the serving login a narrow lookup and tenant-scoped OAuth state", async t => {
  const base = process.env.DATABASE_URL;
  assert.ok(base);
  const name = `w42_${randomUUID().replaceAll("-", "")}`;
  const url = databaseAt(base, name);
  const owner = new pg.Client({ connectionString: databaseAt(base, "postgres") });
  await owner.connect();
  await owner.query(`create database "${name}"`);
  const { db, pool } = createDb(url);
  const admin = { db, pool, url, async drop() {
    await pool.end();
    await owner.query(`drop database "${name}" with (force)`);
    await owner.end();
  } };
  const { role, roleDb } = await makeAppRole(t, admin);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const prior = migrations.filter(m => m.name < "0862");
    await migrate(client, prior);
    const rules = async () => (await client.query<{ prosrc: string }>(
      "select prosrc from pg_proc where oid = 'base.cm_money_rule_rows(uuid,uuid)'::regprocedure")).rows[0].prosrc;
    const original = await rules();
    await client.query(`grant usage on schema base to ${role};
      grant update on base.cm__gov_keys to ${role};
      alter default privileges in schema base grant all on tables to ${role}`);
    assert.deepEqual(pack.map(m => isNoTransaction(m.sql)), [false, true, true]);
    assert.deepEqual((await migrate(client, [...prior, ...pack])).applied, pack.map(m => m.name));
    const authorization = "  when t.captured = 0 and o.authorized_minor > 0 and t.charged > 0 then 'authorized'\n";
    assert.equal(await rules(), original.replace("  when t.captured = 0 and t.charged", authorization + "  when t.captured = 0 and t.charged"));
  } finally {
    await client.end();
  }
  await assertRestricted(roleDb.pool, role);
  const posture = await pool.query(`select relrowsecurity, relforcerowsecurity,
      has_table_privilege($1, oid, 'TRUNCATE') as truncate_allowed,
      has_function_privilege('public', 'base.cm_preorg_stripe_connect_account(text,boolean)', 'EXECUTE') as public_lookup
    from pg_class where oid = 'base.cm__stripe_connect_states'::regclass`, [role]);
  assert.deepEqual(posture.rows, [{ relrowsecurity: true, relforcerowsecurity: true, truncate_allowed: false, public_lookup: false }]);
  // This database is intentionally migrated only through 0864 (before later catalog columns such as db/0875),
  // so seed only the org and shop rows required by cm__payment_accounts / cm__stripe_connect_states foreign keys.
  const seedOrgShop = async () => {
    const id = randomUUID();
    await pool.query("insert into base.orgs (id, name) values ($1, 'Test org')", [id]);
    await pool.query("insert into base.cm__shops (org_id, name, currency, country, storefront_token_sha256) values ($1, 'Test shop', 'CAD', 'CA', $2)",
      [id, randomUUID().replaceAll("-", "")]);
    return { orgId: id };
  };
  const { orgId } = await seedOrgShop();
  const other = await seedOrgShop();
  const accountId = randomUUID(), merchantAccountId = randomUUID();
  const ref = "acct_connect";
  await pool.query(`insert into base.cm__payment_accounts (org_id,id,payment_provider,merchant_ref,live,auth_mode)
    values ($1,$2,'stripe',$3,true,'connect_standard')`, [orgId, accountId, ref]);
  const lookup = () => stripeConnectAccount(roleDb.db, ref, true);
  assert.equal(await lookup(), undefined);
  await pool.query(`insert into base.cm__payment_merchant_accounts (org_id,id,payment_provider,provider_account_id,external_ref)
    values ($1,$2,'stripe',$3,$4)`, [orgId, merchantAccountId, accountId, ref]);
  const result = await roleDb.pool.query("select * from base.cm_preorg_stripe_connect_account($1,true)", [ref]);
  assert.deepEqual(result.rows, [{ org_id: orgId, account_id: accountId, merchant_account_id: merchantAccountId, auth_mode: "connect_standard", retired_at: null }]);
  assert.deepEqual(await lookup(), { orgId, accountId, merchantAccountId, authMode: "connect_standard", retiredAt: null });
  assert.equal(await stripeConnectAccount(roleDb.db, ref, false), undefined);
  assert.equal(await stripeConnectAccount(roleDb.db, ref + "x", true), undefined);
  const insert = (tenant: string) => roleDb.pool.query(`insert into base.cm__stripe_connect_states
    (org_id,id,state_sha256,nonce_sha256,actor_key_id,live,return_origin,expires_at)
    values ($1,gen_random_uuid(),'state','nonce',gen_random_uuid(),true,'https://shop.example',now()+interval '5 minutes')`, [tenant]);
  await withOrg(other.orgId, () => insert(other.orgId));
  await withOrg(orgId, async () => {
    await assert.rejects(insert(other.orgId), isPolicyViolation);
    await insert(orgId);
    assert.deepEqual((await roleDb.pool.query("select org_id from base.cm__stripe_connect_states")).rows, [{ org_id: orgId }]);
    assert.equal((await roleDb.pool.query("update base.cm__stripe_connect_states set consumed_at = now()")).rowCount, 1);
    assert.equal((await roleDb.pool.query("delete from base.cm__stripe_connect_states")).rowCount, 1);
  });
  assert.deepEqual((await pool.query("select org_id, consumed_at from base.cm__stripe_connect_states")).rows,
    [{ org_id: other.orgId, consumed_at: null }]);
});

test("expansion replay repairs interrupted and staged builds and preserves valid indexes", async t => {
  const { pool } = await fixture(t);
  const client = await pool.connect();
  const writer = await pool.connect();
  const indexes = [
    ["cm__payment_txns_provider_authorization_ux", "cm__payment_transactions"],
    ["cm__payment_txns_manual_capture_order_ux", "cm__payment_transactions"],
    ["cm__disputes_provider_lookup_ix", "cm__disputes"],
  ];
  const replay = async () => {
    for (const m of pack) await runMigrationFile(client, m.sql);
  };
  const state = async (name: string) => (await client.query<{ oid: number; ddl: string; valid: boolean }>(
    "select indexrelid as oid, pg_get_indexdef(indexrelid) as ddl, indisvalid and indisready as valid from pg_index where indexrelid = to_regclass($1)",
    [`base.${name}`])).rows[0];
  const snapshot = async () => {
    const states = [];
    for (const [name] of indexes) states.push(await state(name));
    return states;
  };
  try {
    await replay();
    const original = await snapshot();
    for (const [i, [name, table]] of indexes.entries()) {
      await client.query(`drop index concurrently base.${name}`);
      await writer.query(`begin; lock table base.${table} in row exclusive mode`);
      await client.query("set lock_timeout = '150ms'");
      await assert.rejects(client.query(original[i].ddl.replace("INDEX ", "INDEX CONCURRENTLY ")), { code: "55P03" });
      await writer.query("rollback");
      await client.query("reset lock_timeout");
      assert.equal((await state(name)).valid, false);
      if (i === 1) await client.query(`alter index base.${name} rename to ${name}_invalid`);
    }
    await replay();
    const repaired = await snapshot();
    for (const [i, [name]] of indexes.entries()) {
      assert.equal(repaired[i].valid, true);
      assert.equal(repaired[i].ddl, original[i].ddl);
      assert.equal(await state(name + "_invalid"), undefined);
    }
    await replay();
    assert.deepEqual(await snapshot(), repaired);
  } finally {
    writer.release(true);
    client.release(true);
  }
});
