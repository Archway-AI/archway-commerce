import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import type pg from "pg";
import { newCart, seedShop, testDatabase } from "../checkout/test-support.ts";
import { runMigrationFile } from "../db/migration-sql.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { insertOrder } from "../money/ledger-test-support.ts";
import { backfillPaymentsForOrg, bootstrapStripeAccount, verifyPaymentBackfillParity, type PaymentCursor } from "./backfill.ts";

async function fixture(t: TestContext) {
  const admin = await testDatabase("p2a2");
  t.after(() => admin.drop());
  const shop = await seedShop(admin.db);
  return { ...admin, shop, orgId: shop.orgId };
}

async function account(pool: pg.Pool, orgId: string) {
  const merchantRef = `acct_${orgId.replaceAll("-", "")}`;
  await pool.query("update base.cm__shops set stripe_account_id = $2 where org_id = $1", [orgId, merchantRef]);
  const result = await bootstrapStripeAccount(pool, { orgId, live: false });
  assert.equal(result.status, "ready");
  return result;
}

test("replay repairs a failed concurrent build, preserves valid indexes and enforces a global handle", async t => {
  const { pool, db, shop } = await fixture(t);
  const client = await pool.connect();
  try {
    const insert = async (owner: typeof shop) => {
      const cart = await newCart(owner, [{ variant: owner.A, quantity: 1 }]);
      return pool.query(`insert into base.cm__checkouts
        (org_id, id, cart_id, cart_version, currency, subtotal_minor, lines, expires_at, checkout_handle)
        values ($1, gen_random_uuid(), $2, 1, 'CAD', 2000, '[]', now() + interval '1 hour', 'shared')`, [owner.orgId, cart.id]);
    };
    const other = await seedShop(db);
    const index = "base.cm__checkouts_handle_ux";
    const { rows: [original] } = await client.query("select pg_get_indexdef($1::regclass) as ddl", [index]);
    await client.query("drop index concurrently base.cm__checkouts_handle_ux");
    await Promise.all([insert(shop), insert(other)]);
    await assert.rejects(client.query(original.ddl.replace("CREATE UNIQUE INDEX", "CREATE UNIQUE INDEX CONCURRENTLY")), { code: "23505" });
    const valid = async () => (await client.query("select indisvalid and indisready as valid from pg_index where indexrelid = $1::regclass", [index])).rows[0].valid;
    assert.equal(await valid(), false);
    await client.query("update base.cm__checkouts set checkout_handle = null where org_id = $1", [other.orgId]);
    const replay = async () => {
      for (const name of [
        "0837_payment_identity_unique_indexes", "0838_payment_lookup_and_replay_indexes",
        "0839_payment_route_and_engine_constraints", "0840_preorg_checkout_handle_lookup",
      ]) {
        await runMigrationFile(client, readFileSync(new URL(`../../db/${name}.sql`, import.meta.url), "utf8"));
      }
    };
    await replay();
    assert.equal(await valid(), true);
    const oid = async () => (await client.query("select $1::regclass::oid as oid", [index])).rows[0].oid;
    const first = await oid();
    await replay();
    assert.equal(await oid(), first);
    await assert.rejects(insert(other), { code: "23505", constraint: "cm__checkouts_handle_ux" });
  } finally { client.release(); }
});

test("only a complete merchant route can bind an order, and it cannot be cleared or swapped", async t => {
  const { pool, orgId } = await fixture(t);
  const route = await account(pool, orgId);
  const { orderId } = await insertOrder(pool, { orgId, lines: [] });
  const bind = (provider: string | null, parent: string | null, merchant: string | null) => pool.query(`
    update base.cm__orders set payment_provider = $3, provider_account_id = $4, merchant_account_id = $5
    where org_id = $1 and id = $2`, [orgId, orderId, provider, parent, merchant]);
  await assert.rejects(bind("stripe", null, null), { code: "23514" });
  await assert.rejects(bind("stripe", route.providerAccountId, null), { code: "23514" });
  await assert.rejects(bind("stripe", route.providerAccountId, randomUUID()), { code: "23503" });
  await bind("stripe", route.providerAccountId, route.merchantAccountId);
  await assert.rejects(bind(null, null, null), { code: "23514" });
  await assert.rejects(bind("stripe", route.providerAccountId, randomUUID()), { code: "23514" });
  await assert.rejects(pool.query("update base.cm__orders set provider_amount_total_minor = -1 where org_id = $1", [orgId]), { code: "23514" });
});

