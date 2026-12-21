// The append-only tables (inventory adjustments, order lines, order discounts, payment transactions) refuse UPDATE (0001),
// and DELETE and TRUNCATE (0003), whoever asks: the application's own role has the right to delete, so the table itself says no.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "../checkout/test-support.ts";
import type { Shop } from "../checkout/test-support.ts";
import { setLogSink } from "../ops/log.ts";

const TABLES = ["cm__inventory_adjustments", "cm__order_lines", "cm__order_discounts", "cm__payment_transactions"] as const;

describe("append-only tables refuse DELETE and TRUNCATE", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  let shop: Shop;
  let restoreLog: () => void;
  const count = async (table: string) => Number((await t.pool.query<{ n: number }>(`select count(*)::int as n from base.${table}`)).rows[0].n);
  const counts = async (): Promise<Record<string, number>> => Object.fromEntries(await Promise.all(TABLES.map(async (table) => [table, await count(table)])));

  before(async () => {
    restoreLog = setLogSink(() => {});
    t = await testDatabase("f3ao");
    shop = await seedShop(t.db);
    const stripe = new FakeStripe();
    const app = testApp(t.db, fakeDeps(stripe));
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], ["SAVE10"], "ada@example.com");
    const paid = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: "pi_test_f3ao" }));
    assert.equal((await deliver(app, shop.orgId, paid)).status, 200);
  });
  after(async () => { restoreLog(); await t.drop(); });

  test("every table has rows to protect", async () => {
    for (const [table, n] of Object.entries(await counts())) assert.ok(n > 0, `${table} has a row`);
  });

  for (const table of TABLES) {
    test(`${table}: DELETE (any WHERE, even one that matches nothing) and TRUNCATE are refused and no row is lost`, async () => {
      const before = await counts();
      for (const statement of [
        `delete from base.${table}`,
        `delete from base.${table} where false`,
        `delete from base.${table} where org_id = '${shop.orgId}'`,
        `truncate base.${table} restart identity cascade`,
      ]) {
        await assert.rejects(t.pool.query(statement), (error: { code?: string; message: string }) => error.code === "23514" && /append_only/.test(error.message) && error.message.includes(table), statement);
      }
      // A plain TRUNCATE of a table another table points at is refused by Postgres before any trigger runs; either refusal keeps the rows.
      await assert.rejects(t.pool.query(`truncate base.${table}`), (error: { message: string }) => /append_only|referenced in a foreign key/.test(error.message));
      assert.deepEqual(await counts(), before);
    });
  }

  test("TRUNCATE of a parent table cannot reach an append-only table through CASCADE", async () => {
    const before = await counts();
    await assert.rejects(t.pool.query("truncate base.cm__orders cascade"), /append_only/);
    await assert.rejects(t.pool.query("truncate base.cm__variants cascade"), /append_only/);
    assert.deepEqual(await counts(), before);
  });

  test("UPDATE of a protected column is still refused", async () => {
    await assert.rejects(t.pool.query("update base.cm__payment_transactions set amount_minor = amount_minor + 1"), /immutable_column/);
  });

  test("inserting still works: the checkout above wrote every one of these tables through the normal path", async () => {
    assert.ok((await count("cm__payment_transactions")) >= 1);
  });

  test("tenant erasure stays possible, as a deliberate privileged step: the table owner disables the trigger inside one transaction", async () => {
    const client = await t.pool.connect();
    try {
      await client.query("begin");
      await client.query("alter table base.cm__order_discounts disable trigger cm__order_discounts_append_only");
      const { rowCount } = await client.query("delete from base.cm__order_discounts");
      assert.ok(rowCount! > 0);
      await client.query("rollback"); // the test keeps its rows; a real erasure commits and re-enables the trigger first
    } finally {
      client.release();
    }
    await assert.rejects(t.pool.query("delete from base.cm__order_discounts"), /append_only/, "the rollback restored the protection");
  });

  test("append-only guards protect whole tables and individual landed-cost waivers", async () => {
    const { rows } = await t.pool.query(`
      select c.relname as t, tg.tgname as name, pg_get_triggerdef(tg.oid) as def
      from pg_trigger tg join pg_class c on c.oid = tg.tgrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'base' and not tg.tgisinternal and tg.tgname like '%\\_append\\_only' order by c.relname`);
    // The governance receipts (0006), the order edits (0010) and the gift card ledger (0011) carry the same guard; src/governance/contract.test.ts,
    // src/orders/edit.test.ts and src/giftcards/giftcards.test.ts prove it with rows; so does the order risk history (0287, src/orders/risk.test.ts); the store credit entries (0614) carry it too, proved in src/customer/admin-credit.test.ts; and the shipping label ledger (0870, src/db/tenant-rls.test.ts); and the fraud evaluations (0855), proved in src/fraud/p7b.test.ts.
    assert.deepEqual(rows.map((r) => r.t), [...TABLES, "cm__gov_receipts", "cm__order_edits", "cm__gift_card_ledger", "cm__order_risk_assessments", "cm__store_credit_entries", "cm__fraud_evaluations", "cm__landed_cost_operations", "cm__shipping_label_ledger"].sort());
    for (const r of rows) {
      if (r.t === "cm__landed_cost_operations") {
        assert.match(r.def, /BEFORE DELETE OR UPDATE ON base\.cm__landed_cost_operations FOR EACH ROW EXECUTE FUNCTION base\.cm__landed_cost_waive_append_only/);
      } else {
        assert.match(r.def, /BEFORE DELETE (OR UPDATE )?OR TRUNCATE ON base\.cm__\w+ FOR EACH STATEMENT/);
      }
    }
  });
});
