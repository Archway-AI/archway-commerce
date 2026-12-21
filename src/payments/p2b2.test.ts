import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { eq, sql } from "drizzle-orm";
import type pg from "pg";
import { newCart, seedShop, testDatabase } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { checkouts, orders, refundLines, refunds, shops, taxOperations } from "../db/schema.ts";
import { balanceAtTotal } from "../orders/edit-balance.ts";
import { FakeFinance } from "../finance/fake.ts";
import { findPayout, payoutDetail } from "../finance/read.ts";
import { cachedBalance, handoffFinanceToProvider, syncFinance, upsertPayout } from "../finance/sync.ts";
import { backfillPaymentsForOrg, bootstrapStripeAccount } from "./backfill.ts";
import { stripeConnection } from "./events.ts";
import { completeDirectSession } from "../checkout/core.ts";
import { recordSaleTax, reverseRefundTax } from "../checkout/tax-sale.ts";
import { quoteOrderTax } from "../tax/order-tax.ts";
import { noneTaxProvider, type TaxProviderPort } from "../tax/port.ts";
import { registerTaxAccount } from "./accounts.ts";

async function route(pool: pg.Pool, org: string, provider: string) {
  const account = randomUUID();
  const merchant = randomUUID();
  await pool.query("insert into base.cm__payment_accounts (org_id,id,payment_provider,merchant_ref,live) values ($1,$2,$3,$4,false)",
    [org, account, provider, randomUUID()]);
  await pool.query(`insert into base.cm__payment_merchant_accounts (org_id,id,payment_provider,provider_account_id,external_ref)
    values ($1,$2,$3,$4,'test')`, [org, merchant, provider, account]);
  return [org, provider, account, merchant];
}

const violation = { code: "23514" };

