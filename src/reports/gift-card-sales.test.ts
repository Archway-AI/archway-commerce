// A gift card sold is a liability, not a sale: Shopify leaves it out of every sales report until it is redeemed
// (help.shopify.com/manual/reports-and-analytics/shopify-reports/report-types/order-sales: "Gift card sales amounts aren't included in other sales reports.").
// A card sold below face value would make a gift card discount, which stays out too; the engine no longer sells one below face value (crates/pricing:
// no discount applies to a gift card line, as on Shopify), so here a code on a gift card order discounts the mug only. Each case is one paid order on its own day, with a 25.00 gift card,
// a 10.00 mug and the flat 5.00 shipping; the expected numbers are worked out from those prices.
//   #1001 12-01  gift card + mug                                  40.00
//   #1002 12-02  gift card + mug with SAVE10 (10%): 1.00 off the mug, nothing off the gift card line   39.00
//   #1003 12-04  gift card + mug; the gift card line is refunded (25.00, with a refund line) on 12-05
//   #1004 12-07  a gift card alone                                30.00
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { world } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { setLogSink } from "../ops/log.ts";

describe("reports leave gift card sales out", () => {
  let w: World;
  let restoreLog: () => void;
  const get = async (path: string) => {
    const res = await w.api("GET", `/reports/${path}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const briefing = async (from: string, to: string) => {
    const res = await w.api("GET", `/metrics?from=${from}&to=${to}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return Number(res.body.operations.revenueMinor);
  };
  const sql = (text: string, args: unknown[] = []) => w.t.pool.query(text, [w.shop.orgId, ...args]);
  const titles = (rows: { product_title: string; gross_sales: number; net_sales: number }[]) => rows.map((r) => [r.product_title, r.gross_sales, r.net_sales]);

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("rgc");
    const mug = (await w.product("Mug", "mug", { priceMinor: 1000, stock: 50 })).variants[0];
    const card = (await w.product("Gift Card", "gift-card", { priceMinor: 2500, stock: 50 })).variants[0];
    await sql("update base.cm__products set is_gift_card = true where org_id = $1 and handle = 'gift-card'");
    const both = [{ gid: card.gid, quantity: 1 }, { gid: mug.gid, quantity: 1 }];
    await w.pay(await w.buy(both, "a@example.com"));
    await w.pay(await w.buy(both, "b@example.com", ["SAVE10"]));
    await w.pay(await w.buy(both, "c@example.com"));
    await w.pay(await w.buy([{ gid: card.gid, quantity: 1 }], "d@example.com"));
    for (const [number, at] of [[1001, "2026-12-01"], [1002, "2026-12-02"], [1003, "2026-12-04"], [1004, "2026-12-07"]]) {
      await sql("update base.cm__orders set placed_at = $3 where org_id = $1 and number = $2", [number, `${at}T12:00:00Z`]);
    }
    // #1003: the gift card line goes back, line by line, the next day.
    const { rows: [o] } = await sql("select o.id, l.id as line from base.cm__orders o join base.cm__order_lines l on l.org_id = o.org_id and l.order_id = o.id where o.org_id = $1 and o.number = 1003 and l.product_title = 'Gift Card'");
    await sql("insert into base.cm__refunds (org_id, id, order_id, amount_minor, status, created_at) values ($1, gen_random_uuid(), $2, 2500, 'succeeded', '2026-12-05T12:00:00Z')", [o.id]);
    await sql("insert into base.cm__refund_lines (org_id, refund_id, order_id, order_line_id, quantity, amount_minor) select $1, id, order_id, $3, 1, 2500 from base.cm__refunds where org_id = $1 and order_id = $2", [o.id, o.line]);
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  test("the seed orders are what the hand calculation assumes", async () => {
    const { rows } = await sql("select number, subtotal_minor::int s, discount_minor::int d, shipping_minor::int sh, tax_minor::int tx, total_minor::int t from base.cm__orders where org_id = $1 order by number");
    assert.deepEqual(rows.map((o) => [o.number, o.s, o.d, o.sh, o.tx, o.t]), [[1001, 3500, 0, 500, 0, 4000], [1002, 3500, 100, 500, 0, 3900], [1003, 3500, 0, 500, 0, 4000], [1004, 2500, 0, 500, 0, 3000]]);
    const { rows: lines } = await sql("select l.product_title, l.discount_minor::int d from base.cm__order_lines l join base.cm__orders o on o.org_id = l.org_id and o.id = l.order_id where l.org_id = $1 and o.number = 1002 order by l.product_title");
    assert.deepEqual(lines.map((l) => [l.product_title, l.d]), [["Gift Card", 0], ["Mug", 100]]);
  });

  test("sales over time: gross, net and total sales leave the gift card line out and still reconcile", async () => {
    const report = await get("sales-over-time?from=2026-12-01&to=2026-12-01");
    assert.deepEqual(report.totals, { orders: 1, units_sold: 1, gross_sales: 1000, discounts: 0, returns: 0, net_sales: 1000, shipping: 500, taxes: 0, total_sales: 1500 });
    assert.equal(report.reconciliation.reconciles, true, JSON.stringify(report.reconciliation));
  });

  test("sales by product and by channel leave it out too", async () => {
    const byProduct = await get("sales-by-product?from=2026-12-01&to=2026-12-01");
    assert.deepEqual(titles(byProduct.rows), [["Mug", 1000, 1000]]);
    assert.equal(byProduct.reconciliation.gross_sales_reconcile, true);
    const byChannel = await get("sales-by-channel?from=2026-12-01&to=2026-12-01");
    assert.equal(byChannel.totals.gross_sales, 1000);
    assert.equal(byChannel.totals.total_sales, 1500);
    assert.equal(byChannel.reconciliation.reconciles, true);
  });

  test("a discount code on a gift card order: its row equals the totals, without the gift card's share of the discount", async () => {
    const q = "from=2026-12-02&to=2026-12-02";
    const expected = { orders: 1, units_sold: 1, gross_sales: 1000, discounts: 100, returns: 0, net_sales: 900, shipping: 500, taxes: 0, total_sales: 1400 };
    const byDiscount = await get(`sales-by-discount?${q}`);
    assert.equal(byDiscount.rows.length, 1);
    const { code, title, kind, method, discount_id, ...row } = byDiscount.rows[0];
    assert.equal(code, "SAVE10");
    assert.deepEqual(row, expected);
    assert.deepEqual(byDiscount.totals, expected);
    assert.equal(byDiscount.reconciliation.discounts_reconcile, true);
    assert.equal(byDiscount.reconciliation.rows_reconcile, true);
    const overall = await get(`sales-over-time?${q}`);
    assert.deepEqual(overall.totals, expected);
    assert.equal(overall.reconciliation.reconciles, true);
    assert.equal(await briefing("2026-12-02", "2026-12-03"), 1400, "the briefing equals total sales");
  });

  test("a refunded gift card line is no return: the mug's sale stands and nothing goes negative", async () => {
    const both = await get("sales-over-time?from=2026-12-04&to=2026-12-05");
    assert.deepEqual(both.totals, { orders: 1, units_sold: 1, gross_sales: 1000, discounts: 0, returns: 0, net_sales: 1000, shipping: 500, taxes: 0, total_sales: 1500 });
    assert.equal(both.reconciliation.reconciles, true, JSON.stringify(both.reconciliation));
    const refundDay = await get("sales-over-time?from=2026-12-05&to=2026-12-05");
    assert.deepEqual([refundDay.totals.units_sold, refundDay.totals.returns, refundDay.totals.total_sales], [0, 0, 0]);
    assert.equal(refundDay.reconciliation.reconciles, true);
    const byProduct = await get("sales-by-product?from=2026-12-04&to=2026-12-05");
    assert.deepEqual(titles(byProduct.rows), [["Mug", 1000, 1000]]);
    assert.equal(byProduct.reconciliation.unattributed_returns, 0);
    assert.equal(await briefing("2026-12-04", "2026-12-06"), 1500, "the briefing equals total sales");
  });

  test("a gift-card-only order: no sale, no product row, and every reconcile flag holds", async () => {
    const q = "from=2026-12-07&to=2026-12-07";
    const overall = await get(`sales-over-time?${q}`);
    assert.deepEqual(overall.totals, { orders: 1, units_sold: 0, gross_sales: 0, discounts: 0, returns: 0, net_sales: 0, shipping: 500, taxes: 0, total_sales: 500 });
    assert.equal(overall.reconciliation.reconciles, true);
    const byProduct = await get(`sales-by-product?${q}`);
    assert.deepEqual(byProduct.rows, []);
    assert.equal(byProduct.reconciliation.gross_sales_reconcile, true);
    assert.equal(byProduct.reconciliation.discounts_reconcile, true);
    const byDiscount = await get(`sales-by-discount?${q}`);
    assert.deepEqual(byDiscount.rows, []);
    assert.equal(byDiscount.reconciliation.discounts_reconcile, true);
    assert.equal(byDiscount.reconciliation.rows_reconcile, true);
    assert.equal((await get(`sales-by-channel?${q}`)).reconciliation.reconciles, true);
    assert.equal((await get(`average-order-value?${q}`)).totals.orders, 1);
    assert.equal(await briefing("2026-12-07", "2026-12-08"), 500, "the briefing equals total sales");
  });
});