test("concurrent routed sessions and succeeded sales have one winner per identity", async t => {
  const { pool, orgId } = await fixture(t);
  const { providerAccountId, merchantAccountId } = await account(pool, orgId);
  const order = async () => (await insertOrder(pool, { orgId, lines: [] })).orderId;
  const first = await order();
  const second = await order();
  const session = (id: string) => pool.query(`
    update base.cm__orders set payment_provider = 'stripe', provider_account_id = $3, merchant_account_id = $4,
      provider_session_id = 'cs_duplicate' where org_id = $1 and id = $2`, [orgId, id, providerAccountId, merchantAccountId]);
  const results = await Promise.allSettled([session(first), session(second)]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  const rejected = results.find(r => r.status === "rejected");
  assert.equal(rejected?.reason.constraint, "cm__orders_provider_session_ux");
  const sale = (paymentId: string, sessionId: string, conflict = "") => pool.query(`
    insert into base.cm__payment_transactions
      (org_id, id, order_id, kind, status, amount_minor, currency, provider, stripe_object_id, provider_event_id,
       provider_account_id, merchant_account_id, provider_payment_id, provider_session_id)
    values ($1, gen_random_uuid(), $2, 'sale', 'succeeded', 100, 'EUR', 'stripe', $3, $4, $5, $6, $7, $8)
    ${conflict}`, [orgId, first, `ch_${randomUUID()}`, `evt_${randomUUID()}`, providerAccountId, merchantAccountId, paymentId, sessionId]);
  await sale("pi_sale", "cs_sale");
  await assert.rejects(sale("pi_other", "cs_sale"), { code: "23505", constraint: "cm__provider_sale_session_once" });
  await assert.rejects(sale("pi_sale", "cs_other"), { code: "23505" });
  // The legacy Stripe index also rejects this payment. Infer only the new scoped index as the arbiter.
  const duplicate = await sale("pi_sale", "cs_other", `on conflict
    (org_id, provider, provider_account_id, merchant_account_id, provider_payment_id, kind)
    where provider in ('stripe', 'braintree', 'adyen') and kind = 'sale' and status = 'succeeded'
      and provider_payment_id is not null do nothing`);
  assert.equal(duplicate.rowCount, 0);
});

test("both subscription children must match the immutable engine and one claim can succeed only once", async t => {
  const { pool, orgId } = await fixture(t);
  const { orderId } = await insertOrder(pool, { orgId, lines: [] });
  const { providerAccountId, merchantAccountId } = await account(pool, orgId);
  const customer = randomUUID();
  await pool.query("insert into base.cm__customers (org_id, id, legacy_id, email) values ($1, $2, 1, 'engine@example.test')", [orgId, customer]);
  for (const [engine, other] of [["stripe_billing", "archway_mit"], ["archway_mit", "stripe_billing"]]) {
    const contract = randomUUID();
    const claim = randomUUID();
    await pool.query(`insert into base.cm__subscription_contracts
      (org_id, id, legacy_id, customer_id, status, currency, stripe_subscription_id, billing_interval,
       billing_interval_count, delivery_interval, delivery_interval_count, lines, billing_engine, payment_provider, provider_account_id, merchant_account_id, provider_customer_id, provider_payment_method_id)
      values ($1, $2, $3, $4, 'active', 'EUR', $5, 'MONTH', 1, 'MONTH', 1, '[]', $6, 'stripe', $7, $8, 'cus_test', 'pm_test')`,
    [orgId, contract, engine === "archway_mit" ? 1 : 2, customer, engine === "archway_mit" ? null : `sub_${contract}`, engine, providerAccountId, merchantAccountId]);
    await assert.rejects(pool.query("update base.cm__subscription_contracts set billing_engine = $3 where org_id = $1 and id = $2",
      [orgId, contract, other]), { code: "23514" });
    const cycle = (child: string) => pool.query(`insert into base.cm__subscription_cycle_charges
      (org_id, id, contract_id, cycle_index, idempotency_key, billing_engine) values ($1, $2, $3, 1, 'key', $4)`,
    [orgId, claim, contract, child]);
    const attempt = (child: string) => pool.query(`insert into base.cm__subscription_billing_attempts
      (org_id, id, contract_id, event_id, stripe_invoice_id, status, order_id, amount_minor, currency, attempted_at, billing_engine, cycle_charge_id)
      values ($1, gen_random_uuid(), $2, $3, $4, 'success', $5, 100, 'EUR', now(), $6, $7)`,
    [orgId, contract, `evt_${randomUUID()}`, `in_${claim}`, orderId, child, claim]);
    await assert.rejects(cycle(other), { code: "23503" });
    await cycle(engine);
    await assert.rejects(attempt(other), { code: "23503" });
    await attempt(engine);
    await assert.rejects(attempt(engine), { code: "23505", constraint: "cm__billing_attempts_claim_success_ux" });
  }
});

test("the new ledger domain admits all five tenders after the narrow legacy check is removed", async t => {
  const { pool } = await fixture(t);
  const { rows } = await pool.query(`select conname, pg_get_expr(conbin, conrelid) as predicate
    from pg_constraint where conrelid = 'base.cm__order_money_entries'::regclass and convalidated
    and conname in ('cm_ome_tender_domain', 'cm__order_money_entries_tender_check')`);
  assert.deepEqual(rows.map(r => r.conname), ["cm_ome_tender_domain"]);
  for (const { predicate } of rows) {
    const tenders = ["stripe", "gift_card", "manual", "braintree", "adyen", null, "unknown"];
    const result = await pool.query(`select (${predicate}) is not false as allowed from unnest($1::text[]) as t(tender)`, [tenders]);
    assert.deepEqual(result.rows.map(row => row.allowed), [true, true, true, true, true, true, false]);
  }
});

async function paidOrder(pool: pg.Pool, orgId: string, currency = "EUR") {
  const { orderId } = await insertOrder(pool, { orgId, currency, lines: [] });
  await pool.query(`update base.cm__orders set subtotal_minor = 1200, total_minor = 1200, stripe_amount_total_minor = 1200,
    stripe_payment_intent_id = $3, stripe_charge_id = $4 where org_id = $1 and id = $2`,
  [orgId, orderId, `pi_${orderId}`, `ch_${orderId}`]);
  return orderId;
}

test("backfill resumes committed PK batches and preserves both finance GIDs and currency totals on replay", async t => {
  const { pool, orgId } = await fixture(t);
  const route = await account(pool, orgId);
  for (const currency of ["EUR", "CAD", "EUR"]) await paidOrder(pool, orgId, currency);
  await pool.query(`insert into base.cm__payouts
    (org_id, stripe_payout_id, status, amount_minor, currency, arrival_date, stripe_created_at, automatic, livemode)
    values ($1, 'po_history', 'paid', 990, 'EUR', now(), now(), true, false)`, [orgId]);
  await pool.query(`insert into base.cm__balance_transactions
    (org_id, stripe_balance_transaction_id, type, stripe_type, reporting_category, amount_minor, fee_minor, net_minor,
     currency, status, stripe_created_at, available_on, stripe_payout_id, livemode)
    values ($1, 'txn_history', 'CHARGE', 'charge', 'charge', 1000, 10, 990, 'EUR', 'available', now(), now(), 'po_history', false)`, [orgId]);
  const opts = { orgId, live: false, batchSize: 1 };
  let cursor: PaymentCursor | undefined;
  await assert.rejects(backfillPaymentsForOrg(pool, { ...opts, onBatch: async next => {
    if (next.table === "orders") {
      cursor = next;
      throw new Error("worker interrupted");
    }
  } }), /worker interrupted/);
  assert.ok(cursor);
  const count = await pool.query("select id from base.cm__orders where org_id = $1 and provider_account_id = $2", [orgId, route.providerAccountId]);
  assert.deepEqual(count.rows, [{ id: cursor.after }]);
  const resumed = await backfillPaymentsForOrg(pool, { ...opts, cursor });
  assert.equal(resumed.gaps, 0);
  assert.equal(resumed.quarantined, 0);
  assert.equal(resumed.tables.orders.source, 3);
  assert.equal(resumed.tables.orders.matched, 3);
  assert.deepEqual(resumed.tables.orders.currencies, {
    CAD: { source: "1200", matched: "1200" }, EUR: { source: "2400", matched: "2400" },
  });
  assert.deepEqual(await backfillPaymentsForOrg(pool, opts), resumed);
  const copied = await pool.query(`select p.legacy_id = pp.legacy_id as payout_gid, b.legacy_id = pb.legacy_id as movement_gid,
      pb.gross_minor, pb.net_minor, pb.fee_minor, pb.provider_payout_id
    from base.cm__payouts p join base.cm__provider_payouts pp on pp.org_id = p.org_id and pp.provider_payout_id = p.stripe_payout_id
    join base.cm__balance_transactions b on b.org_id = p.org_id and b.stripe_payout_id = p.stripe_payout_id
    join base.cm__provider_balance_transactions pb on pb.org_id = b.org_id and pb.provider_balance_txn_id = b.stripe_balance_transaction_id
    where p.org_id = $1`, [orgId]);
  assert.deepEqual(copied.rows, [{ payout_gid: true, movement_gid: true, gross_minor: "1000", net_minor: "990", fee_minor: "10", provider_payout_id: "po_history" }]);
  await pool.query("update base.cm__provider_balance_transactions set net_minor = 991 where org_id = $1", [orgId]);
  const mismatch = await verifyPaymentBackfillParity(pool, opts);
  assert.equal(mismatch.tables.balance_transactions.quarantined, 1);
  assert.equal((await backfillPaymentsForOrg(pool, opts)).tables.balance_transactions.quarantined, 1);
  const preserved = await pool.query("select net_minor from base.cm__provider_balance_transactions where org_id = $1", [orgId]);
  assert.deepEqual(preserved.rows, [{ net_minor: "991" }]);
});

test("a second sweep refreshes a settled payout and newly linked balance transaction without quarantine", async t => {
  const { pool, orgId } = await fixture(t);
  await account(pool, orgId);
  const opts = { orgId, live: false };
  await pool.query(`insert into base.cm__payouts
    (org_id, stripe_payout_id, status, amount_minor, currency, arrival_date, stripe_created_at, automatic, livemode)
    values ($1, 'po_refresh', 'pending', 990, 'EUR', now(), now(), true, false)`, [orgId]);
  await pool.query(`insert into base.cm__balance_transactions
    (org_id, stripe_balance_transaction_id, type, stripe_type, reporting_category, amount_minor, fee_minor, net_minor,
     currency, status, stripe_created_at, available_on, livemode)
    values ($1, 'txn_refresh', 'CHARGE', 'charge', 'charge', 1000, 10, 990, 'EUR', 'pending', now(), now(), false)`, [orgId]);
  const first = await backfillPaymentsForOrg(pool, opts);
  assert.equal(first.tables.payouts.matched, 1);
  assert.equal(first.tables.balance_transactions.matched, 1);

  await pool.query(`update base.cm__payouts set status = 'paid', updated_at = updated_at + interval '1 day'
    where org_id = $1`, [orgId]);
  await pool.query(`update base.cm__balance_transactions set stripe_payout_id = 'po_refresh', status = 'available',
    available_on = available_on + interval '1 day', updated_at = updated_at + interval '1 day' where org_id = $1`, [orgId]);
  const drift = await verifyPaymentBackfillParity(pool, opts);
  assert.equal(drift.gaps, 2);
  assert.equal(drift.quarantined, 0);
  const second = await backfillPaymentsForOrg(pool, opts);
  assert.equal(second.gaps, 0);
  assert.equal(second.quarantined, 0);
  const payouts = await pool.query(`select m.status, m.updated_at = p.updated_at as refreshed
    from base.cm__provider_payouts m join base.cm__payouts p using (org_id, legacy_id) where org_id = $1`, [orgId]);
  assert.deepEqual(payouts.rows, [{ status: "paid", refreshed: true }]);
  const transactions = await pool.query(`select m.provider_payout_id, m.status, m.updated_at = b.updated_at as refreshed,
      m.available_on = b.available_on as available
    from base.cm__provider_balance_transactions m join base.cm__balance_transactions b using (org_id, legacy_id)
    where org_id = $1`, [orgId]);
  assert.deepEqual(transactions.rows, [{ provider_payout_id: "po_refresh", status: "available", refreshed: true, available: true }]);
});

test("only open Stripe checkouts receive a handle and replay preserves it", async t => {
  const { pool, orgId, shop } = await fixture(t);
  await account(pool, orgId);
  for (const status of ["open", "completed", "expired"]) {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
    await pool.query(`insert into base.cm__checkouts
      (org_id, id, cart_id, cart_version, currency, subtotal_minor, lines, expires_at, stripe_session_id, status)
      values ($1, gen_random_uuid(), $2, 1, 'CAD', 2000, '[]', now() + interval '1 hour', $3, $4)`,
    [orgId, cart.id, `cs_test_${status}`, status]);
  }
  const opts = { orgId, live: false };
  const handles = async () => (await pool.query(`select status, checkout_handle from base.cm__checkouts
    where org_id = $1 order by status`, [orgId])).rows;
  assert.equal((await backfillPaymentsForOrg(pool, opts)).tables.checkouts.matched, 3);
  const rows = await handles();
  assert.deepEqual(rows.slice(0, 2), [{ status: "completed", checkout_handle: null }, { status: "expired", checkout_handle: null }]);
  assert.equal(rows[2].status, "open");
  assert.match(rows[2].checkout_handle, /^[0-9a-f]{64}$/);
  assert.equal((await backfillPaymentsForOrg(pool, opts)).gaps, 0);
  assert.deepEqual(await handles(), rows);
});

test("a locked order and a refund committed during the pass converge on the next sweep", { timeout: 15000 }, async t => {
  const { pool, orgId } = await fixture(t);
  await account(pool, orgId);
  // The locked key sorts before the saved cursor. Only a full sweep can find it again.
  const [locked, available] = [await paidOrder(pool, orgId), await paidOrder(pool, orgId)].sort();
  const writer = await pool.connect();
  const opts = { orgId, live: false, batchSize: 1 };
  try {
    await writer.query("begin");
    await writer.query("update base.cm__orders set stripe_charge_id = 'ch_final' where org_id = $1 and id = $2", [orgId, locked]);
    await writer.query(`insert into base.cm__refunds (org_id, id, order_id, amount_minor, status, stripe_refund_id, payment_intent)
      values ($1, gen_random_uuid(), $2, 75, 'succeeded', 're_racing', $3)`, [orgId, locked, `pi_${locked}`]);
    const first = await backfillPaymentsForOrg(pool, { ...opts, onBatch: async cursor => {
      if (cursor.table !== "orders") return;
      assert.equal(cursor.after, available);
      await writer.query("commit");
    } });
    assert.ok(first.gaps > 0);
    assert.equal(first.tables.orders.matched, 1);
    assert.equal(first.tables.refunds.source, 1);
  } catch (error) {
    await writer.query("rollback");
    throw error;
  } finally {
    writer.release();
  }
  const final = await backfillPaymentsForOrg(pool, opts);
  assert.equal(final.gaps, 0);
  assert.equal(final.quarantined, 0);
  const result = await pool.query(`select o.provider_charge_id, r.provider_refund_id, r.provider_payment_id
    from base.cm__orders o join base.cm__refunds r on o.id = r.order_id and o.org_id = r.org_id
    where o.org_id = $1 and o.id = $2`, [orgId, locked]);
  assert.deepEqual(result.rows, [{ provider_charge_id: "ch_final", provider_refund_id: "re_racing", provider_payment_id: `pi_${locked}` }]);
});

test("manual, gift-card, imported and free identifiers remain local even with an available Stripe account", async t => {
  const { pool, orgId } = await fixture(t);
  await account(pool, orgId);
  const manual = await insertOrder(pool, { orgId, lines: [] });
  const free = await insertOrder(pool, { orgId, lines: [] });
  const imported = await paidOrder(pool, orgId);
  await pool.query("update base.cm__orders set source = 'shopify', source_id = 'legacy' where org_id = $1 and id = $2", [orgId, imported]);
  await pool.query(`update base.cm__orders set manual_payment = true, draft_order_id = gen_random_uuid(),
    stripe_checkout_session_id = 'manual_' || id where org_id = $1 and id = $2`, [orgId, manual.orderId]);
  await pool.query("update base.cm__orders set stripe_checkout_session_id = 'free_' || id where org_id = $1 and id = $2", [orgId, free.orderId]);
  const gift = randomUUID();
  await pool.query(`insert into base.cm__gift_cards
    (org_id, id, legacy_id, code_sha256, last_characters, currency, initial_minor, balance_minor, issued_by)
    values ($1, $2, 1, repeat('a', 64), '1234', 'EUR', 50, 0, 'test')`, [orgId, gift]);
  await pool.query(`insert into base.cm__payment_transactions
    (org_id, id, order_id, kind, status, provider, gift_card_id, amount_minor, currency, stripe_object_id, provider_event_id)
    values ($1, gen_random_uuid(), $2, 'manual', 'succeeded', 'manual', null, 50, 'EUR', 'manual_local', 'manual_local'),
           ($1, gen_random_uuid(), $3, 'sale', 'succeeded', 'gift_card', $4, 50, 'EUR', 'gift_local', 'gift_local')`,
  [orgId, manual.orderId, free.orderId, gift]);
  const scan = await backfillPaymentsForOrg(pool, { orgId, live: false });
  assert.equal(scan.gaps, 0);
  assert.equal(scan.quarantined, 0);
  const local = await pool.query(`select provider_account_id, provider_session_id from base.cm__orders where org_id = $1
    union all select provider_account_id, provider_object_id from base.cm__payment_transactions where org_id = $1`, [orgId]);
  assert.deepEqual(local.rows, Array(5).fill({ provider_account_id: null, provider_session_id: null }));
});

test("real Stripe events gain typed references, synthetic receipts stay local and ambiguous orders remain quarantined", async t => {
  const { pool, orgId } = await fixture(t);
  const route = await account(pool, orgId);
  const orderId = await paidOrder(pool, orgId);
  await pool.query("update base.cm__orders set provider_payment_id = 'pi_conflict' where org_id = $1 and id = $2", [orgId, orderId]);
  const payload = { livemode: false, data: { object: { id: "re_event", payment_intent: { id: "pi_event" }, charge: "ch_event" } } };
  await pool.query(`insert into base.cm__provider_events (org_id, provider, event_id, type, payload)
    values ($1, 'stripe', 'evt_real', 'refund.updated', $2), ($1, 'stripe', 'recover:local', 'refund.updated', $2)`, [orgId, payload]);
  const result = await backfillPaymentsForOrg(pool, { orgId, live: false });
  assert.equal(result.tables.orders.quarantined, 1);
  const order = await pool.query("select provider_account_id, provider_payment_id from base.cm__orders where org_id = $1", [orgId]);
  assert.deepEqual(order.rows, [{ provider_account_id: null, provider_payment_id: "pi_conflict" }]);
  const events = await pool.query(`select provider_account_id, provider_payment_id, provider_charge_id, provider_refund_id
    from base.cm__provider_events where org_id = $1 order by event_id`, [orgId]);
  assert.deepEqual(events.rows, [
    { provider_account_id: route.providerAccountId, provider_payment_id: "pi_event", provider_charge_id: "ch_event", provider_refund_id: "re_event" },
    { provider_account_id: null, provider_payment_id: null, provider_charge_id: null, provider_refund_id: null },
  ]);
});

test("only empty shops can reserve a placeholder, and missing or conflicting ownership never binds money", async t => {
  const { pool, orgId } = await fixture(t);
  const opts = { orgId, live: false };
  const pending = await bootstrapStripeAccount(pool, opts);
  assert.equal(pending.status, "pending");
  assert.deepEqual(await bootstrapStripeAccount(pool, opts), pending);
  const saved = await pool.query("select merchant_ref, accepting from base.cm__payment_accounts where org_id = $1", [orgId]);
  assert.deepEqual(saved.rows, [{ merchant_ref: `pending:${orgId}:test`, accepting: false }]);
  await paidOrder(pool, orgId);
  assert.equal((await bootstrapStripeAccount(pool, opts)).status, "quarantined");
  await pool.query("update base.cm__shops set stripe_account_id = 'acct_known' where org_id = $1", [orgId]);
  for (const resolved of [{ accountId: "acct_conflict", live: false }, { accountId: "acct_known", live: true }]) {
    const result = await bootstrapStripeAccount(pool, { ...opts, resolveAccount: async () => resolved });
    assert.equal(result.status, "quarantined");
  }
  const before = await pool.query("select provider_account_id from base.cm__orders where org_id = $1", [orgId]);
  assert.deepEqual(before.rows, [{ provider_account_id: null }]);
  const verified = await bootstrapStripeAccount(pool, { ...opts, resolveAccount: async () => ({ accountId: "acct_known", live: false }) });
  assert.equal(verified.status, "ready");
  assert.notEqual(verified.providerAccountId, pending.providerAccountId);
});

test("the restricted application role fails preflight for bootstrap, copy and parity", async t => {
  const { admin, app } = await restrictedTestDatabase(t, "p2a2_visibility");
  const { orgId } = await seedShop(admin.db);
  for (const operation of [bootstrapStripeAccount, backfillPaymentsForOrg, verifyPaymentBackfillParity]) {
    await assert.rejects(operation(app.pool, { orgId, live: false }), /RLS|visibility/i);
  }
  assert.equal((await admin.pool.query("select 1 from base.cm__payment_accounts where org_id = $1", [orgId])).rowCount, 0);
});

test("resolver-only bootstrap binds verified history and leaves mode conflicts and recovery events alone", async t => {
  const { pool, orgId, shop } = await fixture(t);
  for (const session of ["cs_test_history", "cs_live_foreign"]) {
    const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
    await pool.query(`insert into base.cm__checkouts
      (org_id, id, cart_id, cart_version, currency, subtotal_minor, lines, expires_at, stripe_session_id)
      values ($1, gen_random_uuid(), $2, 1, 'CAD', 2000, '[]', now() + interval '1 hour', $3)`, [orgId, cart.id, session]);
  }
  const opts = { orgId, live: false, resolveAccount: async () => ({ accountId: "acct_resolved", live: false }) };
  const missing = await backfillPaymentsForOrg(pool, { orgId, live: false });
  assert.equal(missing.quarantined, 2);
  assert.equal((await pool.query("select from base.cm__payment_accounts where org_id = $1", [orgId])).rowCount, 0);
  const result = await backfillPaymentsForOrg(pool, { ...opts, onBatch: async () => {
    await pool.query(`insert into base.cm__provider_events (org_id, provider, event_id, type, payload)
      values ($1, 'stripe', 'evt_recover_cs_test_history', 'checkout.session.completed', '{}'),
             ($1, 'stripe', 'evt_foreign', 'charge.succeeded', '{"account":"acct_foreign"}')`, [orgId]);
  } });
  assert.equal(result.tables.provider_events.source, 1);
  assert.equal(result.tables.provider_events.quarantined, 1);
  assert.equal(result.tables.checkouts.matched, 1);
  assert.equal(result.tables.checkouts.quarantined, 1);
  const { rows: [foreign, history] } = await pool.query(`select provider_session_id, checkout_handle, provider_account_id
    from base.cm__checkouts where org_id = $1 order by stripe_session_id`, [orgId]);
  assert.deepEqual(foreign, { provider_session_id: null, checkout_handle: null, provider_account_id: null });
  assert.equal(history.provider_session_id, "cs_test_history");
  assert.ok(history.checkout_handle && history.provider_account_id);
  assert.equal((await pool.query("select from base.cm__provider_events where org_id = $1 and provider_account_id is not null", [orgId])).rowCount, 0);
  assert.deepEqual(await verifyPaymentBackfillParity(pool, opts), result);
});

test("configured shops without a resolved account cannot reserve a placeholder", async t => {
  const { pool, orgId } = await fixture(t);
  await pool.query(`insert into base.cm__shop_secrets (org_id, name, key_id, ciphertext)
    values ($1, 'stripe.secretKey', 'fixture', 'unreadable')`, [orgId]);
  assert.equal((await bootstrapStripeAccount(pool, { orgId, live: false })).status, "quarantined");
  assert.equal((await pool.query("select from base.cm__payment_accounts where org_id = $1", [orgId])).rowCount, 0);
});

test("a resolver cannot claim a different shop's legacy account before that shop bootstraps", async t => {
  const { db, pool, orgId } = await fixture(t);
  const other = await seedShop(db);
  await pool.query("update base.cm__shops set stripe_account_id = 'acct_owned' where org_id = $1", [other.orgId]);
  await paidOrder(pool, orgId);
  const result = await backfillPaymentsForOrg(pool, {
    orgId, live: false, resolveAccount: async () => ({ accountId: "acct_owned", live: false }),
  });
  assert.equal(result.quarantined, 1);
  assert.equal((await pool.query("select from base.cm__payment_accounts where org_id = $1", [orgId])).rowCount, 0);
});