for (const provider of ["stripe", "braintree", "adyen", "mit"]) {
  test(`${provider} placement stays first through promotion and later edit and exchange payments`, async t => {
    const { admin: { pool, db } } = await restrictedTestDatabase(t, "placement");
    const { orgId } = await seedShop(db);
    const mit = provider === "mit";
    const stripe = provider === "stripe";
    const tuple = await route(pool, orgId, mit ? "adyen" : provider);
    const claim = mit ? randomUUID() : null;
    const order = randomUUID();
    if (mit) {
      const customer = randomUUID();
      const contract = randomUUID();
      await pool.query("insert into base.cm__customers (org_id,id,legacy_id,email) values ($1,$2,1,'mit@example.test')", [orgId, customer]);
      const create = (method: string | null) => pool.query(`insert into base.cm__subscription_contracts
        (org_id,payment_provider,provider_account_id,merchant_account_id,id,customer_id,legacy_id,status,currency,
         billing_interval,billing_interval_count,delivery_interval,delivery_interval_count,lines,billing_engine,provider_customer_id,provider_payment_method_id)
        values ($1,$2,$3,$4,$5,$6,1,'active','EUR','MONTH',1,'MONTH',1,'[]','archway_mit','customer',$7)`,
      [...tuple, contract, customer, method]);
      await assert.rejects(create(null), violation);
      await create("method");
      await pool.query(`insert into base.cm__subscription_cycle_charges
        (org_id,payment_provider,provider_account_id,merchant_account_id,id,contract_id,cycle_index,idempotency_key,billing_engine,provider_payment_id)
        values ($1,$2,$3,$4,$5,$6,1,'claim','archway_mit','sale')`, [...tuple, claim, contract]);
      const historical = (status: string) => pool.query(`insert into base.cm__subscription_contracts
        (org_id,id,customer_id,legacy_id,status,currency,billing_interval,billing_interval_count,delivery_interval,delivery_interval_count,lines,stripe_subscription_id)
        values ($1,gen_random_uuid(),$2,2,$3,'EUR','MONTH',1,'MONTH',1,'[]','sub_old')`, [orgId, customer, status]);
      await assert.rejects(historical("active"), violation);
      await historical("cancelled");
    }
    const place = (binding: (string | null)[], session: string | null, legacy: string | null) => pool.query(`insert into base.cm__orders
      (org_id,payment_provider,provider_account_id,merchant_account_id,id,legacy_id,number,currency,subtotal_minor,total_minor,captured_minor,
       provider_amount_total_minor,financial_status,provider_session_id,placed_at,mit_claim_id,stripe_checkout_session_id,stripe_amount_total_minor)
      values ($1,$2,$3,$4,$5,1,1,'EUR',100,100,140,100,'paid',$6,now(),$7,$8,$9)`,
    [...binding, order, session, claim, legacy, stripe ? 100 : null]);
    await assert.rejects(place([orgId, null, null, null], "cs_test", null), violation);
    if (!mit) await assert.rejects(place(tuple, null, null), violation);
    await assert.rejects(place([orgId, tuple[1], null, null], "cs_test", null), violation);
    await place(tuple, mit ? null : "cs_test", stripe ? "cs_test" : null);
    const sale = (id: string, session: string | null, initial: string | null, amount: number) => pool.query(`insert into base.cm__payment_transactions
      (org_id,provider,provider_account_id,merchant_account_id,id,order_id,kind,status,amount_minor,currency,
       provider_object_id,provider_event_id,provider_session_id,provider_payment_id,stripe_object_id,stripe_session_id)
      values ($1,$2,$3,$4,gen_random_uuid(),$5,'sale','succeeded',$6,'EUR',$7,$8,$9,$10,$11,$12)`,
    [...tuple, order, amount, id, randomUUID(), session, initial, stripe ? session ?? id : null, stripe ? session : null]);
    await assert.rejects(pool.query(`insert into base.cm__payment_transactions
      (org_id,provider,provider_account_id,merchant_account_id,id,order_id,kind,status,amount_minor,currency,provider_event_id)
      values ($1,$2,$3,$4,gen_random_uuid(),$5,'sale','succeeded',100,'EUR','missing')`, [...tuple, order]),
    { ...violation, constraint: "cm_required_object_id_w2" });
    await sale("sale", mit ? null : "cs_test", mit || provider === "adyen" ? null : "cs_test", 100);
    const change = (column: string, value: string | null) => pool.query(`update base.cm__payment_transactions set ${column} = $2
      where org_id = $1 and provider_object_id = 'sale'`, [orgId, value]);
    if (provider === "adyen") await assert.rejects(change("provider_payment_id", "cs_test"), violation);
    if (stripe) await assert.rejects(change("provider_payment_id", "invalid"), violation);
    const races = await Promise.allSettled(["pi_first", "pi_second"].map(id => change("provider_payment_id", id)));
    assert.equal(races.filter(r => r.status === "fulfilled").length, 1);
    await assert.rejects(change("provider_payment_id", null), violation);
    await assert.rejects(change("provider_payment_id", "pi_again"), violation);
    if (mit) {
      const { rows: [payment] } = await pool.query("select provider_payment_id from base.cm__payment_transactions where org_id = $1", [orgId]);
      await assert.rejects(change("provider_session_id", payment.provider_payment_id), violation);
      await change("provider_session_id", "late");
    }
    await change("provider_charge_id", "charge");
    for (const col of ["provider", "provider_account_id", "merchant_account_id", "provider_object_id", "provider_charge_id", "provider_session_id"]) {
      await assert.rejects(change(col, null), violation);
    }
    await sale("edit", null, "pi_edit", 20);
    await sale("exchange", null, "pi_exchange", 20);
    const timeline = await pool.query(`select p.provider_object_id, t.first from base.cm__provider_money_timeline_rows($1, $2) t
      join base.cm__payment_transactions p on p.org_id = t.org_id and p.id = t.id
      where t.kind = 'payment' order by p.provider_object_id`, [orgId, order]);
    assert.deepEqual(timeline.rows, [
      { provider_object_id: "edit", first: false },
      { provider_object_id: "exchange", first: false },
      { provider_object_id: "sale", first: true },
    ]);
    const [row] = await db.select().from(orders).where(eq(orders.id, order));
    assert.equal(await balanceAtTotal(db, row, 140n), 0n);
  });
}

