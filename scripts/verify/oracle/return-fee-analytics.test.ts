// The oracle's analytics part knows a return fee. Shopify's sales report counts a fee a return kept as its own figure, apart from
// net sales and from taxes, and adds it to total sales; a sales reversal is the returned items' value. The export nests each order's refunds in
// the order row, as a Shopify bulk export does. Shopify's figures are written out by hand; the engine is the real app over an import of the export.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { mockShop, ADMIN_TOKEN } from "../../../src/content/test-support.ts";
import type { MockShop } from "../../../src/content/test-support.ts";
import { appApi } from "../../../src/importer/api.ts";
import { readInputs } from "../../../src/importer/files.ts";
import { runImport } from "../../../src/importer/run.ts";
import { bucketSales, loadExport, salesEvents } from "./model.ts";
import { runPart } from "./part.ts";

type Row = Record<string, any>;
const money = (amount: string) => ({ shopMoney: { amount, currencyCode: "CUR" } });
const sale = (id: number, amount: string, at: string) => ({ id: `gid://shopify/OrderTransaction/${id}`, kind: "SALE", status: "SUCCESS", gateway: "bogus", amountSet: money(amount), processedAt: at });
const rows: Row[] = [
  // Live order #1026's shape: 2 x 699.95, no tax, one unit back, 589.95 paid, 110.00 kept; Shopify's total holds the fee.
  { id: "gid://shopify/Order/9401", name: "#9401", email: "fee1@example.com", processedAt: "2026-10-01T10:00:00Z", currencyCode: "CUR", taxesIncluded: false,
    displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("1509.90"), totalTaxSet: money("0.00"), totalDiscountsSet: money("0.00"), totalShippingPriceSet: money("0.00"),
    totalRefundedSet: money("589.95"), netPaymentSet: money("809.95"), currentTotalPriceSet: money("809.95"), transactions: [sale(94011, "1399.90", "2026-10-01T10:00:00Z")],
    refunds: [{ id: "gid://shopify/Refund/94012", createdAt: "2026-10-03T10:00:00Z", totalRefundedSet: money("589.95"), refundLineItems: { nodes: [
      { lineItem: { id: "gid://shopify/LineItem/94013" }, quantity: 1, restockType: "RETURN", subtotalSet: money("699.95"), totalTaxSet: money("0.00") }] } }] },
  { id: "gid://shopify/LineItem/94013", __parentId: "gid://shopify/Order/9401", title: "Board", quantity: 2, originalUnitPriceSet: money("699.95"), requiresShipping: true },
  // Tax added: 2 x 100.00 + 40.00 tax, 10.00 untaxed shipping; one unit (100.00 + 20.00) back, 80.00 paid: the fee, 40.00, equals the order's tax.
  { id: "gid://shopify/Order/9402", name: "#9402", email: "fee2@example.com", processedAt: "2026-10-05T10:00:00Z", currencyCode: "CUR", taxesIncluded: false,
    displayFinancialStatus: "PARTIALLY_REFUNDED", totalPriceSet: money("290.00"), totalTaxSet: money("40.00"), totalDiscountsSet: money("0.00"), totalShippingPriceSet: money("10.00"),
    totalRefundedSet: money("80.00"), netPaymentSet: money("170.00"), totalOutstandingSet: money("0.00"), taxLines: [{ title: "Tax", rate: 0.2, priceSet: money("40.00") }],
    shippingLine: { title: "Standard", originalPriceSet: money("10.00"), taxLines: [] }, transactions: [sale(94021, "250.00", "2026-10-05T10:00:00Z")],
    refunds: [{ id: "gid://shopify/Refund/94022", createdAt: "2026-10-07T10:00:00Z", totalRefundedSet: money("80.00"), refundLineItems: { nodes: [
      { lineItem: { id: "gid://shopify/LineItem/94023" }, quantity: 1, restockType: "RETURN", subtotalSet: money("100.00"), totalTaxSet: money("20.00") }] } }] },
  { id: "gid://shopify/LineItem/94023", __parentId: "gid://shopify/Order/9402", title: "Wax", quantity: 2, originalUnitPriceSet: money("100.00"), requiresShipping: true,
    taxLines: [{ title: "Tax", rate: 0.2, priceSet: money("40.00") }] },
];

// Shopify's figures by hand, in minor units: net sales = gross - discounts - reversals; total = net + shipping + taxes + return fees.
const day = (orders: number, gross: number, returns: number, shipping: number, taxes: number, fees: number) =>
  ({ orders, gross_sales: gross, discounts: 0, returns, net_sales: gross - returns, shipping, taxes, return_fees: fees, total_sales: gross - returns + shipping + taxes + fees });
