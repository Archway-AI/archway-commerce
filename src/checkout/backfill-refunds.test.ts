// The one-off repair that gives refund transactions their cm__refunds rows.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { orders, paymentTransactions, refunds } from "../db/schema.ts";
import { backfillRefundRecords } from "./backfill-refunds.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testApp, testDatabase } from "./test-support.ts";

describe("backfill of refund records", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("ckb"); });
  after(async () => { await t.drop(); });

  /** An order refunded in two parts, the way it was before refund rows existed: transactions and the running total, no cm__refunds rows. */
  async function legacyRefundedOrder() {
    const shop = await seedShop(t.db, { stockA: 3 });
    const stripe = new FakeStripe();
    const app = testApp(t.db, fakeDeps(stripe));
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) })));
    const [placed] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    const order = { ...placed, refundedMinor: 1000n };
    for (const [id, amount] of [["total:ch_1:400", 400n], ["re_real", 600n]] as const) {
      await t.db.insert(paymentTransactions).values({
        orgId: shop.orgId, id: randomUUIDv7(), orderId: order.id, kind: "refund", status: "succeeded", amountMinor: amount, currency: order.currency, stripeObjectId: id, providerEventId: `evt_${id}`,
      });
    }
    await t.db.update(orders).set({ refundedMinor: 1000n, financialStatus: "partially_refunded" }).where(eq(orders.id, order.id));
    return { shop, order };
  }

  test("a dry run lists the missing rows and writes nothing; --apply writes them once, linked by the transaction's Stripe id", async () => {
    const { shop, order } = await legacyRefundedOrder();
    const dry = await backfillRefundRecords(t.db, { apply: false });
    assert.deepEqual(dry.missing.filter((m) => m.orderId === order.id).map((m) => [m.stripeRefundId, m.amountMinor]).sort(), [["re_real", 600n], ["total:ch_1:400", 400n]]);
    assert.equal(dry.written, 0);
    assert.deepEqual(await t.db.select().from(refunds).where(eq(refunds.orgId, shop.orgId)), []);

    const applied = await backfillRefundRecords(t.db, { apply: true });
    assert.equal(applied.written, applied.missing.length);
    const rows = await t.db.select().from(refunds).where(eq(refunds.orgId, shop.orgId));
    assert.deepEqual(rows.map((r) => [r.orderId, r.stripeRefundId, r.amountMinor, r.status]).sort(), [[order.id, "re_real", 600n, "succeeded"], [order.id, "total:ch_1:400", 400n, "succeeded"]]);
    assert.equal(rows.reduce((sum, r) => sum + r.amountMinor, 0n), order.refundedMinor);
    // db/0517: a historic refund has no write_seq (null counts as the lowest), not the column default's next number, which would sort it after an order edit made later.
    assert.deepEqual(rows.map((r) => r.writeSeq), [null, null]);

    const again = await backfillRefundRecords(t.db, { apply: true });
    assert.deepEqual([again.missing.length, again.written], [0, 0]);
  });

  test("a refund transaction that already has its row is left alone", async () => {
    const stripe = new FakeStripe();
    const shop = await seedShop(t.db, { stockA: 3 });
    const app = testApp(t.db, fakeDeps(stripe));
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor), paymentIntent: "pi_done" })));
    stripe.refundsByCharge.set("ch_done", [{ id: "re_done", amount: 300 }]);
    await deliver(app, shop.orgId, stripeEvent("charge.refunded", { id: "ch_done", object: "charge", amount_refunded: 300, currency: "cad", payment_intent: "pi_done", metadata: { org_id: shop.orgId } }));
    const before = await t.db.select().from(refunds).where(eq(refunds.orgId, shop.orgId));
    assert.deepEqual(before.map((r) => r.stripeRefundId), ["re_done"]);
    const result = await backfillRefundRecords(t.db, { apply: true });
    assert.equal(result.missing.filter((m) => m.orgId === shop.orgId).length, 0);
    assert.equal((await t.db.select().from(refunds).where(eq(refunds.orgId, shop.orgId))).length, 1);
  });

  // TAXREC15 item 3 (Codex TAXREV13 P1): the writer before refund records booked each partial refund of a charge as a transaction named by the
  // charge (two CAD 1 refunds: two transactions, one Stripe id). cm__refunds holds one row per Stripe id (unique org_id, stripe_refund_id) and has
  // no column that names its transaction, so one id cannot give each transaction its row: the old backfill wrote one CAD 1 row and the order read
  // CAD 1 of credit. The backfill now writes no row for such a charge, names it, and the list counts every transaction left without a row.
  test("two archived refunds on one charge: no row that undercounts them; the charge is named; a charge one old run half-backfilled too", async () => {
    const stripe = new FakeStripe();
    const shop = await seedShop(t.db, { stockA: 3 });
    const app = testApp(t.db, fakeDeps(stripe));
    const c = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }]);
    await deliver(app, shop.orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: c.checkout.id, orgId: shop.orgId, sessionId: c.sessionId, amountTotal: Number(c.checkout.totalMinor) })));
    const [order] = await t.db.select().from(orders).where(eq(orders.orgId, shop.orgId));
    for (const event of ["evt_same_1", "evt_same_2"]) {
      await t.db.insert(paymentTransactions).values({ orgId: shop.orgId, id: randomUUIDv7(), orderId: order.id, kind: "refund", status: "succeeded", amountMinor: 100n,
        currency: order.currency, stripeObjectId: "ch_same", providerEventId: event });
    }
    await t.db.update(orders).set({ refundedMinor: 200n, financialStatus: "partially_refunded" }).where(eq(orders.id, order.id));
    const pending = async () => Number((await t.pool.query(readFileSync(new URL("../../scripts/sql/refund-backfill-pending.sql", import.meta.url), "utf8"))).rows[0].pending);
    const before = await pending();

    const applied = await backfillRefundRecords(t.db, { apply: true });
    assert.deepEqual(applied.shared.filter((x) => x.orgId === shop.orgId), [{ orgId: shop.orgId, orderId: order.id, stripeObjectId: "ch_same", transactions: 2 }]);
    assert.deepEqual(applied.missing.filter((m) => m.orgId === shop.orgId), []);
    assert.deepEqual(await t.db.select().from(refunds).where(eq(refunds.orgId, shop.orgId)), []);
    assert.equal(await pending(), before);

    // The state the old backfill left: one CAD 1 row for the two transactions. Named again; nothing written; the list still counts one.
    await t.db.insert(refunds).values({ orgId: shop.orgId, id: randomUUIDv7(), orderId: order.id, amountMinor: 100n, reason: null, stripeRefundId: "ch_same", status: "succeeded", writeSeq: null });
    const half = await backfillRefundRecords(t.db, { apply: true });
    assert.deepEqual(half.shared.filter((x) => x.orgId === shop.orgId).map((x) => x.orderId), [order.id]);
    assert.equal((await t.db.select().from(refunds).where(eq(refunds.orgId, shop.orgId))).length, 1);
    assert.equal(await pending(), before - 1);
  });
});