test("invoker views expose only the bound shop's ledger and settlement rows", async t => {
  const { admin: { pool, db }, app } = await restrictedTestDatabase(t, "projections");
  const a = await seedShop(db);
  const b = await seedShop(db);
  for (const [shop, provider] of [[a, "braintree"], [b, "adyen"]] as const) {
    const tuple = await route(pool, shop.orgId, provider);
    await pool.query(`insert into base.cm__provider_payouts
      (org_id,payment_provider,provider_account_id,merchant_account_id,provider_payout_id,kind,status,amount_minor,currency,provider_created_at,livemode)
      values ($1,$2,$3,$4,'payout','payout','paid',100,'EUR',now(),false)`, tuple);
    await assert.rejects(pool.query("update base.cm__provider_payouts set livemode = true where org_id = $1", [shop.orgId]), violation);
    await pool.query(`insert into base.cm__provider_balance_transactions
      (org_id,payment_provider,provider_account_id,merchant_account_id,provider_balance_txn_id,provider_payout_id,provider_type,
       gross_minor,fee_minor,net_minor,currency,status,provider_created_at,livemode)
      values ($1,$2,$3,$4,'txn','payout','charge',100,0,100,'EUR','available',now(),false)`, tuple);
    await pool.query(`insert into base.cm__orders
      (org_id,id,legacy_id,number,currency,subtotal_minor,total_minor,financial_status,stripe_checkout_session_id,stripe_amount_total_minor,placed_at)
      values ($1,gen_random_uuid(),1,1,'EUR',100,100,'paid','cs_test',100,now())`, [shop.orgId]);
    await pool.query(`insert into base.cm__order_money_entries
      (org_id,order_id,seq,id,group_seq,group_kind,group_key,command_hash,kind,target,amount_minor,currency,tender,stripe_refundable,replay_key)
      select org_id,id,1,gen_random_uuid(),1,'payment','pay:test','hash','payment','order',100,'EUR',$2,true,'pay:test'
      from base.cm__orders where org_id=$1`, [shop.orgId, provider]);
  }
  const aliases = await pool.query("select tender, provider_refundable, external_tax_bucket from base.cm__order_money_entries_v order by tender");
  assert.deepEqual(aliases.rows, ["adyen", "braintree"].map(tender => ({ tender, provider_refundable: true, external_tax_bucket: false })));
  for (const view of ["cm__order_money_entries_v", "cm__finance_payouts_v", "cm__finance_balance_transactions_v"]) {
    const read = sql`select org_id from base.${sql.identifier(view)}`;
    assert.equal((await db.execute(read)).rows.length, 2);
    assert.deepEqual((await app.db.execute(read)).rows, []);
    for (const { orgId } of [a, b]) {
      assert.deepEqual(await withTx(app.db, async tx => (await tx.execute(read)).rows, { orgId }), [{ org_id: orgId }]);
    }
  }
});

async function financeFixture(t: TestContext) {
  const admin = await testDatabase("p2b2finance");
  t.after(() => admin.drop());
  const { db, pool } = admin;
  const { orgId } = await seedShop(db);
  await pool.query("update base.cm__shops set stripe_account_id = $2 where org_id = $1", [orgId, "acct_" + orgId.replaceAll("-", "")]);
  assert.equal((await bootstrapStripeAccount(pool, { orgId, live: false })).status, "ready");
  await pool.query("update base.cm__payment_accounts set accepting = true where org_id = $1", [orgId]);
  const route = await stripeConnection(db, orgId, false);
  assert.ok(route);
  const now = new Date();
  const created = new Date(now.getTime() - 86_400_000);
  const fake = new FakeFinance({
    balance: { available: [{ currency: "CAD", amountMinor: 970n }], pending: [] },
    payouts: [{ id: "po_test", amountMinor: 970n, currency: "CAD", status: "paid", automatic: true, livemode: false, created, arrivalDate: now }],
    transactions: [{ id: "txn_test", payout: "po_test", type: "charge", reportingCategory: "charge", status: "available",
      amountMinor: 1000n, feeMinor: 30n, netMinor: 970n, currency: "CAD", created, availableOn: now, source: null, livemode: false,
      paymentIntentId: "pi_test", chargeId: "ch_test", refundId: null, disputeId: null }],
  });
  assert.equal(await syncFinance(db, orgId, fake, now), "synced");
  return { pool, db, orgId, route, now, created, fake };
}

