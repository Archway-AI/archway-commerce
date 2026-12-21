// The subtotal Admin GraphQL and the orders/updated webhook show of an imported order whose discount holds free shipping.
//
// Shopify's orders CSV export states the order's Subtotal ("the order's subtotal before shipping and taxes": the line items after their
// discounts). Its Discount Amount is every discount on the order, a free-shipping code's too, and its Shipping is the shipping either before that
// discount (#9241) or after it (#9246, as scripts/oracle/export.ts reads it). Either way the subtotal is the stated one: a shipping discount is
// not the line items'. On a tax-included order the Subtotal holds the tax: its Total is the Subtotal and the shipping charged, with no tax on top
// (#9247: 60.00 = 60.00 + 10.00 - 10.00 of free shipping; #9248: 60.00 = 60.00 + 0.00). The current subtotal is the subtotal less what refunds
// gave back for line items; the CSV's Refunded Amount is an amount alone, which takes nothing off (#9250).
//
// An order imported before the importer kept the Subtotal (a file without the column), or from a file whose figures do not agree with its
// Subtotal, has no stated subtotal, and its shipping lines do not say what their discount was. Nothing says how much of its discount was off the
// shipping, so each surface shows what m1/v1 showed: Admin GraphQL the line items before the discount (50.00), the webhook after it (40.00).
//
// A bulk export's shipping line says its discount in discountedPriceSet, or in its discountAllocations when the file leaves the price out (#9261).
//
// Archway's own orders/export.csv states the lines less the whole discount in its Subtotal column; an order imported again from it keeps the
// subtotal its history carries (#9241 again) or reads its shipping lines (#9263), not that column.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { parseCsv } from "../importer/csv.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { adminGraphql, importedOrder, importOrdersCsv, importShopify, shopifyOrder, webhookOf } from "../importer/shopify-order-test-support.ts";

type Json = Record<string, any>;

const HEADER = ["Name", "Id", "Email", "Financial Status", "Fulfillment Status", "Currency", "Created at", "Subtotal", "Shipping", "Shipping Method", "Taxes", "Total",
  "Discount Code", "Discount Amount", "Refunded Amount", "Lineitem quantity", "Lineitem name", "Lineitem price", "Lineitem discount", "Tax 1 Name", "Tax 1 Value"];
type CsvOrder = {
  n: number; subtotal?: string; shipping: string; taxes: string; total: string; code: string; discount: string; refunded?: string;
  line: { quantity: number; price: string; discount?: string; tax: string };
};
/** One order as Shopify's orders export lists it: one line, its order columns on the line's row. A subtotal left out leaves the cell empty. */
const csvRow = (o: CsvOrder) => [
  `#${o.n}`, String(o.n), `buyer${o.n}@example.com`, o.refunded ? "partially_refunded" : "paid", "unfulfilled", "USD", "2025-10-04 16:20:00 +0000",
  o.subtotal ?? "", o.shipping, "Standard", o.taxes, o.total, o.code, o.discount, o.refunded ?? "0.00",
  String(o.line.quantity), `Item ${o.n}`, o.line.price, o.line.discount ?? "0.00", "Tax", o.line.tax,
].join(",");

/** #9241: one line of 50.00, 5.00 tax added, 10.00 shipping before a FREESHIP discount of 10.00. */
const freeShipping = { shipping: "10.00", taxes: "5.00", total: "55.00", code: "FREESHIP", discount: "10.00", line: { quantity: 1, price: "50.00", tax: "5.00" } };

