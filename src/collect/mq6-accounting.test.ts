// MQ6 merge of lanes MKT, IMP, D2 and ORD: one accounting fixture read four ways. A CAD 33.79 sale in the Canada market (USD 24.85 of shop
// money) with a CAD 1.36 refund is USD 23.85 in the operations briefing (D2), the sales report (MKT/GAP), the customer list and the customer
// export (IMP). Then an order edit that collects money after the sale (ORD) counts in the briefing when it is paid, and its refund comes off.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { parseCsvRecords } from "../importer/csv.ts";
import { orders, shops } from "../db/schema.ts";
import { ADMIN_TOKEN } from "../orders/test-support.ts";
import { cartIn, marketWorld, pay, startCheckout } from "../markets/test-support.ts";
import type { MarketWorld } from "../markets/test-support.ts";

type Json = Record<string, any>;
let w: MarketWorld;
before(async () => {
  w = await marketWorld("mq6acct");
  // USD 3.68 of flat shipping is CAD 5.00 at 1.36; variant A sells for a fixed CAD 28.79 in Canada. Together: CAD 33.79.
  await w.db.update(shops).set({ flatShippingMinor: 368n }).where(eq(shops.orgId, w.shop.orgId));
  await w.ok("PUT", `/markets/${w.ca.uuid}/prices`, { prices: [{ variantId: w.shop.A.gid, price: { amount: "28.79", currencyCode: "CAD" } }] });
});
after(async () => { await w.done(); });

