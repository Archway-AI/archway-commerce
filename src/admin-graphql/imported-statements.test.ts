// A page of imported orders reads each money field with a fixed number of SQL statements, however many orders the page holds: the rows an
// imported order's subtotals need (its lines, refunds and refund lines) are read once for the page, not once an order. m1/v1 read
// subtotalPriceSet with 3 statements for 100 orders and currentSubtotalPriceSet with 403 (4 an order); IMPSUBREV1G measured #140 at 403 and 503.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { adminGraphql, importShopify, shopifyOrder } from "../importer/shopify-order-test-support.ts";

/** Statements any pg client of this process sends while `run` runs. */
async function statements(run: () => Promise<unknown>) {
  const sent: string[] = [];
  const query = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const text = args[0];
    sent.push(typeof text === "string" ? text : String((text as { text?: string })?.text ?? ""));
    return (query as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof query;
  try { await run(); } finally { pg.Client.prototype.query = query; }
  return sent.length;
}

describe("Admin GraphQL reads a page of imported orders with a fixed number of statements", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("agql_imp_statements");
    // 40 orders, half tax-included (2 x 26.88 with 8.96 VAT inside), half tax-added (2 x 25.00 + 5.00 tax), each with one unit refunded.
    await importShopify(w, Array.from({ length: 40 }, (_, i) => i % 2
      ? shopifyOrder(9200 + i, { taxesIncluded: true, lines: [{ unit: "26.88", quantity: 2, tax: "8.96" }], shippingLine: { price: "13.44", tax: "2.24" },
        totalShipping: "13.44", totalDiscounts: "0.00", totalTax: "11.20", total: "67.20", subtotal: "53.76",
        refunds: [{ amount: "26.88", lines: [{ line: 0, quantity: 1, subtotal: "26.88", tax: "4.48" }] }] })
      : shopifyOrder(9200 + i, { taxesIncluded: false, lines: [{ unit: "25.00", quantity: 2, tax: "5.00" }], shippingLine: { price: "6.00", tax: "0.00" },
        totalShipping: "6.00", totalDiscounts: "0.00", totalTax: "5.00", total: "61.00", subtotal: "50.00",
        refunds: [{ amount: "27.50", lines: [{ line: 0, quantity: 1, subtotal: "25.00", tax: "2.50" }] }] })).flat());
    await settleBackgroundEmails();
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  const set = "{ shopMoney { amount } presentmentMoney { amount } }";
  const count = (fields: string, first: number) => statements(() => adminGraphql(w, `{ orders(first: ${first}) { nodes { id ${fields} } } }`));

  const cases = {
    subtotalPriceSet: `subtotalPriceSet ${set}`,
    currentSubtotalPriceSet: `currentSubtotalPriceSet ${set}`,
    "both subtotals": `subtotalPriceSet ${set} currentSubtotalPriceSet ${set}`,
  };
  for (const [name, fields] of Object.entries(cases)) {
    test(`${name}: as many statements for 40 orders as for 2`, async () => {
      const two = await count(fields, 2);
      const forty = await count(fields, 40);
      assert.equal(forty, two, `${forty} statements for 40 orders, ${two} for 2`);
      // m1/v1's floor for the page (the key check and the orders), and at most 3 more: the page's order lines, refunds and refund lines.
      assert.ok(forty <= 6, `${forty} statements`);
    });
  }
});