test("Stripe mirror keeps GIDs and status, hands off a crashed lease and resumes with provider-owned reads", async t => {
  const { pool, db, orgId, route, now, created, fake } = await financeFixture(t);
  assert.equal(await withTx(db, tx => upsertPayout(tx, orgId, { ...fake.payouts[0], status: "pending" }, now)), "unchanged");
  const mirrored = await pool.query(`select pp.status, pp.transactions_synced_at, m.provider_payment_id, m.provider_payout_id
    from base.cm__payouts p join base.cm__provider_payouts pp using (org_id, legacy_id)
    join base.cm__provider_balance_transactions m on m.org_id = pp.org_id and m.provider_payout_id = pp.provider_payout_id
    join base.cm__balance_transactions b on b.org_id = m.org_id and b.legacy_id = m.legacy_id where p.org_id = $1`, [orgId]);
  assert.deepEqual(mirrored.rows, [{ status: "paid", transactions_synced_at: now, provider_payment_id: "pi_test", provider_payout_id: "po_test" }]);
  const read = async () => {
    const payout = await findPayout(db, orgId, { stripeId: "po_test" });
    assert.ok(payout);
    return payoutDetail(db, orgId, payout, now);
  };
  const legacy = await read();
  await pool.query("update base.cm__finance_state set sync_lease_until = $2, last_error = 'sensitive' where org_id = $1", [orgId, now]);
  await assert.rejects(handoffFinanceToProvider(db, orgId, route, created), /Active legacy finance lease/);
  const afterCrash = new Date(now.getTime() + 1000);
  await handoffFinanceToProvider(db, orgId, route, afterCrash);
  const feeds = await pool.query(`select feed, watermark, synced_at, attempted_at, sync_lease_until, page_cursor, last_error
    from base.cm__provider_finance_state where org_id = $1 and is_owner order by feed`, [orgId]);
  assert.deepEqual(feeds.rows.map(f => [f.feed, f.watermark]), [
    ["balance_transactions", new Date(now.getTime() - 3_600_000)],
    ["payouts", new Date(created.getTime() - 30 * 86_400_000)],
  ]);
  for (const f of feeds.rows) {
    assert.deepEqual([f.synced_at, f.attempted_at, f.sync_lease_until, f.page_cursor], [now, now, null, null]);
    assert.doesNotMatch(f.last_error, /sensitive/);
  }
  await pool.query("update base.cm__finance_state set available = '[]' where org_id = $1", [orgId]);
  assert.deepEqual(await cachedBalance(db, orgId), fake.balance);
  assert.deepEqual(await read(), legacy);
  fake.transactions[0].status = "pending";
  fake.balance.pending = [{ currency: "CAD", amountMinor: 400n }];
  assert.equal(await syncFinance(db, orgId, fake, afterCrash), "synced");
  assert.deepEqual(await cachedBalance(db, orgId), fake.balance);
  assert.deepEqual((await pool.query("select status from base.cm__provider_balance_transactions where org_id = $1", [orgId])).rows,
    [{ status: "available" }]);
  assert.deepEqual((await pool.query("select synced_at, sync_lease_until from base.cm__finance_state where org_id = $1", [orgId])).rows,
    [{ synced_at: now, sync_lease_until: null }]);
});

test("online backfill cannot rewind newer live rows and failed parity retains legacy ownership", async t => {
  const { pool, db, orgId, route, now } = await financeFixture(t);
  const newer = new Date(now.getTime() + 5000);
  await pool.query("update base.cm__provider_payouts set updated_at = $2, status = 'failed' where org_id = $1", [orgId, newer]);
  await pool.query("update base.cm__provider_balance_transactions set updated_at = $2, source_id = 'src_new' where org_id = $1", [orgId, newer]);
  await backfillPaymentsForOrg(pool, { orgId, live: false });
  assert.deepEqual((await pool.query(`select p.status,b.source_id from base.cm__provider_payouts p
    join base.cm__provider_balance_transactions b using (org_id) where org_id = $1`, [orgId])).rows,
  [{ status: "failed", source_id: "src_new" }]);
  await assert.rejects(handoffFinanceToProvider(db, orgId, route, now), /parity mismatch/);
  assert.equal((await pool.query("select 1 from base.cm__provider_finance_state where org_id = $1 and is_owner", [orgId])).rowCount, 0);
  assert.equal((await findPayout(db, orgId, { stripeId: "po_test" }))?.status, "paid");
});