const SHOPIFY_DAYS = {
  "2026-10-01": day(1, 139990, 0, 0, 0, 0),
  "2026-10-03": day(0, 0, 69995, 0, 0, 11000), // total -589.95: what the refund paid
  "2026-10-05": day(1, 20000, 0, 1000, 4000, 0),
  "2026-10-07": day(0, 0, 10000, 0, -2000, 4000), // total -80.00
};

let s: MockShop;
let dir: string;
const engine = (change: (row: Row) => void = () => {}) => ({
  admin: async (method: string, path: string) => {
    const res = await s.app.request(`/admin/v1/orgs/${s.orgId}${path}`, { method, headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    const json = await res.json().catch(() => null) as Row | null;
    if (path.startsWith("/reports/sales?")) for (const row of json?.rows ?? []) change(row);
    return { status: res.status, json };
  },
  adminGraphql: async () => ({}),
  storefront: async () => ({}),
});
const found = async (change: (row: Row) => void) =>
  (await runPart("analytics", loadExport(dir), engine(change), "UTC")).differences.map((d) => `${d.key} ${d.field} ${d.difference}`).sort();

before(async () => {
  s = await mockShop("feeoracle");
  const currency = String((await s.t_pool_rows_raw("select currency from base.cm__shops limit 1")).rows[0].currency);
  const text = rows.map((r) => JSON.stringify(r).replaceAll("CUR", currency)).join("\n");
  dir = mkdtempSync(join(tmpdir(), "oracle-fee-"));
  writeFileSync(join(dir, "bulk.jsonl"), text);
  const { drafts } = readInputs({ bulk: ["orders.jsonl"] }, currency, () => text);
  assert.deepEqual(drafts.errors, []);
  const report = await runImport(drafts, { api: appApi(s.app, s.orgId, ADMIN_TOKEN), dryRun: false, by: "test", record: false });
  assert.deepEqual(report.errors, []);
});
after(async () => { await s.dropAll(); });

describe("the oracle's analytics part counts a return fee as Shopify does", () => {
  test("its model reads the nested refunds and gives the hand figures, day by day", () => {
    assert.deepEqual(Object.fromEntries(bucketSales(salesEvents(loadExport(dir)), "day", "UTC")), SHOPIFY_DAYS);
  });

  test("the engine's sales report agrees on every day and the month", async () => {
    const result = await runPart("analytics", loadExport(dir), engine(), "UTC");
    assert.equal(result.compared, 5);
    assert.deepEqual(result.differences, []);
  });

  test("a report that counts the fee as net sales is a difference", async () => {
    // The reading before IS1FIX2: the reversal is what the refund paid, and the fee stays inside net sales.
    assert.deepEqual(await found((row) => {
      const fee = row.return_fees ?? 0;
      row.returns -= fee; row.net_sales += fee; delete row.return_fees;
    }), [
      "day 2026-10-03 net_sales 11000", "day 2026-10-03 return_fees -11000", "day 2026-10-03 returns -11000",
      "day 2026-10-07 net_sales 4000", "day 2026-10-07 return_fees -4000", "day 2026-10-07 returns -4000",
      "month 2026-10-01 net_sales 15000", "month 2026-10-01 return_fees -15000", "month 2026-10-01 returns -15000",
    ]);
  });

  test("a report that counts the fee as tax is a difference", async () => {
    // m1/v1's reading: the fee stays in net sales and is counted again as tax.
    assert.deepEqual(await found((row) => {
      const fee = row.return_fees ?? 0;
      row.returns -= fee; row.net_sales += fee; row.taxes += fee; row.total_sales += fee; delete row.return_fees;
    }), [
      "day 2026-10-03 net_sales 11000", "day 2026-10-03 return_fees -11000", "day 2026-10-03 returns -11000", "day 2026-10-03 taxes 11000", "day 2026-10-03 total_sales 11000",
      "day 2026-10-07 net_sales 4000", "day 2026-10-07 return_fees -4000", "day 2026-10-07 returns -4000", "day 2026-10-07 taxes 4000", "day 2026-10-07 total_sales 4000",
      "month 2026-10-01 net_sales 15000", "month 2026-10-01 return_fees -15000", "month 2026-10-01 returns -15000", "month 2026-10-01 taxes 15000", "month 2026-10-01 total_sales 15000",
    ]);
  });

  test("a return fee one minor unit off is a difference, on every day and month that has one", async () => {
    for (const by of [1, -1]) {
      assert.deepEqual(await found((row) => { if (row.return_fees) row.return_fees += by; }),
        ["day 2026-10-03", "day 2026-10-07", "month 2026-10-01"].map((k) => `${k} return_fees ${by}`), `return_fees ${by > 0 ? "+1" : "-1"}`);
    }
  });
});
