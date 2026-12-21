// The sales report reads an imported order's retained return fee as Shopify's sales report does (help.shopify.com, sales report terms):
// a sales reversal is the value of the returned items, not the cash the refund paid; a return fee "doesn't include the returned item value" and is
// its own figure; net sales = gross sales - discounts - sales reversals; total sales = net sales + shipping + taxes + fees. So the fee leaves net
// sales and appears as return_fees, and total sales is unchanged. Each case sits in its own month of one shop; Shopify's figures are written out
// by hand from those definitions, in minor units.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop, ADMIN_TOKEN } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { appApi } from "../importer/api.ts";
import { readInputs } from "../importer/files.ts";
import { runImport } from "../importer/run.ts";

type Row = Record<string, unknown>;
type Refund = { at: string; units?: number; subtotal?: number; tax?: number; shipping?: number; shippingTax?: number; paid: number };
/** One bulk order in minor units: `qty` units at `unit`, `itemTax` over them, `shipping` (untaxed unless `shippingTax`), and its refunds. */
type Order = { id: number; at: string; included: boolean; unit: number; qty: number; itemTax: number; shipping: number; shippingTax: number; refunds: Refund[] };

function rows(o: Order, currency: string): Row[] {
  const d = currency === "JPY" ? 0 : 2;
  const money = (minor: number) => ({ shopMoney: { amount: (minor / 10 ** d).toFixed(d), currencyCode: currency } });
  const vat = (minor: number) => [{ title: "VAT", rate: 0.2, priceSet: money(minor) }];
  const tax = o.itemTax + o.shippingTax;
  const charged = o.unit * o.qty + o.shipping + (o.included ? 0 : tax);
  // A RETURN refund that paid less than it named kept the rest as a fee; Shopify's total holds it (live order #1026).
  const fee = o.refunds.reduce((a, r) => a + (r.units ? r.subtotal! + (r.shipping ?? 0) + (o.included ? 0 : r.tax! + (r.shippingTax ?? 0)) - r.paid : 0), 0);
  const paid = o.refunds.reduce((a, r) => a + r.paid, 0);
  const lineId = `gid://shopify/LineItem/${o.id}3`;
  return [{
    id: `gid://shopify/Order/${o.id}`, name: `#${o.id}`, email: `fee${o.id}@example.com`, processedAt: o.at, currencyCode: currency,
    displayFinancialStatus: "PARTIALLY_REFUNDED", taxesIncluded: o.included, totalDiscountsSet: money(0), totalPriceSet: money(charged + fee), totalTaxSet: money(tax),
    totalRefundedSet: money(paid), totalOutstandingSet: money(0), totalShippingPriceSet: money(o.shipping), ...(tax ? { taxLines: vat(tax) } : {}),
    ...(o.shipping ? { shippingLine: { title: "Standard", originalPriceSet: money(o.shipping), taxLines: o.shippingTax ? vat(o.shippingTax) : [] } } : {}),
    transactions: [{ id: `gid://shopify/OrderTransaction/${o.id}1`, kind: "SALE", status: "SUCCESS", gateway: "bogus", amountSet: money(charged), processedAt: o.at }],
    refunds: o.refunds.map((r, k) => ({
      id: `gid://shopify/Refund/${o.id}${k}`, createdAt: r.at, totalRefundedSet: money(r.paid),
      refundLineItems: { nodes: r.units ? [{ lineItem: { id: lineId }, quantity: r.units, restockType: "RETURN", subtotalSet: money(r.subtotal!), totalTaxSet: money(r.tax!) }] : [] },
      refundShippingLines: { nodes: r.shipping ? [{ subtotalAmountSet: money(r.shipping), taxAmountSet: money(r.shippingTax ?? 0) }] : [] },
    })),
  }, {
    id: lineId, __parentId: `gid://shopify/Order/${o.id}`, title: `Board ${o.id}`, quantity: o.qty, originalUnitPriceSet: money(o.unit), requiresShipping: true,
    ...(o.itemTax ? { taxLines: vat(o.itemTax) } : {}),
  }];
}

