// LineItem.discountedTotalSet and discountedUnitPriceSet of an imported tax-included order whose discount was spread over its lines, after the
// order is exported to orders/export.csv and imported again. The export's line discounts are that spread, not each line's own, so reading them as
// each line's own shows a price further from the truth than m1/v1 did.
//
// #9705, VAT 20% inside the prices: Item 0 is 2 x 30.00 less a 36.00 product code, Item 1 is 60.00, and 12.00 of shipping is free. 84.00 paid,
// 14.00 of it VAT. The truth is what the buyer paid for each line: Item 0 24.00 (12.00 a unit), Item 1 60.00.
//
// The import stores the lines without tax, 56.00 and 50.00, and spreads the whole 48.00 discount over them: 25.36 and 22.64. m1/v1 shows the stored
// line less the stored discount: Item 0 56.00 - 25.36 = 30.64 (15.32 a unit), Item 1 50.00 - 22.64 = 27.36. Read as each line's own, the spread
// gives the listed price less it: Item 0 60.00 - 25.36 = 34.64.
//
// A cleared Archway History cell leaves no tax per line, and the file's order-level tax columns are on the first line's row: the import stores
// 46.00 and 60.00, and m1/v1 shows 20.64 (10.32 a unit) and 37.36.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { parseCsv } from "../importer/csv.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { adminGraphql, importedOrder, importOrdersCsv, importShopify, shopifyOrder } from "../importer/shopify-order-test-support.ts";

/** Minor units of each line's [discountedTotalSet, discountedUnitPriceSet]: the truth, and what m1/v1 shows (run on m1/v1 462303b0). */
const TRUTH = { "Item 0": [2400, 1200], "Item 1": [6000, 6000] };
const M1V1 = { "Item 0": [3064, 1532], "Item 1": [2736, 2736] };
const M1V1_CLEARED = { "Item 0": [2064, 1032], "Item 1": [3736, 3736] };

/** An orders.csv of these records, every cell quoted. */
const csvOf = (records: string[][]) => records.map((r) => r.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(",")).join("\n") + "\n";

describe("the discounted line prices of a tax-included order with spread discounts, imported again", () => {
  let w: OrderWorld;
  /** A second shop, which imports what the first exports to orders/export.csv. */
  let again: OrderWorld;
  /** A third shop, which imports the export as m1/v1 writes it: an Archway History cell without linesHoldWholeDiscount. */
  let unmarked: OrderWorld;
  /** A fourth shop, which imports the export with its history cells cleared, as the importer's history conflict error tells the merchant to. */
  let cleared: OrderWorld;
  before(async () => {
    w = await orderWorld("agql_imp_spread");
    await importShopify(w, shopifyOrder(9705, {
      taxesIncluded: true, lines: [{ unit: "30.00", quantity: 2, tax: "4.00", discount: "36.00" }, { unit: "60.00", quantity: 1, tax: "10.00" }],
      shippingLine: { price: "12.00", discounted: "0.00", tax: "0.00" }, totalShipping: "12.00", totalDiscounts: "48.00", totalTax: "14.00", total: "84.00", subtotal: "84.00",
    }));
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/export.csv`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    assert.equal(res.status, 200);
    const exported = await res.text();
    again = await orderWorld("agql_imp_spread_again");
    await importOrdersCsv(again, exported);

    const [columns, ...records] = parseCsv(exported);
    const history = columns!.indexOf("Archway History");
    /** The export with each order's Archway History cell rewritten. */
    const rewritten = (cellOf: (cell: string) => string) => csvOf([columns!, ...records.map((r) => r.map((cell, i) => (i === history && cell ? cellOf(cell) : cell)))]);
    unmarked = await orderWorld("agql_imp_spread_unmarked");
    await importOrdersCsv(unmarked, rewritten((cell) => {
      const { linesHoldWholeDiscount, ...stated } = JSON.parse(cell);
      assert.equal(linesHoldWholeDiscount, true, "the export marks its lines, and the m1/v1 shape is the cell without the mark");
      return JSON.stringify(stated);
    }));
    cleared = await orderWorld("agql_imp_spread_cleared");
    await importOrdersCsv(cleared, rewritten(() => ""));

    // #9706: the same order through the import API, its line discounts already spread, and saying so.
    const posted = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/import`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        sourceIdentifier: "9706", name: "#9706", number: 9706, email: "buyer9706@example.com", currency: "USD", processedAt: "2025-10-04T16:20:00Z",
        financialStatus: "PAID", taxesIncluded: true, linesHoldWholeDiscount: true,
        lineItems: [{ title: "Item 0", quantity: 2, priceMinor: 3000, discountMinor: 2536, taxMinor: 400 }, { title: "Item 1", quantity: 1, priceMinor: 6000, discountMinor: 2264, taxMinor: 1000 }],
        shippingMinor: 1200, taxMinor: 1400, discountMinor: 4800, subtotalMinor: 8400, totalMinor: 8400,
      }),
    });
    assert.equal(posted.status, 201, await posted.text());
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); await again.done(); await unmarked.done(); await cleared.done(); });

  const noFurtherThanM1v1 = async (shop: OrderWorld, name: string, m1v1 = M1V1) => {
    const { gid } = await importedOrder(shop, name);
    const { order } = await adminGraphql(shop, `query($id: ID!) { order(id: $id) { lineItems(first: 10) { nodes {
      title discountedTotalSet { shopMoney { amount } } discountedUnitPriceSet { shopMoney { amount } } } } } }`, { id: gid });
    assert.equal(order.lineItems.nodes.length, 2, `${name} has its two lines`);
    for (const node of order.lineItems.nodes) {
      const title = node.title as keyof typeof TRUTH;
      for (const [i, field] of ["discountedTotalSet", "discountedUnitPriceSet"].entries()) {
        const shown = Math.round(Number(node[field].shopMoney.amount) * 100);
        const [truth, was] = [TRUTH[title][i]!, m1v1[title][i]!];
        assert.ok(Math.abs(shown - truth) <= Math.abs(was - truth), `${name} ${title} ${field}: ${shown} is further from ${truth} than m1/v1's ${was}`);
      }
    }
  };

  test("the first import", () => noFurtherThanM1v1(w, "#9705"));
  test("through orders/export.csv into another shop", () => noFurtherThanM1v1(again, "#9705"));
  test("through an export without the mark in its history, as m1/v1 writes it", () => noFurtherThanM1v1(unmarked, "#9705"));
  test("through an export with its history cell cleared", () => noFurtherThanM1v1(cleared, "#9705", M1V1_CLEARED));
  test("through the import API with linesHoldWholeDiscount", () => noFurtherThanM1v1(w, "#9706"));
});
