// db/0858 (TAX-02, docs/payments-wave3-routing-tax-inclusive-adr.md §2.4): every statement reruns cleanly, also after a run that stopped part
// way, and taxes_included never changes once a checkout, an order or a subscription contract holds it, while an update that leaves it alone goes through.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { checkouts, draftOrders, orders, shops, subscriptionContracts } from "./schema.ts";
import { isNoTransaction, splitStatements } from "./migration-sql.ts";
import { testDatabase } from "../checkout/test-support.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";

const FILE = readFileSync(new URL("../../db/0858_tax_inclusive_pricing.sql", import.meta.url), "utf8");

describe("db/0858 tax-inclusive pricing", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("ddl0858"); });
  after(async () => { await t.drop(); });

  const triggers = async () => (await t.pool.query(`select tgrelid::regclass::text as rel, tgname from pg_trigger where tgname like '%taxes_included_immutable' order by tgname`)).rows;

  test("runs one statement at a time, and a second run, or a run after one that stopped part way, changes nothing", async () => {
    assert.ok(isNoTransaction(FILE));
    const statements = splitStatements(FILE);
    assert.equal(statements.length, 8);
    const before = await triggers();
    const client = await t.pool.connect();
    try {
      for (const sql of statements.slice(0, 4)) await client.query(sql);
      for (const sql of statements) await client.query(sql);
      for (const sql of statements) await client.query(sql);
      assert.equal((await client.query("show lock_timeout")).rows[0].lock_timeout, "0", "the file resets the lock timeout it set");
    } finally { client.release(); }
    assert.deepEqual(await triggers(), before);
    assert.deepEqual(before, [
      { rel: "base.cm__checkouts", tgname: "cm__checkouts_taxes_included_immutable" },
      { rel: "base.cm__orders", tgname: "cm__orders_taxes_included_immutable" },
      { rel: "base.cm__subscription_contracts", tgname: "cm__subscription_contracts_taxes_included_immutable" },
    ]);
    const { rows } = await t.pool.query(`select table_name, column_name, data_type, is_nullable, column_default from information_schema.columns
      where table_schema = 'base' and column_name in ('prices_include_tax', 'taxes_included') and table_name in ('cm__shops', 'cm__draft_orders', 'cm__subscription_contracts') order by table_name`);
    assert.deepEqual(rows, [
      { table_name: "cm__draft_orders", column_name: "taxes_included", data_type: "boolean", is_nullable: "NO", column_default: "false" },
      { table_name: "cm__shops", column_name: "prices_include_tax", data_type: "boolean", is_nullable: "NO", column_default: "false" },
      { table_name: "cm__subscription_contracts", column_name: "taxes_included", data_type: "boolean", is_nullable: "NO", column_default: "false" },
    ]);
  });
});

describe("taxes_included never changes after insert", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("ddl0858imm"); });
  after(async () => { await w.done(); });

  const refused = async (run: () => Promise<unknown>, table: string) => {
    await assert.rejects(run(), (error: Error & { cause?: { code?: string; message?: string } }) => {
      assert.equal(error.cause?.code, "23514");
      assert.equal(error.cause?.message, `immutable_column: ${table}.taxes_included`);
      return true;
    });
  };

  test("a checkout, its order and a subscription contract refuse a change, and take an update that leaves it as it is", async () => {
    await w.db.update(shops).set({ pricesIncludeTax: true }).where(eq(shops.orgId, w.shop.orgId));
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    assert.equal(order.taxesIncluded, true);
    const checkout = eq(checkouts.id, order.checkoutId!);
    await refused(() => w.db.update(checkouts).set({ taxesIncluded: false }).where(checkout), "cm__checkouts");
    await refused(() => w.db.update(orders).set({ taxesIncluded: false }).where(eq(orders.id, order.id)), "cm__orders");
    assert.equal((await w.db.update(checkouts).set({ taxesIncluded: true, note: "kept" }).where(checkout).returning()).length, 1);
    assert.equal((await w.db.update(orders).set({ taxesIncluded: true, note: "kept" }).where(eq(orders.id, order.id)).returning()).length, 1);

    const [{ id }] = await w.db.insert(subscriptionContracts).values({
      orgId: w.shop.orgId, id: randomUUIDv7(), legacyId: 990001n, customerId: order.customerId!, status: "cancelled", cancelledAt: new Date(), currency: "CAD", stripeSubscriptionId: "sub_ddl0858",
      billingInterval: "MONTH", billingIntervalCount: 1, deliveryInterval: "MONTH", deliveryIntervalCount: 1, lines: [], nextBillingAt: new Date(Date.now() + 30 * 86_400_000),
    }).returning({ id: subscriptionContracts.id });
    await refused(() => w.db.update(subscriptionContracts).set({ taxesIncluded: true }).where(eq(subscriptionContracts.id, id)), "cm__subscription_contracts");
    assert.equal((await w.db.update(subscriptionContracts).set({ taxesIncluded: false, note: "kept" }).where(eq(subscriptionContracts.id, id)).returning()).length, 1);

    const [draft] = await w.db.select({ taxesIncluded: draftOrders.taxesIncluded }).from(draftOrders).limit(1);
    assert.ok(draft === undefined || draft.taxesIncluded === false, "drafts are snapshotted when P8B.2 prices them; the column defaults to false");
  });
});
