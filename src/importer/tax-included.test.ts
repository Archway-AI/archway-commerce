// A tax-included order from a Shopify bulk export keeps the tax Shopify charged. #1002 is the oracle's synthetic order: two lines at 28.00 with
// 20% VAT inside the price and 6.00 shipping. Shopify's figures: total 62.00, tax 9.33 (56.00 - 56.00 / 1.2, rounded), carried by the order's and
// the lines' taxLines and by totalTaxSet. #1003 is the oracle run's bug 3: 20% VAT of 22.00 inside a 132.00 order, 20.00 of it on
// the item and 2.00 on the shipping, so the sales are 100.00 and the shipping 10.00.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { mockShop, ADMIN_TOKEN } from "../content/test-support.ts";
import type { MockShop } from "../content/test-support.ts";
import { salesOverTime } from "../reports/reports.ts";
import { appApi } from "./api.ts";
import { readInputs } from "./files.ts";
import { runImport } from "./run.ts";

describe("importing a tax-included order", () => {
  let s: MockShop;

  before(async () => {
    s = await mockShop("itx");
    const currency = (await s.one<{ currency: string }>("select currency from base.cm__shops limit 1")).currency;
    const money = (amount: string) => ({ shopMoney: { amount, currencyCode: currency } });
    const vat = (amount: string) => [{ title: "VAT", rate: 0.2, priceSet: money(amount) }];
    const bulk = [
      { id: "gid://shopify/Order/91002", name: "#1002", email: "tax.included@example.com", processedAt: "2025-10-03T10:00:00Z", currencyCode: currency,
        displayFinancialStatus: "PAID", taxesIncluded: true, totalPriceSet: money("62.00"), totalShippingPriceSet: money("6.00"), totalTaxSet: money("9.33"),
        totalDiscountsSet: money("0.00"), taxLines: vat("9.33") },
      { id: "gid://shopify/LineItem/91003", __parentId: "gid://shopify/Order/91002", title: "Story Mug", quantity: 2, originalUnitPriceSet: money("28.00"),
        requiresShipping: true, taxLines: vat("9.33") },
      { id: "gid://shopify/Order/91004", name: "#1003", email: "tax.included@example.com", processedAt: "2025-10-05T10:00:00Z", currencyCode: currency,
        displayFinancialStatus: "PAID", taxesIncluded: true, totalPriceSet: money("132.00"), totalShippingPriceSet: money("12.00"), totalTaxSet: money("22.00"),
        totalDiscountsSet: money("0.00"), taxLines: vat("22.00"),
        shippingLines: { nodes: [{ title: "Standard", originalPriceSet: money("12.00"), discountedPriceSet: money("12.00"), taxLines: vat("2.00") }] } },
      { id: "gid://shopify/LineItem/91005", __parentId: "gid://shopify/Order/91004", title: "Wool Throw", quantity: 1, originalUnitPriceSet: money("120.00"),
        requiresShipping: true, taxLines: vat("20.00") },
      // No taxesIncluded and a tax (1.00) that is not what the total leaves after the lines (2.00): nothing says the prices hold tax.
      { id: "gid://shopify/Order/91006", name: "#1004", email: "tax.included@example.com", processedAt: "2025-10-07T10:00:00Z", currencyCode: currency,
        displayFinancialStatus: "PAID", totalPriceSet: money("12.00"), totalShippingPriceSet: money("0.00"), totalTaxSet: money("1.00"), totalDiscountsSet: money("0.00") },
      { id: "gid://shopify/LineItem/91007", __parentId: "gid://shopify/Order/91006", title: "Tea Towel", quantity: 1, originalUnitPriceSet: money("10.00") },
    ].map((r) => JSON.stringify(r)).join("\n");
    const { drafts } = readInputs({ bulk: ["orders.jsonl"] }, currency, () => bulk);
    const report = await runImport(drafts, { api: appApi(s.app, s.orgId, ADMIN_TOKEN), dryRun: false, by: "test", record: false });
    assert.equal(report.errors.length, 0, JSON.stringify(report.errors));
  });
  after(async () => { await s.dropAll(); });

  const orderNamed = (name: string) => s.one<{ subtotal: string; discount: string; shipping: string; tax: string; total: string; taxesIncluded: boolean }>(
    "select subtotal_minor::text subtotal, discount_minor::text discount, shipping_minor::text shipping, tax_minor::text tax, total_minor::text total, taxes_included \"taxesIncluded\" from base.cm__orders where org_id = $1 and display_name = $2",
    [s.orgId, name]);

  test("the stored tax is the order's own tax lines, and total and subtotal still reconcile", async () => {
    const o = await orderNamed("#1002");
    assert.equal(o.tax, "933", "the tax Shopify charged, not the remainder of the total");
    assert.equal(o.total, "6200");
    assert.equal(Number(o.subtotal) - Number(o.discount) + Number(o.shipping) + Number(o.tax), Number(o.total), "total = subtotal - discount + shipping + tax");
  });

  test("the included tax is out of the sales and out of the shipping", async () => {
    assert.deepEqual(await orderNamed("#1003"), { subtotal: "10000", discount: "0", shipping: "1000", tax: "2200", total: "13200", taxesIncluded: true });
    const report = await salesOverTime(s.db, s.orgId, { from: "2025-10-05", to: "2025-10-05", interval: "total", timezone: "UTC" });
    const t = report.totals;
    assert.deepEqual({ gross: t.gross_sales, shipping: t.shipping_charges, taxes: t.taxes, total: t.total_sales }, { gross: 10000, shipping: 1000, taxes: 2200, total: 13200 });
  });

  test("an order Shopify does not call tax-included is not marked so, whatever its tax", async () => {
    assert.deepEqual(await orderNamed("#1004"), { subtotal: "1000", discount: "0", shipping: "0", tax: "200", total: "1200", taxesIncluded: false });
  });
});
