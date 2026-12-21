import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq, sql } from "drizzle-orm";
import { seedShop } from "../checkout/test-support.ts";
import { withTx } from "../db/client.ts";
import { restrictedTestDatabase } from "../db/rls-test-support.ts";
import { orders } from "../db/schema.ts";
import { balanceAtTotal } from "./edit-balance.ts";

test("a restricted edit balance recognizes a legacy Stripe checkout without provider routing", async t => {
  const { admin: { db, pool }, app } = await restrictedTestDatabase(t, "edit_balance");
  const { orgId } = await seedShop(db);
  await pool.query(`insert into base.cm__orders
    (org_id,id,legacy_id,number,currency,subtotal_minor,total_minor,captured_minor,financial_status,
     stripe_checkout_session_id,stripe_amount_total_minor,placed_at)
    values ($1,gen_random_uuid(),1,1,'EUR',100,100,100,'paid','cs_legacy',100,now())`, [orgId]);
  const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
  await pool.query(`insert into base.cm__payment_transactions
    (org_id,id,order_id,kind,status,amount_minor,currency,provider,stripe_object_id,provider_event_id)
    values ($1,gen_random_uuid(),$2,'sale','succeeded',100,'EUR','stripe','cs_legacy','evt_legacy')`, [orgId, order.id]);
  await withTx(app.db, async tx => {
    const payments = await tx.execute(sql`select first from base.cm__routed_money_timeline_rows(${orgId}::uuid, ${order.id}::uuid)
      where kind = 'payment'`);
    assert.deepEqual(payments.rows, [{ first: true }]);
    assert.equal(await balanceAtTotal(tx, order, 140n), 40n);
  }, { orgId });
});

for (const provider of ["nmi", "authorizenet"]) {
  test(`${provider} places only the checkout sale before a historic refund and counts the later payment once`, async t => {
    const { admin: { db, pool }, app } = await restrictedTestDatabase(t, "edit_balance");
    const { orgId } = await seedShop(db);
    const route = [orgId, provider, randomUUID(), randomUUID()];
    await pool.query(`insert into base.cm__payment_accounts (org_id,payment_provider,id,merchant_ref,live)
      values ($1,$2,$3,'test',false)`, route.slice(0, 3));
    await pool.query(`insert into base.cm__payment_merchant_accounts (org_id,payment_provider,provider_account_id,id,external_ref)
      values ($1,$2,$3,$4,'test')`, route);
    await pool.query(`insert into base.cm__orders
      (org_id,payment_provider,provider_account_id,merchant_account_id,id,legacy_id,number,currency,subtotal_minor,
       total_minor,captured_minor,refunded_minor,financial_status,provider_payment_id,provider_amount_total_minor,placed_at)
      values ($1,$2,$3,$4,gen_random_uuid(),1,1,'EUR',100,100,150,40,'partially_refunded','checkout',120,now())`, route);
    const [order] = await db.select().from(orders).where(eq(orders.orgId, orgId));
    await pool.query(`insert into base.cm__payment_transactions
      (org_id,provider,provider_account_id,merchant_account_id,order_id,id,kind,status,amount_minor,currency,
       provider_payment_id,provider_object_id,provider_event_id)
      values ($1,$2,$3,$4,$5,gen_random_uuid(),'sale','succeeded',120,'EUR','checkout','checkout','evt_checkout'),
             ($1,$2,$3,$4,$5,gen_random_uuid(),'sale','succeeded',30,'EUR','later','later','evt_later')`, [...route, order.id]);
    await pool.query(`insert into base.cm__refunds
      (org_id,payment_provider,provider_account_id,merchant_account_id,order_id,id,status,amount_minor,write_seq)
      values ($1,$2,$3,$4,$5,gen_random_uuid(),'succeeded',40,null)`, [...route, order.id]);
    await withTx(app.db, async tx => {
      const payments = await tx.execute(sql`select p.provider_payment_id, t.first
        from base.cm__routed_money_timeline_rows(${orgId}::uuid, ${order.id}::uuid) t
        join base.cm__payment_transactions p on p.org_id = t.org_id and p.id = t.id
        where t.kind = 'payment' order by p.provider_payment_id`);
      assert.deepEqual(payments.rows, [
        { provider_payment_id: "checkout", first: true },
        { provider_payment_id: "later", first: false },
      ]);
      assert.equal(await balanceAtTotal(tx, order, 130n), 0n);
    }, { orgId });
  });
}
