// Reports v1 against hand-checked totals. Four real orders go through cart and checkout (fake Stripe), one is refunded by a signed Stripe event and
// one is cancelled; their dates are then set so each bucket can be added up by hand. The expected numbers below are worked out from the prices,
// quantities, the SAVE10 code and the flat 5.00 shipping, not read back from the reports.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { world } from "../bundles/test-support.ts";
import type { World } from "../bundles/test-support.ts";
import { setLogSink } from "../ops/log.ts";

describe("reports", () => {
  let w: World;
  let restoreLog: () => void;
  let mug: Awaited<ReturnType<World["product"]>>;
  let tee: Awaited<ReturnType<World["product"]>>;
  const get = async (path: string) => {
    const res = await w.api("GET", `/reports/${path}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body;
  };
  const dated = (orderNumber: number, at: string) => w.t.pool.query("update base.cm__orders set placed_at = $3 where org_id = $1 and number = $2", [w.shop.orgId, orderNumber, at]);

  before(async () => {
    restoreLog = setLogSink(() => {});
    w = await world("rpt");
    mug = await w.product("Mug", "mug", { priceMinor: 1000, stock: 50 });
    tee = await w.product("Shirt", "shirt", { priceMinor: 2000, stock: 50 });
    const [m, t] = [mug.variants[0], tee.variants[0]];
    // #1001  a@: 2 mugs + 1 tee = 40.00 + 5.00 shipping = 45.00, 30 Nov; 10.00 of it is refunded on 2 Dec
    const o1 = await w.buy([{ gid: m.gid, quantity: 2 }, { gid: t.gid, quantity: 1 }], "a@example.com");
    const pi1 = await w.pay(o1);
    // #1002  b@: 1 tee with SAVE10 = 20.00 - 2.00 + 5.00 = 23.00, 1 Dec 10:00
    await w.pay(await w.buy([{ gid: t.gid, quantity: 1 }], "b@example.com", ["SAVE10"]));
    // #1003  a@ again: 3 mugs = 30.00 + 5.00 = 35.00, 1 Dec 15:00
    await w.pay(await w.buy([{ gid: m.gid, quantity: 3 }], "a@example.com"));
    // #1004  c@: 1 mug, cancelled, 2 Dec
    await w.pay(await w.buy([{ gid: m.gid, quantity: 1 }], "c@example.com"));
    await w.refund(pi1, 1000);
    await dated(1001, "2026-11-30T12:00:00Z");
    await dated(1002, "2026-12-01T10:00:00Z");
    await dated(1003, "2026-12-01T15:00:00Z");
    await dated(1004, "2026-12-02T09:00:00Z");
    await w.t.pool.query("update base.cm__orders set status = 'cancelled' where org_id = $1 and number = 1004", [w.shop.orgId]);
    await w.t.pool.query("update base.cm__refunds set created_at = '2026-12-02T12:00:00Z' where org_id = $1", [w.shop.orgId]);
  });
  after(async () => { await w.t.drop(); restoreLog(); });

  test("the seed data is what the hand calculation assumes", async () => {
    const orders = (await w.t.pool.query("select number, subtotal_minor::int s, discount_minor::int d, shipping_minor::int sh, total_minor::int t from base.cm__orders where org_id = $1 order by number", [w.shop.orgId])).rows;
    assert.deepEqual(orders.map((o) => [o.number, o.s, o.d, o.sh, o.t]), [[1001, 4000, 0, 500, 4500], [1002, 2000, 200, 500, 2300], [1003, 3000, 0, 500, 3500], [1004, 1000, 0, 500, 1500]]);
  });

  test("briefing counts placed orders and books sales and refunds in their own windows", async () => {
    const metrics = async (from: string, to: string) => {
      const res = await w.api("GET", `/metrics?from=${from}&to=${to}`);
      assert.equal(res.status, 200);
      return res.body.operations;
    };
    assert.deepEqual(await metrics("2026-12-01T10:00Z", "2026-12-01T15:00Z"), {
      orders: 1, revenueMinor: "2300", refunds: 0, refundedMinor: "0", currency: "CAD", failedWebhooks: 0, pendingApprovals: 0,
    });
    assert.deepEqual(await metrics("2026-12-02", "2026-12-03"), {
      orders: 1, revenueMinor: "-1000", refunds: 1, refundedMinor: "1000", currency: "CAD", failedWebhooks: 0, pendingApprovals: 0,
    });
  });

  test("sales over time: gross, discounts, returns, net, shipping, taxes and total, by day, and they reconcile with the order ledger", async () => {
    const report = await get("sales?from=2026-11-01&to=2026-12-31");
    assert.equal(report.money, "minor_units");
    assert.equal(report.currency, "CAD");
    assert.deepEqual(report.columns, ["date", "orders", "gross_sales", "discounts", "returns", "net_sales", "shipping_charges", "taxes", "total_sales"]);
    assert.deepEqual(report.rows, [
      { date: "2026-11-30", orders: 1, gross_sales: 4000, discounts: 0, returns: 0, net_sales: 4000, shipping_charges: 500, taxes: 0, total_sales: 4500 },
      { date: "2026-12-01", orders: 2, gross_sales: 5000, discounts: 200, returns: 0, net_sales: 4800, shipping_charges: 1000, taxes: 0, total_sales: 5800 },
      // the cancelled order is no sale; the refund of 10.00 is a return on the day it was made
      { date: "2026-12-02", orders: 0, gross_sales: 0, discounts: 0, returns: 1000, net_sales: -1000, shipping_charges: 0, taxes: 0, total_sales: -1000 },
    ]);
    assert.deepEqual(report.totals, { orders: 3, gross_sales: 9000, discounts: 200, returns: 1000, net_sales: 7800, shipping_charges: 1500, taxes: 0, total_sales: 9300 });
    // 45.00 + 23.00 + 35.00 charged, 10.00 refunded
    assert.deepEqual(report.reconciliation, { order_ledger_charged: 10300, order_ledger_refunded: 1000, order_ledger_total: 9300, total_sales: 9300, reconciles: true });
  });

  test("by month, by week and as one total; a range and a time zone move the buckets", async () => {
    const month = await get("sales?interval=month");
    assert.deepEqual(month.rows.map((r: any) => [r.date, r.orders, r.total_sales]), [["2026-11-01", 1, 4500], ["2026-12-01", 2, 4800]]);
    const week = await get("sales?interval=week");
    assert.deepEqual(week.rows.map((r: any) => [r.date, r.orders]), [["2026-11-30", 3]], "30 Nov 2026 is a Monday: all three sales are in that week");
    const total = await get("sales?interval=total&from=2026-12-01&to=2026-12-01");
    assert.deepEqual([total.rows.length, total.totals.orders, total.totals.gross_sales, total.reconciliation.reconciles], [1, 2, 5000, true]);
    // 15:00 UTC on 1 Dec is still 1 Dec in Toronto, but 02:00 UTC on 2 Dec would not be; 10:00 UTC is 05:00 there
    const toronto = await get("sales?timezone=America/Toronto&from=2026-12-01&to=2026-12-01");
    assert.equal(toronto.totals.orders, 2);
    const auckland = await get("sales?timezone=Pacific/Auckland&from=2026-12-02&to=2026-12-02");
    assert.equal(auckland.totals.orders, 1, "10:00 UTC on 1 Dec is 23:00 on 1 Dec in Auckland; 15:00 UTC is 04:00 on 2 Dec");
  });

  test("bad parameters are 400s", async () => {
    for (const q of ["interval=hour", "from=yesterday", "from=2026-12-31&to=2026-12-01", "timezone=Mars/Base", "to=2026-02-30"]) {
      assert.equal((await w.api("GET", `/reports/sales?${q}`)).status, 400, q);
    }
  });

  test("sales by product and by variant add up to the sales report; refunds made without lines are said to be unattributed", async () => {
    const byProduct = await get("sales-by-product");
    assert.deepEqual(byProduct.rows.map((r: any) => [r.product_title, r.orders, r.quantity_ordered, r.gross_sales, r.discounts, r.returns, r.net_sales]), [
      ["Mug", 2, 5, 5000, 0, 0, 5000], ["Shirt", 2, 2, 4000, 200, 0, 3800],
    ]);
    assert.equal(byProduct.totals.gross_sales, 9000);
    assert.deepEqual(byProduct.reconciliation, { gross_sales: 9000, discounts: 200, returns: 1000, unattributed_returns: 1000, gross_sales_reconcile: true, discounts_reconcile: true });
    const byVariant = await get("sales-by-variant");
    assert.deepEqual(byVariant.rows.map((r: any) => [r.product_title, r.variant_title, r.net_quantity]), [["Mug", "Default Title", 5], ["Shirt", "Default Title", 2]]);
  });

  test("orders over time counts every recorded order, cancelled ones included", async () => {
    const report = await get("orders");
    assert.deepEqual(report.rows, [
      { date: "2026-11-30", orders: 1, cancelled_orders: 0, active_orders: 1, paid_orders: 0, units_ordered: 3 },
      { date: "2026-12-01", orders: 2, cancelled_orders: 0, active_orders: 2, paid_orders: 2, units_ordered: 4 },
      { date: "2026-12-02", orders: 1, cancelled_orders: 1, active_orders: 0, paid_orders: 0, units_ordered: 0 },
    ]);
    assert.deepEqual(report.totals, { orders: 4, cancelled_orders: 1, active_orders: 3, paid_orders: 2, units_ordered: 7 });
    assert.deepEqual(report.reconciliation, { order_ledger_orders: 4, reconciles: true });
  });

  test("average order value is total sales over orders, rounded half up, and has no value where there were no orders", async () => {
    const report = await get("average-order-value");
    assert.deepEqual(report.rows.map((r: any) => [r.date, r.orders, r.total_sales, r.average_order_value]), [
      ["2026-11-30", 1, 4500, 4500], ["2026-12-01", 2, 5800, 2900], ["2026-12-02", 0, -1000, null],
    ]);
    assert.deepEqual(report.totals, { orders: 3, total_sales: 9300, average_order_value: 3100 });
  });

  test("returning customer rate: a@ ordered twice, b@ once, including prior-period and DST boundaries", async () => {
    const report = await get("returning-customer-rate");
    assert.deepEqual(report.rows.map((r: any) => [r.date, r.customers, r.returning_customers, r.returning_customer_rate]), [["2026-11-30", 1, 0, 0], ["2026-12-01", 2, 1, 0.5]]);
    assert.deepEqual(report.totals, { customers: 2, returning_customers: 1, returning_customer_rate: 0.5 });

    // Filtered to 2026-12-01 only: a@'s 2026-11-30 order is in the prior period, so a@ is still returning on 2026-12-01.
    const dayOnly = await get("returning-customer-rate?from=2026-12-01&to=2026-12-01");
    assert.deepEqual(dayOnly.rows.map((r: any) => [r.date, r.customers, r.returning_customers, r.returning_customer_rate]), [["2026-12-01", 2, 1, 0.5]]);
    assert.deepEqual(dayOnly.totals, { customers: 2, returning_customers: 1, returning_customer_rate: 0.5 });

    // Exact sales-by-discount totals for SAVE10 (#1002: 20.00 gross - 2.00 discount = 18.00 net).
    const byDiscount = await get("sales-by-discount?from=2026-11-01&to=2026-12-31");
    assert.deepEqual(
      byDiscount.rows.map((r: any) => [r.code, r.orders, r.gross_sales, r.discounts, r.net_sales]),
      [["SAVE10", 1, 2000, 200, 1800]],
    );

    // Ambiguous local-midnight fall-back DST test (Atlantic/Azores: 2026-10-25 00:00–00:59 repeats;
    // 2026-10-25T00:30:00Z is the first 00:30 on 2026-10-25 in Atlantic/Azores and MUST land on 2026-10-25,
    // never on 2026-10-24, in both sales and returning-customer-rate).
    await dated(1001, "2026-10-25T00:30:00Z");
    try {
      const azoresOn = await get("sales?from=2026-10-25&to=2026-10-25&timezone=Atlantic/Azores");
      assert.equal(azoresOn.totals.orders, 1);
      assert.equal(azoresOn.totals.gross_sales, 4000);
      assert.equal(azoresOn.totals.total_sales, 4500);
      assert.equal(azoresOn.reconciliation.reconciles, true);
      assert.deepEqual(azoresOn.rows.map((r: any) => r.date), ["2026-10-25"]);

      const azoresPrev = await get("sales?from=2026-10-24&to=2026-10-24&timezone=Atlantic/Azores");
      assert.equal(azoresPrev.totals.orders, 0);
      assert.equal(azoresPrev.totals.total_sales, 0);
      assert.deepEqual(azoresPrev.rows, []);

      const azoresRet = await get("returning-customer-rate?from=2026-10-25&to=2026-10-25&timezone=Atlantic/Azores");
      assert.deepEqual(azoresRet.rows.map((r: any) => [r.date, r.customers, r.returning_customers]), [["2026-10-25", 1, 0]]);
      const azoresLater = await get("returning-customer-rate?from=2026-12-01&to=2026-12-01&timezone=Atlantic/Azores");
      assert.deepEqual(azoresLater.totals, { customers: 2, returning_customers: 1, returning_customer_rate: 0.5 });

      // America/Los_Angeles fall-back DST day (2026-11-01): 2026-11-01T08:30:00Z is 2026-11-01 01:30 PDT.
      await dated(1001, "2026-11-01T08:30:00Z");
      const laOn = await get("sales?from=2026-11-01&to=2026-11-01&timezone=America/Los_Angeles");
      assert.equal(laOn.totals.orders, 1);
      assert.equal(laOn.totals.gross_sales, 4000);
      assert.equal(laOn.totals.total_sales, 4500);
      assert.equal(laOn.reconciliation.reconciles, true);
      const laPrev = await get("sales?from=2026-10-31&to=2026-10-31&timezone=America/Los_Angeles");
      assert.equal(laPrev.totals.orders, 0);
    } finally {
      await dated(1001, "2026-11-30T12:00:00Z");
    }
  });

  test("inventory on hand and value: on hand times price, per variant and location", async () => {
    const report = await get("inventory");
    const row = (title: string) => report.rows.find((r: any) => r.product_title === title);
    assert.deepEqual([row("Mug").on_hand, row("Mug").committed, row("Mug").available, row("Mug").inventory_value], [50, 6, 44, 50 * 1000]);
    assert.deepEqual([row("Shirt").on_hand, row("Shirt").committed, row("Shirt").inventory_value], [50, 2, 50 * 2000]);
    // the two variants of the seeded shop: 5 at 20.00 and 10 at 10.00
    assert.equal(report.totals.inventory_value, 50_000 + 100_000 + 5 * 2000 + 10 * 1000);
    assert.equal(report.totals.on_hand, 50 + 50 + 5 + 10);
    const none = await get("inventory?locationId=00000000-0000-4000-8000-000000000001");
    assert.deepEqual(none.rows, []);
  });

  test("the invariants hold", async () => {
    const violations = await checkInvariants(w.t.pool);
    assert.equal(violations.length, 0, formatViolations(violations));
  });
});