const sql = (text: string, args: unknown[] = []) => w.t.pool.query(text, [w.shop.orgId, ...args]);
const briefing = async (from: string, to: string) => {
  const { currency, orders: placed, revenueMinor, refunds, refundedMinor } = (await w.ok("GET", `/metrics?from=${from}&to=${to}`, undefined)).operations as Json;
  return { currency, orders: placed, revenueMinor, refunds, refundedMinor };
};
const salesReport = async (from: string, to: string) => {
  const r = await w.ok("GET", `/reports/sales?from=${from}&to=${to}&interval=total&timezone=UTC`, undefined) as Json;
  return { currency: r.currency, total_sales: r.totals.total_sales, reconciles: r.reconciliation.reconciles };
};
const exported = async () => {
  const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/customers/export.csv`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  assert.equal(res.status, 200);
  return parseCsvRecords(await res.text()).records;
};

describe("MQ6 MKT x IMP x D2 x ORD: one sale, read by the briefing, the reports and the customer export", () => {
  test("a CAD 33.79 sale with a CAD 1.36 refund is USD 23.85 everywhere", async () => {
    const order = await pay(w, (await startCheckout(w, await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 1 }]))).checkout, 801);
    assert.deepEqual([order.currency, order.totalMinor, order.shopCurrency, order.shopTotalMinor], ["CAD", 3379n, "USD", 2485n]);
    assert.equal((await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 136, reason: "dented" })).status, 201);
    await sql("update base.cm__orders set placed_at = '2026-11-01T12:00:00Z' where org_id = $1 and id = $2", [order.id]);
    await sql("update base.cm__refunds set created_at = '2026-11-02T12:00:00Z' where org_id = $1 and order_id = $2", [order.id]);

    // The briefing (D2): the sale on its day, the refund on its day, both in frozen shop money.
    assert.deepEqual(await briefing("2026-11-01", "2026-11-02"), { currency: "USD", orders: 1, revenueMinor: "2485", refunds: 0, refundedMinor: "0" });
    assert.deepEqual(await briefing("2026-11-02", "2026-11-03"), { currency: "USD", orders: 0, revenueMinor: "-100", refunds: 1, refundedMinor: "100" });
    assert.deepEqual(await briefing("2026-11-01", "2026-11-03"), { currency: "USD", orders: 1, revenueMinor: "2385", refunds: 1, refundedMinor: "100" });
    // The sales report (MKT's shop-money allocation): the same net, and it reconciles with the order ledger.
    assert.deepEqual(await salesReport("2026-11-01", "2026-11-02"), { currency: "USD", total_sales: 2385, reconciles: true });
    // The customer list and the customer export (IMP): what the customer spent, net of the refund, in shop money.
    const [{ customerId }] = await w.db.select({ customerId: orders.customerId }).from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    const listed = (await w.ok("GET", "/customers?includeStats=true", undefined)).customers.find((c: Json) => c.id === customerId);
    assert.equal(listed.totalSpentMinor, "2385");
    const row = (await exported()).find((r) => r.Email === "ada@example.com");
    assert.equal(row?.["Total Spent"], "23.85");
  });

  test("an order edit's payment counts in the briefing when it is collected, and its refund comes off", async () => {
    const order = await pay(w, (await startCheckout(w, await cartIn(w, "US", [{ variant: w.shop.A, quantity: 1 }]))).checkout, 802);
    assert.equal(order.currency, "USD");
    const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "ann" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.B.gid, quantity: 1 }, 201);
    const done = await w.ok("POST", `/edit-sessions/${s.id}/commit`, { collectBalance: "payment_link" }, 201);
    const owed = Number(done.balance.amountMinor);
    assert.equal(owed, 1000);
    const [linkId, link] = [...w.stripe.sessions.entries()].find(([, v]) => (v.params.metadata as Json | undefined)?.order_edit_id === done.orderEdit.id)!;
    const paid = stripeEvent("checkout.session.completed", { id: linkId, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid", status: "complete", amount_total: owed, currency: "usd", payment_intent: "pi_mq6_acct_edit" });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    assert.equal((await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 400, reason: "B scuffed" })).status, 201);
    await sql("update base.cm__orders set placed_at = '2026-11-10T12:00:00Z' where org_id = $1 and id = $2", [order.id]);
    await sql("update base.cm__order_edits set paid_at = '2026-11-11T12:00:00Z' where org_id = $1 and order_id = $2", [order.id]);
    await sql("update base.cm__refunds set created_at = '2026-11-12T12:00:00Z' where org_id = $1 and order_id = $2", [order.id]);
    const [fresh] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.deepEqual([fresh.totalMinor, fresh.capturedMinor, fresh.refundedMinor], [order.totalMinor, order.totalMinor + 1000n, 400n]);

    const placedTotal = Number(order.totalMinor).toString();
    assert.deepEqual(await briefing("2026-11-10", "2026-11-11"), { currency: "USD", orders: 1, revenueMinor: placedTotal, refunds: 0, refundedMinor: "0" });
    assert.deepEqual(await briefing("2026-11-11", "2026-11-12"), { currency: "USD", orders: 0, revenueMinor: "1000", refunds: 0, refundedMinor: "0" });
    assert.deepEqual(await briefing("2026-11-12", "2026-11-13"), { currency: "USD", orders: 0, revenueMinor: "-400", refunds: 1, refundedMinor: "400" });
    // Over the three days, the briefing's revenue is what was captured less what was refunded.
    assert.equal((await briefing("2026-11-10", "2026-11-13")).revenueMinor, String(fresh.capturedMinor - fresh.refundedMinor));
    // The sales report counts the added line as sold, and its order ledger now counts what the edit added, so the two still agree.
    assert.deepEqual(await salesReport("2026-11-10", "2026-11-12"), { currency: "USD", total_sales: Number(fresh.capturedMinor - fresh.refundedMinor), reconciles: true });
    assert.deepEqual(await w.violations(), []);
  });

  test("an edit of a CAD market order counts at the order's own rate in the briefing and the sales report, and so does its refund", async () => {
    const order = await pay(w, (await startCheckout(w, await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 1 }]))).checkout, 803);
    assert.deepEqual([order.currency, order.totalMinor, order.shopTotalMinor], ["CAD", 3379n, 2485n]);
    const s = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "ann" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.B.gid, quantity: 1 }, 201);
    const done = await w.ok("POST", `/edit-sessions/${s.id}/commit`, { collectBalance: "payment_link" }, 201);
    const owed = Number(done.balance.amountMinor);
    const [linkId, link] = [...w.stripe.sessions.entries()].find(([, v]) => (v.params.metadata as Json | undefined)?.order_edit_id === done.orderEdit.id)!;
    const paid = stripeEvent("checkout.session.completed", { id: linkId, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid", status: "complete", amount_total: owed, currency: "cad", payment_intent: "pi_mq6_acct_market_edit" });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    await sql("update base.cm__orders set placed_at = '2026-11-20T12:00:00Z' where org_id = $1 and id = $2", [order.id]);
    await sql("update base.cm__order_edits set paid_at = '2026-11-20T13:00:00Z' where org_id = $1 and order_id = $2", [order.id]);

    // The edit's CAD is shop money at the order's frozen rate (USD 24.85 for CAD 33.79), the same in both reads.
    const usd = (cad: number) => Math.round((cad * 2485) / 3379);
    assert.equal((await briefing("2026-11-20", "2026-11-21")).revenueMinor, String(2485 + usd(owed)));
    assert.deepEqual(await salesReport("2026-11-20", "2026-11-20"), { currency: "USD", total_sales: 2485 + usd(owed), reconciles: true });

    // Refunding what the edit added takes the same shop money off both.
    assert.equal((await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: owed, reason: "B returned" })).status, 201);
    await sql("update base.cm__refunds set created_at = '2026-11-21T12:00:00Z' where org_id = $1 and order_id = $2", [order.id]);
    assert.equal((await briefing("2026-11-20", "2026-11-22")).revenueMinor, "2485");
    assert.deepEqual(await salesReport("2026-11-20", "2026-11-21"), { currency: "USD", total_sales: 2485, reconciles: true });
    assert.deepEqual(await w.violations(), []);
  });

  test("a manual order's edit settled by mark-as-paid counts in the briefing when it is paid, as the sales report counts it", async () => {
    const { draftOrder } = await w.ok("POST", "/draft-orders", { email: "manual.buyer@example.test", lines: [{ title: "Special order", quantity: 1, priceMinor: 1950 }] }, 201);
    const { order } = await w.ok("POST", `/draft-orders/${draftOrder.id}/complete`, { expectedVersion: draftOrder.version, paymentPending: true }, 201);
    await w.ok("POST", `/orders/${order.number}/edits`, { by: "owner", changes: [{ op: "add", variantId: w.shop.B.id, quantity: 1 }] }, 201);
    const paid = await w.ok("POST", `/orders/${order.number}/mark-as-paid`, { id: order.id });
    const charged = Number(paid.transaction.amountMinor);
    assert.equal(charged, 1950 + 1000);
    await sql("update base.cm__orders set placed_at = '2026-11-25T12:00:00Z' where org_id = $1 and id = $2", [order.id]);
    // The payment keeps its own time (cm__payment_transactions.created_at never changes): today, after the order's day.
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

    // Placed at its total on the 25th; the edit's share comes in with the payment, today.
    assert.equal((await briefing("2026-11-25", "2026-11-26")).revenueMinor, "1950");
    assert.equal((await briefing("2026-11-26", tomorrow)).revenueMinor, "1000");
    // Over both the briefing has what was collected, which is what the sales report counts for the order's day.
    assert.equal((await briefing("2026-11-25", tomorrow)).revenueMinor, String(charged));
    assert.deepEqual(await salesReport("2026-11-25", "2026-11-25"), { currency: "USD", total_sales: charged, reconciles: true });
    assert.deepEqual(await w.violations(), []);
  });
});
