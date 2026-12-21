// The overview, sales reports, CSV export and briefing all show the same CAD 33.79 sale as USD 24.85 in the shop's currency.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { shops } from "../db/schema.ts";
import { ADMIN_TOKEN } from "../orders/test-support.ts";
import { parseCsvRecords } from "../importer/csv.ts";
import { cartIn, marketWorld, pay, startCheckout } from "../markets/test-support.ts";
import type { MarketWorld } from "../markets/test-support.ts";

type Json = Record<string, any>;
let w: MarketWorld;
before(async () => {
  w = await marketWorld("mq7bana");
  await w.db.update(shops).set({ flatShippingMinor: 368n }).where(eq(shops.orgId, w.shop.orgId));
  await w.ok("PUT", `/markets/${w.ca.uuid}/prices`, { prices: [{ variantId: w.shop.A.gid, price: { amount: "28.79", currencyCode: "CAD" } }] });
});
after(async () => { await w.done(); });

const sql = (text: string, args: unknown[] = []) => w.t.pool.query(text, [w.shop.orgId, ...args]);
const get = async (path: string) => (await w.ok("GET", path, undefined)) as Json;
const csv = async (path: string) => {
  const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  assert.equal(res.status, 200);
  return res.text();
};

describe("analytics reconcile with the briefing and the sales report", () => {
  test("a CAD sale and its refund add up the same in the overview, the sales report, the product report, the CSV and the briefing", async () => {
    const cad = await pay(w, (await startCheckout(w, await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 1 }]))).checkout, 961);
    assert.deepEqual([cad.currency, cad.totalMinor, cad.shopCurrency, cad.shopTotalMinor], ["CAD", 3379n, "USD", 2485n]);
    const usd = await pay(w, (await startCheckout(w, await cartIn(w, "US", [{ variant: w.shop.A, quantity: 1 }]))).checkout, 962);
    assert.equal(usd.currency, "USD");
    // The CAD 28.79 item goes back, line by line (the product report counts refunds that name their lines), and CAD 1.36 more by amount.
    const { rows: [line] } = await sql("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [cad.id]);
    assert.equal((await w.admin("POST", `/orders/${cad.number}/refunds`, { amountMinor: 2879, reason: "returned", refundLineItems: [{ lineItemId: line.id, quantity: 1 }] })).status, 201);
    // The engine's refund keeps the amount; the line-level view (refund_lines, as the importer and the lane's truth test write it) is added here.
    await sql("insert into base.cm__refund_lines (org_id, refund_id, order_id, order_line_id, quantity, amount_minor, restock) select $1, id, order_id, $3, 1, 2879, false from base.cm__refunds where org_id = $1 and order_id = $2 on conflict do nothing", [cad.id, line.id]);
    await sql("update base.cm__orders set placed_at = '2026-11-01T12:00:00Z' where org_id = $1 and id = any($2)", [[cad.id, usd.id]]);
    await sql("update base.cm__refunds set created_at = '2026-11-02T12:00:00Z' where org_id = $1 and order_id = $2", [cad.id]);

    const q = "from=2026-11-01&to=2026-11-03&interval=total&timezone=UTC";
    const usdTotal = Number(usd.totalMinor);
    const refundedUsd = Math.round((2879 * 2485) / 3379); // the CAD refund at the order's own rate: USD 21.17
    const expected = 2485 + usdTotal - refundedUsd;

    const briefing = (await get(`/metrics?from=2026-11-01&to=2026-11-03`)).operations as Json;
    const sales = await get(`/reports/sales?${q}`);
    const overview = await get(`/reports/overview?${q}&compare=none`);
    const product = await get(`/reports/sales-by-product?${q}`);

    assert.equal(overview.currency, "USD");
    assert.equal(Number(briefing.revenueMinor), expected, "the briefing");
    assert.equal(sales.totals.total_sales, expected, "the MQ6 sales report");
    assert.equal(sales.reconciliation.reconciles, true);
    assert.equal(overview.metrics.total_sales, expected, "the analytics overview");
    assert.equal(overview.metrics.orders, 2);
    assert.equal(overview.metrics.returns, refundedUsd, "the CAD 28.79 refund is USD 21.17, not 2879");

    // The same figures by the other reports and the CSV: gross, returns and net agree, whichever way they are cut.
    const sot = await get(`/reports/sales-over-time?${q}`);
    assert.equal(sot.totals.net_sales, overview.metrics.net_sales);
    assert.equal(product.totals.net_sales, overview.metrics.net_sales, "sales by product adds up to the overview's net sales");
    assert.equal(product.totals.returns, overview.metrics.returns);
    assert.equal(product.reconciliation.gross_sales_reconcile, true);
    assert.equal(product.reconciliation.discounts_reconcile, true);
    assert.equal(overview.cards.total_sales_over_time.total_sales, expected);
    const top = overview.top_products?.[0] ?? overview.cards?.top_products?.[0];
    if (top) assert.equal(top.net_sales, overview.metrics.net_sales);
    const exported = await csv(`/reports/sales-over-time?${q}&format=csv`);
    assert.ok(exported.includes(((overview.metrics.net_sales) / 100).toFixed(2)), "the CSV carries the same net sales in decimal money");
  });

  test("a refund in a later period is a return in that period: the day of the sale does not change", async () => {
    const day1 = await get(`/reports/overview?from=2026-11-01&to=2026-11-01&interval=total&timezone=UTC&compare=none`);
    const day2 = await get(`/reports/overview?from=2026-11-02&to=2026-11-02&interval=total&timezone=UTC&compare=none`);
    assert.equal(day1.metrics.returns, 0);
    assert.equal(day2.metrics.returns, Math.round((2879 * 2485) / 3379));
    assert.equal(day2.metrics.orders, 0);
  });

  test("two CAD one-cent refunds share one USD cent across days and views", async () => {
    const order = await pay(w, (await startCheckout(w, await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 1 }]))).checkout, 963);
    assert.deepEqual([order.currency, order.totalMinor, order.shopCurrency, order.shopTotalMinor], ["CAD", 3379n, "USD", 2485n]);
    for (const day of ["2026-11-04", "2026-11-05"]) {
      const response = await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 1, reason: "other" });
      assert.equal(response.status, 201, JSON.stringify(response.json));
      await sql("update base.cm__refunds set created_at = $3 where org_id = $1 and stripe_refund_id = $2", [response.json.refund.id, `${day}T12:00:00Z`]);
    }

    for (const [day, nextDay, expected] of [["2026-11-04", "2026-11-05", 1], ["2026-11-05", "2026-11-06", 0]] as const) {
      const q = `from=${day}&to=${day}&interval=total&timezone=UTC`;
      const overview = await get(`/reports/overview?${q}&compare=none`);
      const sales = await get(`/reports/sales?${q}`);
      const { records } = parseCsvRecords(await csv(`/reports/sales?format=csv&${q}`));
      const briefing = (await get(`/metrics?from=${day}&to=${nextDay}`)).operations;

      assert.equal(overview.metrics.returns, expected);
      assert.equal(sales.totals.returns, expected);
      assert.equal(records[0].returns, (expected / 100).toFixed(2));
      assert.equal(briefing.refunds, 1);
      assert.equal(briefing.refundedMinor, String(expected));
      assert.equal(briefing.revenueMinor, String(-expected));
    }
  });

  test("a CAD sale with a gift card line and a discount code: the briefing, the reports and the discount row leave the card out alike", async () => {
    // Variant B becomes a gift card product of its own (CAD 15.00 in the Canada market); A stays an ordinary item.
    await sql("insert into base.cm__products (org_id, id, legacy_id, handle, title, is_gift_card) values ($1, gen_random_uuid(), 9301, 'gift-card', 'Gift Card', true)");
    await sql("update base.cm__variants set product_id = (select id from base.cm__products where org_id = $1 and handle = 'gift-card') where org_id = $1 and id = $2", [w.shop.B.id]);
    const order = await pay(w, (await startCheckout(w, await cartIn(w, "CA", [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], ["SAVE10"]))).checkout, 964);
    assert.equal(order.currency, "CAD");
    const { rows: lines } = await sql("select discount_minor::int d from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3", [order.id, w.shop.B.id]);
    assert.equal(lines[0].d, 0, "a code never lowers a gift card's price");
    // An order placed before that rule carries part of the code on the card line; the reports must still leave that part out with the card.
    const planter = await w.t.pool.connect();
    try {
      // The line's money columns are immutable, so the older shape is planted with triggers off, on this connection only.
      await planter.query("set session_replication_role = replica");
      await planter.query(
        "update base.cm__order_lines set discount_minor = discount_minor + (case when variant_id = $3 then 100 else -100 end) where org_id = $1 and order_id = $2",
        [w.shop.orgId, order.id, w.shop.B.id]);
    } finally {
      await planter.query("set session_replication_role = origin");
      planter.release();
    }
    await sql("update base.cm__orders set placed_at = '2026-11-10T12:00:00Z' where org_id = $1 and id = $2", [order.id]);

    const q = "from=2026-11-10&to=2026-11-10&interval=total&timezone=UTC";
    const briefing = (await get(`/metrics?from=2026-11-10&to=2026-11-11`)).operations as Json;
    const sales = await get(`/reports/sales-over-time?${q}`);
    const overview = await get(`/reports/overview?${q}&compare=none`);
    const product = await get(`/reports/sales-by-product?${q}`);
    const byDiscount = await get(`/reports/sales-by-discount?${q}`);

    assert.equal(sales.reconciliation.reconciles, true);
    assert.ok(sales.totals.gross_sales < Number(order.shopSubtotalMinor), "the gift card line is out of gross sales");
    assert.equal(Number(briefing.revenueMinor), sales.totals.total_sales, "the briefing equals the reports' total sales");
    assert.equal(overview.metrics.total_sales, sales.totals.total_sales);
    assert.equal(product.totals.gross_sales, sales.totals.gross_sales);
    assert.equal(product.totals.discounts, sales.totals.discounts);
    assert.equal(byDiscount.rows.length, 1);
    const { code, title, kind, method, discount_id, ...row } = byDiscount.rows[0];
    assert.equal(code, "SAVE10");
    assert.deepEqual(row, byDiscount.totals, "the code's row equals the totals");
    assert.equal(byDiscount.totals.discounts, sales.totals.discounts);
    assert.equal(byDiscount.reconciliation.rows_reconcile, true);
  });
});