// Shopify's figures, by hand. gross is the items before tax (a tax-included price less the tax it holds), a sales reversal the returned items' value.
type Figures = { orders: number; gross_sales: number; discounts: number; returns: number; net_sales: number; shipping: number; taxes: number; return_fees: number; total_sales: number };
const fig = (orders: number, gross: number, returns: number, shipping: number, taxes: number, fees: number): Figures =>
  ({ orders, gross_sales: gross, discounts: 0, returns, net_sales: gross - returns, shipping, taxes, return_fees: fees, total_sales: gross - returns + shipping + taxes + fees });

type Case = { what: string; from: string; to: string; order: Order; total: Figures; byDay?: Record<string, Figures> };
const cases: Case[] = [
  {
    // 1,399.90 captured, one unit back, 589.95 paid, 110.00 kept: gross 1,399.90, reversals 699.95, net 699.95, fees 110.00, total 809.95.
    what: "#1026 shape: tax added at 0, 110.00 kept", from: "2026-01-01", to: "2026-01-31",
    order: { id: 9301, at: "2026-01-05T10:00:00Z", included: false, unit: 69995, qty: 2, itemTax: 0, shipping: 0, shippingTax: 0, refunds: [{ at: "2026-01-07T10:00:00Z", units: 1, subtotal: 69995, tax: 0, paid: 58995 }] },
    total: fig(1, 139990, 69995, 0, 0, 11000),
  },
  {
    // Taxes included: 2 x 120.00 holding 40.00 VAT, 12.00 shipping holding 2.00; one unit (120.00 holding 20.00) back, 78.00 paid, 42.00 kept.
    // Gross is before taxes: 200.00; the reversal is the unit before its tax: 100.00; taxes returned are the unit's 20.00. Where the shipping's
    // 2.00 tax shows (shipping 10.00 and taxes 22.00, or 12.00 and 20.00) the definitions do not settle; the report keeps its existing split.
    what: "taxes included, 42.00 kept (IS1REV1 P2-1)", from: "2026-02-01", to: "2026-02-28",
    order: { id: 9302, at: "2026-02-05T10:00:00Z", included: true, unit: 12000, qty: 2, itemTax: 4000, shipping: 1200, shippingTax: 200, refunds: [{ at: "2026-02-07T10:00:00Z", units: 1, subtotal: 12000, tax: 2000, paid: 7800 }] },
    total: fig(1, 20000, 10000, 1000, 2200, 4200),
  },
  {
    // Tax added: 2 x 100.00 + 40.00 tax, 10.00 shipping; one unit (100.00 + 20.00 tax) back, 80.00 paid: the fee is 40.00, the order's whole tax.
    what: "tax added, the fee equals the order's tax", from: "2026-03-01", to: "2026-03-31",
    order: { id: 9303, at: "2026-03-05T10:00:00Z", included: false, unit: 10000, qty: 2, itemTax: 4000, shipping: 1000, shippingTax: 0, refunds: [{ at: "2026-03-07T10:00:00Z", units: 1, subtotal: 10000, tax: 2000, paid: 8000 }] },
    total: fig(1, 20000, 10000, 1000, 2000, 4000),
  },
  {
    // Two returns of 50.00 + 5.00 tax each: the first pays 45.00 (10.00 kept), the second 50.00 (5.00 kept); each is dated on its own day.
    what: "two returns, each keeping a fee", from: "2026-04-01", to: "2026-04-30",
    order: { id: 9304, at: "2026-04-01T10:00:00Z", included: false, unit: 5000, qty: 3, itemTax: 1500, shipping: 0, shippingTax: 0, refunds: [
      { at: "2026-04-05T10:00:00Z", units: 1, subtotal: 5000, tax: 500, paid: 4500 }, { at: "2026-04-09T10:00:00Z", units: 1, subtotal: 5000, tax: 500, paid: 5000 }] },
    total: fig(1, 15000, 10000, 0, 500, 1500),
    byDay: { "2026-04-01": fig(1, 15000, 0, 0, 1500, 0), "2026-04-05": fig(0, 0, 5000, 0, -500, 1000), "2026-04-09": fig(0, 0, 5000, 0, -500, 500) },
  },
  {
    // A return keeping 25.00 of 100.00, then a 10.00 goodwill refund that names no lines: that is a sales reversal of 10.00 and no fee.
    what: "a return with a fee, then a goodwill refund", from: "2026-05-01", to: "2026-05-31",
    order: { id: 9305, at: "2026-05-01T10:00:00Z", included: false, unit: 10000, qty: 2, itemTax: 0, shipping: 0, shippingTax: 0, refunds: [
      { at: "2026-05-03T10:00:00Z", units: 1, subtotal: 10000, tax: 0, paid: 7500 }, { at: "2026-05-04T10:00:00Z", paid: 1000 }] },
    total: fig(1, 20000, 11000, 0, 0, 2500),
    byDay: { "2026-05-01": fig(1, 20000, 0, 0, 0, 0), "2026-05-03": fig(0, 0, 10000, 0, 0, 2500), "2026-05-04": fig(0, 0, 1000, 0, 0, 0) },
  },
  {
    // Sold on 30 June, returned on 2 July keeping 10.00: the sale is June's, the reversal and the fee are July's.
    what: "an order sold in an earlier interval than its return", from: "2026-06-01", to: "2026-07-31",
    order: { id: 9306, at: "2026-06-30T10:00:00Z", included: false, unit: 5000, qty: 2, itemTax: 0, shipping: 0, shippingTax: 0, refunds: [{ at: "2026-07-02T10:00:00Z", units: 1, subtotal: 5000, tax: 0, paid: 4000 }] },
    total: fig(1, 10000, 5000, 0, 0, 1000),
    byDay: { "2026-06-30": fig(1, 10000, 0, 0, 0, 0), "2026-07-02": fig(0, 0, 5000, 0, 0, 1000) },
  },
  {
    // Tax added: 2 x 100.00 + 40.00 tax, 10.00 shipping + 2.00 tax. One unit (100.00 + 20.00) and the shipping (10.00 + 2.00) back, 6.00 paid: the
    // fee is 126.00. The reversal is the unit's 100.00, the shipping returned 10.00, the taxes returned 22.00, whatever the 6.00 paid for.
    what: "a refund that paid less than the shipping and tax it returned", from: "2026-08-01", to: "2026-08-31",
    order: { id: 9308, at: "2026-08-05T10:00:00Z", included: false, unit: 10000, qty: 2, itemTax: 4000, shipping: 1000, shippingTax: 200, refunds: [
      { at: "2026-08-07T10:00:00Z", units: 1, subtotal: 10000, tax: 2000, shipping: 1000, shippingTax: 200, paid: 600 }] },
    total: fig(1, 20000, 10000, 0, 2000, 12600),
  },
];
// JPY, in a JPY shop: 2 x 1,000 + 200 tax, 500 shipping; one unit (1,000 + 100 tax) back, 800 paid: 300 kept.
const jpy: Case = {
  what: "JPY, tax added, 300 kept", from: "2026-10-01", to: "2026-10-31",
  order: { id: 9307, at: "2026-10-05T10:00:00Z", included: false, unit: 1000, qty: 2, itemTax: 200, shipping: 500, shippingTax: 0, refunds: [{ at: "2026-10-07T10:00:00Z", units: 1, subtotal: 1000, tax: 100, paid: 800 }] },
  total: fig(1, 2000, 1000, 500, 100, 300),
};