test("an expired legacy worker returning after handoff cannot commit another page", async t => {
  const { pool, db, orgId, route, now, fake } = await financeFixture(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  fake.getBalance = async () => {
    entered.resolve();
    await release.promise;
    return fake.balance;
  };
  fake.payouts[0].status = "failed";
  const run = syncFinance(db, orgId, fake, now);
  await entered.promise;
  try {
    await handoffFinanceToProvider(db, orgId, route, new Date(now.getTime() + 180_000));
  } finally {
    release.resolve();
  }
  await assert.rejects(run, /Finance lease lost/);
  assert.deepEqual((await pool.query(`select p.status, pp.status as mirror from base.cm__payouts p
    join base.cm__provider_payouts pp using (org_id, legacy_id) where p.org_id = $1`, [orgId])).rows, [{ status: "paid", mirror: "paid" }]);
});

test("direct checkout without Stripe quotes, commits and reverses on the original tax account", async t => {
  const admin = await testDatabase("p2b2tax");
  t.after(() => admin.drop());
  const { db } = admin;
  const shop = await seedShop(db);
  const { orgId } = shop;
  const account = await registerTaxAccount(db, orgId, { taxProvider: "avalara", accountRef: "test" });
  await db.update(shops).set({ taxProvider: "avalara", taxAccountId: account.id }).where(eq(shops.orgId, orgId));
  const calls: string[] = [];
  let reference = "";
  const tax: TaxProviderPort = {
    ...noneTaxProvider,
    id: "avalara",
    async calculateTax({ lines, address }) {
      calls.push("quote");
      assert.equal(address?.country, "CA");
      reference = lines[0].reference;
      return { ok: true, value: { calculationId: "quote-1", taxMinor: 200n, lineTaxes: { [reference]: 200n }, expiresAt: null } };
    },
    async commitSaleTax({ calculationId }) {
      calls.push("commit");
      assert.equal(calculationId, "quote-1");
      return { ok: true, value: { transactionId: "sale-1", taxMinor: 200n } };
    },
    async reverseTax({ lines, transactionId }) {
      calls.push("reverse");
      assert.equal(transactionId, "sale-1");
      assert.deepEqual(lines, [{ lineId: reference, netMinor: 2000n, taxMinor: 200n, ownTaxMinor: 200n }]);
      return { ok: true, value: { transactionId: "credit-1", taxMinor: 200n } };
    },
  };
  const cart = await newCart(shop, [{ variant: shop.A, quantity: 1 }]);
  const result = await completeDirectSession(db, {
    stripe: undefined, tax, publicUrl: "http://shop.test", storefrontUrl: "http://shop.test", checkoutOrigin: "http://shop.test",
    checkoutUi: "elements", tag: { env: "test", host: "shop.test" },
  }, {
    ...cart, buyer: { email: "customer@example.test" }, source: "acp", idempotencyKey: randomUUID(), payment: null,
    shippingAddress: { country: "CA", state: "ON", city: "Toronto", line1: "1 King", postalCode: "M5V 2T6" },
    charge: async ({ amountMinor }) => ({
      id: "direct-1", amount: Number(amountMinor), amountReceived: Number(amountMinor), currency: "cad", status: "succeeded", chargeId: null, clientSecret: null,
    }),
  });
  assert.equal(result.kind, "completed");
  const { order, checkoutId } = result;
  assert.equal(order.taxAccountId, account.id);
  assert.equal(order.taxMinor, 200n);
  assert.equal(order.totalMinor, 2700n);
  const [checkout] = await db.select().from(checkouts).where(eq(checkouts.id, checkoutId));
  assert.equal(checkout.taxTransactionId, "sale-1");
  await recordSaleTax(db, tax, orgId, checkoutId);
  await db.update(shops).set({ taxProvider: null, taxAccountId: null }).where(eq(shops.orgId, orgId));
  const refundId = randomUUID();
  await db.insert(refunds).values({ orgId, orderId: order.id, id: refundId, amountMinor: 2200n, taxMinor: 200n, status: "succeeded" });
  await db.insert(refundLines).values({ orgId, orderId: order.id, refundId, orderLineId: result.lines[0].id, quantity: 1, amountMinor: 2000n, taxMinor: 200n });
  const timeout: TaxProviderPort = { ...tax, reverseTax: async ({ key }) => {
    assert.equal(key, `tax-reversal-${refundId}`);
    return { ok: false, error: { kind: "retryable", code: "timeout", outcome: "unknown" } };
  } };
  await assert.rejects(reverseRefundTax(db, timeout, orgId, order.id), /timeout/);
  const [due] = await db.select().from(taxOperations).where(eq(taxOperations.operation, "reverse"));
  assert.equal(due.state, "unknown");
  assert.equal(due.operationKey, `tax-reversal-${refundId}`);
  await assert.rejects(reverseRefundTax(db, { ...tax, id: "taxjar" }, orgId, order.id), /does not match/);
  await reverseRefundTax(db, tax, orgId, order.id);
  await reverseRefundTax(db, tax, orgId, order.id);
  assert.deepEqual(calls, ["quote", "commit", "reverse"]);
  const [refund] = await db.select().from(refunds).where(eq(refunds.id, refundId));
  assert.equal(refund.taxAccountId, account.id);
  assert.equal(refund.taxReversalId, "credit-1");
  const operations = await db.select().from(taxOperations).where(eq(taxOperations.orgId, orgId)).orderBy(taxOperations.operation);
  assert.deepEqual(operations.map(row => row.operation), ["commit", "quote", "reverse"]);
  for (const row of operations) {
    assert.equal(row.taxProvider, "avalara");
    assert.equal(row.taxAccountId, account.id);
    assert.equal(row.state, "confirmed");
    assert.equal(row.taxMinor, 200n);
  }
  const requote = () => quoteOrderTax(db, tax, order, [{ reference, quantity: 1, amountMinor: 2000n }], "edit");
  const first = await requote();
  assert.deepEqual(await requote(), first);
  assert.equal(first.taxMinor, 200n);
  assert.deepEqual(calls, ["quote", "commit", "reverse", "quote"]);
});
