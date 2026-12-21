import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type pg from "pg";
import { seedShop, testDatabase } from "../checkout/test-support.ts";

async function contend(pool: pg.Pool, insert: string, values: string[], expected: { code: string; constraint?: string }) {
  const first = await pool.connect();
  const second = await pool.connect();
  try {
    await first.query("begin");
    await second.query("begin");
    const { rows: [{ pid }] } = await second.query("select pg_backend_pid() as pid");
    await first.query(insert, [...values, 1]);
    const rejected = assert.rejects(second.query(insert, [...values, 2]), expected);
    const deadline = Date.now() + 5000;
    while (!(await first.query("select pg_backend_pid() = any(pg_blocking_pids($1)) as waiting", [pid])).rows[0].waiting) {
      assert.ok(Date.now() < deadline, "second insert must wait on first transaction");
      await delay(10);
    }
    await first.query("commit");
    await rejected;
  } finally {
    await first.query("rollback");
    await second.query("rollback");
    first.release();
    second.release();
  }
}

test("the shop lock serializes rule 50 and 51 and only one attempt can dispatch per cycle", async t => {
  const db = await testDatabase("routing_races");
  t.after(db.drop);
  const { orgId } = await seedShop(db.db);
  const account = randomUUID();
  const mid = randomUUID();
  const backup = randomUUID();
  const route = [orgId, account, mid];
  await db.pool.query(`insert into base.cm__payment_accounts (org_id, id, payment_provider, merchant_ref, live)
    values ($1, $2, 'braintree', 'acct', false)`, [orgId, account]);
  await db.pool.query(`insert into base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id, external_ref)
    values ($1, 'braintree', $2, $3, 'mid'), ($1, 'braintree', $2, $4, 'backup')`, [...route, backup]);
  const insert = `insert into base.cm__payment_routing_rules
    (org_id, payment_provider, provider_account_id, merchant_account_id, id, priority, name, created_by)`;
  await db.pool.query(`${insert} select $1, 'braintree', $2, $3, gen_random_uuid(), n, 'rule', 'test' from generate_series(1,49) n`, route);
  await contend(db.pool, `${insert} values ($1, 'braintree', $2, $3, gen_random_uuid(), 49 + $4, 'rule', 'test')`, route, { code: "23514" });
  const rules = "base.cm__payment_routing_rules";
  assert.equal((await db.pool.query(`select id from ${rules} where org_id = $1`, [orgId])).rowCount, 50);
  const fallback = `insert into base.cm__payment_routing_fallbacks
    select org_id, id, 1, payment_provider, provider_account_id, $2 from ${rules} where org_id = $1 and priority = 1`;
  await assert.rejects(db.pool.query(fallback, [orgId, mid]), { code: "23514" });
  await db.pool.query(fallback, [orgId, backup]);
  await assert.rejects(db.pool.query("update base.cm__payment_routing_fallbacks set position = 2"), { code: "23514" });
  await assert.rejects(db.pool.query(`update ${rules} set name = 'edited'`), { code: "23514" });
  await db.pool.query(`update ${rules} set retired_at = now() where priority = 1`);
  await assert.rejects(db.pool.query(`update ${rules} set retired_at = null`), { code: "23514" });

  const customer = randomUUID();
  const contract = randomUUID();
  const cycle = randomUUID();
  await db.pool.query(`insert into base.cm__customers (org_id, id, legacy_id, email)
    values ($1, $2, 1, 'test@example.test')`, [orgId, customer]);
  await db.pool.query(`insert into base.cm__subscription_contracts (org_id, payment_provider, provider_account_id, merchant_account_id,
    id, customer_id, legacy_id, status, currency, billing_interval, billing_interval_count, delivery_interval, delivery_interval_count,
    lines, billing_engine, provider_customer_id, provider_payment_method_id)
    values ($1, 'braintree', $2, $3, $4, $5, 1, 'active', 'CAD', 'MONTH', 1, 'MONTH', 1, '[]', 'archway_mit', 'customer', 'method')`,
  [...route, contract, customer]);
  await db.pool.query(`insert into base.cm__subscription_cycle_charges (org_id, payment_provider, provider_account_id, merchant_account_id,
    id, contract_id, cycle_index, idempotency_key, billing_engine)
    values ($1, 'braintree', $2, $3, $4, $5, 1, 'claim', 'archway_mit')`, [...route, cycle, contract]);
  await contend(db.pool, `insert into base.cm__subscription_billing_attempts
    (org_id, payment_provider, provider_account_id, merchant_account_id, contract_id, cycle_charge_id,
     id, event_id, status, amount_minor, currency, attempted_at, billing_engine, attempt_number)
    values ($1, 'braintree', $2, case when $7::int = 1 then $3::uuid else $4::uuid end, $5, $6,
      gen_random_uuid(), gen_random_uuid()::text, 'dispatching', 100, 'CAD', now(), 'archway_mit', $7)`,
  [...route, backup, contract, cycle], { code: "23505", constraint: "cm__billing_attempts_one_in_flight_ux" });
  assert.equal((await db.pool.query("select * from base.cm__payment_acceptance_v")).rowCount, 0);
});