async function importInto(shop: MockShop, list: Case[], currency: string) {
  const text = list.flatMap((c) => rows(c.order, currency)).map((r) => JSON.stringify(r)).join("\n");
  const { drafts } = readInputs({ bulk: ["orders.jsonl"] }, currency, () => text);
  assert.deepEqual(drafts.errors, []);
  const report = await runImport(drafts, { api: appApi(shop.app, shop.orgId, ADMIN_TOKEN), dryRun: false, by: "test", record: false });
  assert.deepEqual(report.errors, []);
}
const admin = async (shop: MockShop, path: string) => {
  const res = await shop.app.request(`/admin/v1/orgs/${shop.orgId}${path}`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
  assert.equal(res.status, 200, path);
  return await res.json() as any;
};
const sales = (shop: MockShop, c: Case, interval: string) => admin(shop, `/reports/sales?from=${c.from}&to=${c.to}&interval=${interval}&timezone=UTC`);
const figuresOf = (row: any): Figures => ({ orders: row.orders, gross_sales: row.gross_sales, discounts: row.discounts, returns: row.returns, net_sales: row.net_sales,
  shipping: row.shipping_charges ?? row.shipping, taxes: row.taxes, return_fees: row.return_fees, total_sales: row.total_sales });

let cad: MockShop, yen: MockShop;
before(async () => {
  cad = await mockShop("feesales");
  yen = await mockShop("feesalesjpy");
  const { rows: [{ currency }] } = await cad.t_pool_rows_raw("select currency from base.cm__shops limit 1");
  await importInto(cad, cases, String(currency));
  await yen.t_pool_rows_raw("update base.cm__shops set currency = 'JPY'");
  await importInto(yen, [jpy], "JPY");
});
after(async () => { await cad?.dropAll(); await yen?.dropAll(); });

describe("the sales report shows a retained return fee as Shopify does", () => {
  for (const [c, shop] of [...cases.map((c) => [c, () => cad] as const), [jpy, () => yen] as const]) {
    test(`${c.what}: interval total`, async () => {
      const r = await sales(shop(), c, "total");
      assert.deepEqual(figuresOf(r.totals), c.total);
      assert.deepEqual(figuresOf(r.rows[0]), c.total);
      assert.ok(r.columns.includes("return_fees"), "return_fees is a column");
      // The ledger still reconciles: what was charged less what refunds paid is total sales.
      assert.equal(r.reconciliation.reconciles, true);
      const semantic = await admin(shop(), `/reports/sales-over-time?from=${c.from}&to=${c.to}&interval=total&timezone=UTC`);
      assert.deepEqual(figuresOf(semantic.totals), c.total);
    });
    if (c.byDay) test(`${c.what}: by day`, async () => {
      const r = await sales(shop(), c, "day");
      assert.deepEqual(Object.fromEntries(r.rows.map((row: any) => [row.date, figuresOf(row)])), c.byDay);
    });
  }

  test("the CSV export shows return_fees too, and its rows add up", async () => {
    const res = await cad.app.request(`/admin/v1/orgs/${cad.orgId}/reports/sales.csv?from=2026-01-01&to=2026-01-31&interval=total&timezone=UTC`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    assert.equal(res.status, 200);
    const [head, row] = (await res.text()).trim().split(/\r?\n/);
    assert.equal(head, "date,currency,orders,units_sold,gross_sales,discounts,returns,net_sales,shipping,taxes,return_fees,total_sales");
    assert.match(row, /^total,[A-Z]{3},1,1,1399\.90,0\.00,699\.95,699\.95,0\.00,0\.00,110\.00,809\.95$/);
  });

  test("a range with no retained fee keeps the report's shape: no return_fees field", async () => {
    const r = await admin(cad, "/reports/sales?from=2026-06-01&to=2026-06-30&interval=day&timezone=UTC");
    assert.equal(r.rows.length, 1);
    assert.equal("return_fees" in r.rows[0], false);
    assert.equal("return_fees" in r.totals, false);
    assert.equal(r.columns.includes("return_fees"), false);
  });

  test("the report, the order read and its refund list agree on each order's fee", async () => {
    for (const [c, shop] of [...cases.map((c) => [c, cad] as const), [jpy, yen] as const]) {
      const { rows: [{ id }] } = await shop.t_pool_rows_raw(`select id from base.cm__orders where display_name = '#${c.order.id}'`);
      const { order, refunds } = await admin(shop, `/orders/${id}`);
      const t = order.totals;
      const placed = Number(t.subtotalMinor) - Number(t.discountMinor) + Number(t.shippingMinor) + Number(t.taxMinor);
      const fromRead = Number(t.totalMinor) - placed;
      // A refund line's subtotal is the value it returned and its amount what it paid for it; the shipping and tax a refund returned beyond what it
      // paid are in the order's history (statedBeyondPaid, by refund).
      const beyond = Object.values(order.shopifyHistory?.statedBeyondPaid ?? {}).reduce((a: number, b: any) => a + b.shipping + b.tax, 0);
      const fromRefunds = beyond + refunds.flatMap((f: any) => f.refundLineItems).filter((l: any) => l.restockType === "RETURN")
        .reduce((a: number, l: any) => a + Number(l.subtotalMinor) - Number(l.amountMinor), 0);
      assert.deepEqual({ order: c.order.id, read: fromRead, refunds: fromRefunds }, { order: c.order.id, read: c.total.return_fees, refunds: c.total.return_fees });
    }
  });
});

// The analytics overview's 'Total sales breakdown' card lists Shopify's rows, Return fees among them (help.shopify.com, finance reports, Total sales
// breakdown), so its rows add up: net sales = gross sales - discounts - returns, and total sales = net sales + shipping + taxes + return fees.
const overview = (shop: MockShop, c: Case, query: string) => admin(shop, `/reports/overview?from=${c.from}&to=${c.to}&timezone=UTC&${query}`);
const breakdown = (r: any) => Object.fromEntries(r.cards.sales_breakdown.rows.map((row: any) => [row.metric, row.amount]));

describe("the analytics overview shows a retained return fee as Shopify does", () => {
  for (const [c, shop] of [...cases.map((c) => [c, () => cad] as const), [jpy, () => yen] as const]) {
    test(`${c.what}: the Total sales breakdown card adds up`, async () => {
      const r = await overview(shop(), c, "interval=total&compare=none");
      const { orders: _, ...figures } = c.total;
      assert.deepEqual(r.cards.sales_breakdown.rows.map((row: any) => row.metric),
        ["gross_sales", "discounts", "returns", "net_sales", "shipping", "taxes", "return_fees", "total_sales"]);
      assert.equal(r.cards.sales_breakdown.rows.find((row: any) => row.metric === "return_fees").label, "Return fees");
      assert.deepEqual(breakdown(r), figures);
      const b = breakdown(r);
      assert.equal(b.gross_sales - b.discounts - b.returns, b.net_sales);
      assert.equal(b.net_sales + b.shipping + b.taxes + b.return_fees, b.total_sales);
      assert.equal(r.metrics.return_fees, c.total.return_fees);
      assert.deepEqual(Object.keys(r.metrics).slice(5, 8), ["taxes", "return_fees", "total_sales"]);
    });
  }

  test("a comparison range without a fee shows the row at 0, and its delta", async () => {
    const r = await overview(cad, cases[0], "interval=total&compare=custom&compareFrom=2026-06-01&compareTo=2026-06-29");
    const row = r.cards.sales_breakdown.rows.find((x: any) => x.metric === "return_fees");
    assert.deepEqual({ amount: row.amount, comparison: row.comparison, diff: row.delta.diff }, { amount: 11000, comparison: 0, diff: 11000 });
    assert.equal(r.comparison_metrics.return_fees, 0);
    assert.deepEqual(r.deltas.return_fees, row.delta);
  });

  test("a range with no retained fee keeps the overview's shape: no return_fees anywhere", async () => {
    const r = await admin(cad, "/reports/overview?from=2026-06-01&to=2026-06-29&interval=day&timezone=UTC&compare=custom&compareFrom=2026-09-01&compareTo=2026-09-30");
    assert.equal("return_fees" in r.metrics, false);
    assert.equal("return_fees" in r.comparison_metrics, false);
    assert.equal("return_fees" in r.deltas, false);
    assert.equal(r.cards.sales_breakdown.rows.some((row: any) => row.metric === "return_fees"), false);
  });
});

// Sales by product counts what each returned line paid, so a kept fee is not in its rows. Its reconciliation names the fee's part of the sales
// reversals apart, so `unattributed_returns` holds only refunds that name no lines (the 10.00 goodwill refund of the May case).
const keptInReturns: Record<number, number> = { 9301: 11000, 9302: 4200, 9303: 4000, 9304: 1500, 9305: 2500, 9306: 1000, 9308: 10000, 9307: 300 };
describe("sales by product names a retained return fee in its reconciliation", () => {
  for (const [c, shop] of [...cases.map((c) => [c, () => cad] as const), [jpy, () => yen] as const]) {
    test(`${c.what}: the product rows reconcile`, async () => {
      const r = await admin(shop(), `/reports/sales-by-product?from=${c.from}&to=${c.to}&interval=total&timezone=UTC`);
      assert.deepEqual(
        { fee: r.reconciliation.return_fees_in_returns, unattributed: r.reconciliation.unattributed_returns },
        { fee: keptInReturns[c.order.id], unattributed: c.order.id === 9305 ? 1000 : 0 });
      assert.equal(r.totals.returns + r.reconciliation.return_fees_in_returns + r.reconciliation.unattributed_returns, r.reconciliation.returns);
    });
  }

  test("a range with no retained fee has no fee line", async () => {
    const r = await admin(cad, "/reports/sales-by-product?from=2026-06-01&to=2026-06-30&interval=total&timezone=UTC");
    assert.equal("return_fees_in_returns" in r.reconciliation, false);
  });
});