describe("the subtotal of an imported order with free shipping, on Admin GraphQL and the order webhook", () => {
  let w: OrderWorld;
  /** A second shop, which imports what the first exports to orders/export.csv. */
  let again: OrderWorld;
  /** A third shop, which imports the same export with its history cells cleared, as the importer's history conflict error tells the merchant to. */
  let cleared: OrderWorld;
  before(async () => {
    w = await orderWorld("agql_imp_freeship");
    await importOrdersCsv(w, [HEADER.join(","), ...[
      { n: 9241, ...freeShipping, subtotal: "50.00" },
      // The Shipping after its discount: 55.00 = 50.00 + 0.00 + 5.00.
      { n: 9246, ...freeShipping, subtotal: "50.00", shipping: "0.00" },
      // VAT inside: 60.00 with 10.00 VAT, the shipping 10.00 before its discount, then after it.
      { n: 9247, subtotal: "60.00", shipping: "10.00", taxes: "10.00", total: "60.00", code: "FREESHIP", discount: "10.00", line: { quantity: 1, price: "60.00", tax: "10.00" } },
      { n: 9248, subtotal: "60.00", shipping: "0.00", taxes: "10.00", total: "60.00", code: "FREESHIP", discount: "10.00", line: { quantity: 1, price: "60.00", tax: "10.00" } },
      // A 6.00 line discount beside free shipping: 2 x 30.00 less 6.00 = 54.00; 59.40 = 54.00 + 10.00 - 10.00 + 5.40.
      { n: 9249, subtotal: "54.00", shipping: "10.00", taxes: "5.40", total: "59.40", code: "FREESHIP", discount: "16.00", line: { quantity: 2, price: "30.00", discount: "6.00", tax: "5.40" } },
      // 20.00 of the order refunded, as the export says it: an amount alone.
      { n: 9250, ...freeShipping, subtotal: "50.00", refunded: "20.00" },
      // No free shipping: SAVE10 takes 10.00 off the line items, its Lineitem discount.
      { n: 9251, subtotal: "40.00", shipping: "10.00", taxes: "4.00", total: "54.00", code: "SAVE10", discount: "10.00", line: { quantity: 1, price: "50.00", discount: "10.00", tax: "4.00" } },
      // The same Subtotal with a Lineitem discount of 0.00: the line says it had none, the Subtotal that it had 10.00. A free-shipping order with
      // a wrong Subtotal states the same columns (IMPSUBREV3G #9312), so neither is believed.
      { n: 9256, subtotal: "40.00", shipping: "10.00", taxes: "4.00", total: "54.00", code: "SAVE10", discount: "10.00", line: { quantity: 1, price: "50.00", tax: "4.00" } },
      // A Subtotal above the line items, and one below what the discount allows: the file's figures do not agree.
      { n: 9252, ...freeShipping, subtotal: "60.00" },
      { n: 9255, ...freeShipping, subtotal: "30.00" },
      // No Subtotal, as every order imported from a CSV before the importer kept it.
      { n: 9253, ...freeShipping },
      { n: 9254, ...freeShipping, shipping: "0.00" },
    ].map(csvRow)].join("\n") + "\n");
    const taxAdded = { taxesIncluded: false, lines: [{ unit: "50.00", quantity: 1, tax: "5.00" }], totalShipping: "10.00", totalDiscounts: "10.00", totalTax: "5.00", total: "55.00", subtotal: "50.00" };
    await importShopify(w, [
      ...shopifyOrder(9261, { ...taxAdded, shippingLine: { price: "10.00", discounted: null, allocated: "10.00", tax: "0.00" } }),
      ...shopifyOrder(9262, { ...taxAdded, subtotal: undefined, shippingLine: { price: "10.00", discounted: null, tax: "0.00" } }),
      // The same order with Shopify's subtotalPriceSet: the subtotal says how much of the discount was the line items'.
      ...shopifyOrder(9264, { ...taxAdded, shippingLine: { price: "10.00", discounted: null, tax: "0.00" } }),
      ...shopifyOrder(9263, { ...taxAdded, shippingLine: { price: "10.00", discounted: "0.00", tax: "0.00" } }),
    ]);
    again = await orderWorld("agql_imp_freeship_again");
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/export.csv`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    assert.equal(res.status, 200);
    const [head, ...rows] = (await res.text()).trimEnd().split("\n");
    await importOrdersCsv(again, [head, ...rows.filter((r) => /^#92(41|63),/.test(r))].join("\n") + "\n");
    cleared = await orderWorld("agql_imp_freeship_cleared");
    const [columns, ...records] = parseCsv([head, ...rows].join("\n") + "\n");
    const history = columns!.indexOf("Archway History");
    const kept = records.filter((r) => r[0] === "#9241" || r[0] === "#9263").map((r) => r.map((cell, i) => (i === history ? "" : cell)));
    await importOrdersCsv(cleared, [columns!, ...kept].map((r) => r.map((cell) => `"${cell.replaceAll('"', '""')}"`).join(",")).join("\n") + "\n");
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); await again.done(); await cleared.done(); });

  /** The subtotal and current subtotal Admin GraphQL and the webhook show, each as its presentment and shop amounts. */
  const shown = async (name: string, shop = w) => {
    const { legacy, gid } = await importedOrder(shop, name);
    const set = "{ shopMoney { amount } presentmentMoney { amount } }";
    const g = (await adminGraphql(shop, `query($id: ID!) { order(id: $id) { subtotalPriceSet ${set} currentSubtotalPriceSet ${set} } }`, { id: gid })).order;
    const hook = await webhookOf(shop, legacy);
    const gset = (s: Json) => [Number(s.presentmentMoney.amount).toFixed(2), Number(s.shopMoney.amount).toFixed(2)];
    const hset = (s: Json) => [s.presentment_money.amount, s.shop_money.amount];
    return {
      graphql: { subtotal: gset(g.subtotalPriceSet), current: gset(g.currentSubtotalPriceSet) },
      hook: { subtotal: hset(hook.subtotal_price_set), current: hset(hook.current_subtotal_price_set), subtotalPrice: hook.subtotal_price, currentPrice: hook.current_subtotal_price },
    };
  };
  const expect = async (name: string, graphql: string, hook = graphql, shop = w) => {
    const s = await shown(name, shop);
    assert.deepEqual(s.graphql, { subtotal: [graphql, graphql], current: [graphql, graphql] }, `${name} on Admin GraphQL`);
    assert.deepEqual(s.hook, { subtotal: [hook, hook], current: [hook, hook], subtotalPrice: hook, currentPrice: hook }, `${name} on the orders/updated webhook`);
  };

  test("CSV #9241, the Shipping before the discount: 50.00, the stated Subtotal", () => expect("#9241", "50.00"));
  test("CSV #9246, the Shipping after the discount: 50.00", () => expect("#9246", "50.00"));
  test("CSV, VAT inside, the Shipping before the discount: 60.00, the Subtotal with its VAT", () => expect("#9247", "60.00"));
  test("CSV, VAT inside, the Shipping after the discount: 60.00", () => expect("#9248", "60.00"));
  test("CSV, a line discount beside free shipping: 54.00", () => expect("#9249", "54.00"));
  test("CSV, partly refunded: an amount alone takes nothing off the line items, 50.00", () => expect("#9250", "50.00"));
  test("CSV, no free shipping: 40.00 after SAVE10", () => expect("#9251", "40.00"));
  test("CSV whose Subtotal and Lineitem discount disagree: m1/v1's figures", () => expect("#9256", "50.00", "40.00"));
  test("CSV whose Subtotal disagrees with its figures: m1/v1's figures, 50.00 on Admin GraphQL and 40.00 on the webhook", () => expect("#9252", "50.00", "40.00"));
  test("CSV whose Subtotal is below what its discount allows: m1/v1's figures", () => expect("#9255", "50.00", "40.00"));
  test("CSV without a Subtotal, the Shipping before the discount: m1/v1's figures", () => expect("#9253", "50.00", "40.00"));
  test("CSV without a Subtotal, the Shipping after the discount: m1/v1's figures", () => expect("#9254", "50.00", "40.00"));
  test("bulk, the shipping line's discount in its discountAllocations only: 50.00", () => expect("#9261", "50.00"));
  test("bulk, a shipping line that does not say its discount, and no subtotalPriceSet: m1/v1's figures", () => expect("#9262", "50.00", "40.00"));
  test("bulk, a shipping line that does not say its discount, with Shopify's subtotalPriceSet: 50.00", () => expect("#9264", "50.00"));
  test("bulk, the shipping line after its discount: 50.00", () => expect("#9263", "50.00"));
  test("through orders/export.csv into another shop: the CSV order keeps its stated 50.00", () => expect("#9241", "50.00", "50.00", again));
  test("through orders/export.csv into another shop: the bulk order reads its shipping lines, 50.00, not the export's Subtotal", () => expect("#9263", "50.00", "50.00", again));
  // Archway's export states 40.00 in Subtotal (the lines less the whole discount); it is not Shopify's figure, with or without the history cell.
  test("export with its history cell cleared, the CSV order: m1/v1's figures, not the export's Subtotal", () => expect("#9241", "50.00", "40.00", cleared));
  test("export with its history cell cleared, the bulk order: m1/v1's figures", () => expect("#9263", "50.00", "40.00", cleared));
});
