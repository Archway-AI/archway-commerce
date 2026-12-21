// What Admin GraphQL and the orders/updated webhook show of an order imported from a Shopify bulk export, against Shopify's rules worked by hand
// from each order's own figures.
//
// currentSubtotalPriceSet (current_subtotal_price): "the sum of the prices for all line items after discounts and returns", with the tax inside
// on a taxesIncluded order. A refund's line items take their subtotal off (Shopify's RefundLineItem.subtotalSet: the units after their discount,
// with the tax inside on a tax-included order); a refund of an amount alone, or of shipping, takes nothing off the line items.
//
// A LineItem's prices hold their tax on a taxesIncluded order, as Shopify lists them: originalUnitPriceSet is the unit as listed,
// originalTotalSet the units, totalDiscountSet the line's discount, discountedTotalSet the units less it, discountedUnitPriceSet that a unit.
// The webhook's line_items price and total_discount are the same figures. A FulfillmentLineItem's totals are the shipped units at that price.
//
// subtotalPriceSet (subtotal_price) is the line items after their discounts, before shipping: a shipping discount is not taken off it, whether or
// not the order's totalDiscountsSet counts it (a total adds up either way: with the shipping before its discount and the discount counted, or
// with the shipping after it and the discount left out). totalDiscountsSet keeps the figure Shopify gave.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { synthesize } from "../../scripts/verify/oracle/synthetic.ts";
import { adminGraphql, importedOrder, importShopify, shopifyOrder, webhookOf } from "../importer/shopify-order-test-support.ts";

type Json = Record<string, any>;

describe("an imported Shopify order's money on Admin GraphQL and the order webhook", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("agql_imp_money");
    const synth = synthesize().bulk as Json[];
    const of = (name: string) => { const o = synth.find((r) => r.name === name)!; return [o, ...synth.filter((r) => r.__parentId === o.id)]; };
    const taxAdded = { taxesIncluded: false, lines: [{ unit: "25.00", quantity: 2, tax: "5.00" }], shippingLine: { price: "6.00", tax: "0.00" },
      totalShipping: "6.00", totalDiscounts: "0.00", totalTax: "5.00", total: "61.00", subtotal: "50.00" };
    await importShopify(w, [
      // 2 x 25.00 with 8.33 VAT inside, shipping 6.00 with 1.00 inside; one unit refunded for 25.00 with its 4.17 VAT.
      ...shopifyOrder(9001, { taxesIncluded: true, lines: [{ unit: "25.00", quantity: 2, tax: "8.33" }], shippingLine: { price: "6.00", tax: "1.00" },
        totalShipping: "6.00", totalDiscounts: "0.00", totalTax: "9.33", total: "56.00", subtotal: "50.00",
        refunds: [{ amount: "25.00", lines: [{ line: 0, quantity: 1, subtotal: "25.00", tax: "4.17" }] }] }),
      // The synthetic export's #1003: 18.00 + 2 x 12.50 = 43.00 tax added; one 12.50 book refunded with its 1.11 tax.
      ...of("#1003"),
      // A refund of an amount alone, and one of the shipping alone: the line items stay 50.00.
      ...shopifyOrder(9011, { ...taxAdded, refunds: [{ amount: "10.00" }] }),
      ...shopifyOrder(9012, { ...taxAdded, refunds: [{ amount: "6.00", shipping: { subtotal: "6.00", tax: "0.00" } }] }),
      // Tax added, 2 x 30.00 less a 6.00 line discount = 54.00 (+ 5.40 tax): one unit refunded for its 27.00 after the discount.
      ...shopifyOrder(9013, { taxesIncluded: false, lines: [{ unit: "30.00", quantity: 2, tax: "5.40", discount: "6.00" }], shippingLine: { price: "6.00", tax: "0.00" },
        totalShipping: "6.00", totalDiscounts: "6.00", totalTax: "5.40", total: "65.40", subtotal: "54.00",
        refunds: [{ amount: "29.70", lines: [{ line: 0, quantity: 1, subtotal: "27.00", tax: "2.70" }] }] }),
      // VAT inside, 2 x 30.00 less 6.00 = 54.00 with 9.00 VAT, shipping 6.00 with 1.00: one unit refunded for 27.00 with its 4.50 VAT.
      ...shopifyOrder(9014, { taxesIncluded: true, lines: [{ unit: "30.00", quantity: 2, tax: "9.00", discount: "6.00" }], shippingLine: { price: "6.00", tax: "1.00" },
        totalShipping: "6.00", totalDiscounts: "6.00", totalTax: "10.00", total: "60.00", subtotal: "54.00",
        refunds: [{ amount: "27.00", lines: [{ line: 0, quantity: 1, subtotal: "27.00", tax: "4.50" }] }] }),
      // Three refunds in a row, tax added: 3 x 20.00 + 6.00 tax + 5.00 shipping. A unit; a unit and the shipping; 3.00 of goodwill: 20.00 left.
      ...shopifyOrder(9015, { taxesIncluded: false, lines: [{ unit: "20.00", quantity: 3, tax: "6.00" }], shippingLine: { price: "5.00", tax: "0.00" },
        totalShipping: "5.00", totalDiscounts: "0.00", totalTax: "6.00", total: "71.00", subtotal: "60.00",
        refunds: [{ amount: "22.00", lines: [{ line: 0, quantity: 1, subtotal: "20.00", tax: "2.00" }] },
          { amount: "27.00", lines: [{ line: 0, quantity: 1, subtotal: "20.00", tax: "2.00" }], shipping: { subtotal: "5.00", tax: "0.00" } }, { amount: "3.00" }] }),
      // Two refunds in a row, VAT inside: 3 x 24.00 with 12.00 VAT, shipping 6.00 with 1.00. A unit; a unit and the shipping: 24.00 left.
      ...shopifyOrder(9016, { taxesIncluded: true, lines: [{ unit: "24.00", quantity: 3, tax: "12.00" }], shippingLine: { price: "6.00", tax: "1.00" },
        totalShipping: "6.00", totalDiscounts: "0.00", totalTax: "13.00", total: "78.00", subtotal: "72.00",
        refunds: [{ amount: "24.00", lines: [{ line: 0, quantity: 1, subtotal: "24.00", tax: "4.00" }] },
          { amount: "30.00", lines: [{ line: 0, quantity: 1, subtotal: "24.00", tax: "4.00" }], shipping: { subtotal: "6.00", tax: "1.00" } }] }),
      // #9001 with the unit returned and 5.00 kept as a fee: the refund states 25.00 with 4.17 VAT and pays 20.00; Shopify's total holds the fee
      // (56.00 + 5.00). The unit is no longer the order's: 25.00 left.
      ...shopifyOrder(9017, { taxesIncluded: true, lines: [{ unit: "25.00", quantity: 2, tax: "8.33" }], shippingLine: { price: "6.00", tax: "1.00" },
        totalShipping: "6.00", totalDiscounts: "0.00", totalTax: "9.33", total: "61.00", subtotal: "50.00",
        refunds: [{ amount: "20.00", lines: [{ line: 0, quantity: 1, subtotal: "25.00", tax: "4.17", restock: "RETURN" }] }] }),
      // #9001 with the unit returned and the refund paying 3.00 of its stated 25.00 with 4.17 VAT (22.00 kept, in Shopify's total: 56.00 + 22.00):
      // the refund row holds the 3.00 of tax it paid, the order's history the 1.17 it stated beyond. The unit is gone: 25.00 left.
      ...shopifyOrder(9018, { taxesIncluded: true, lines: [{ unit: "25.00", quantity: 2, tax: "8.33" }], shippingLine: { price: "6.00", tax: "1.00" },
        totalShipping: "6.00", totalDiscounts: "0.00", totalTax: "9.33", total: "78.00", subtotal: "50.00",
        refunds: [{ amount: "3.00", lines: [{ line: 0, quantity: 1, subtotal: "25.00", tax: "4.17", restock: "RETURN" }] }] }),
      // VAT inside, 2 x 26.88 with 8.96 VAT, shipping 13.44 with 2.24: shipped.
      ...shopifyOrder(9002, { taxesIncluded: true, lines: [{ unit: "26.88", quantity: 2, tax: "8.96" }], shippingLine: { price: "13.44", tax: "2.24" },
        totalShipping: "13.44", totalDiscounts: "0.00", totalTax: "11.20", total: "67.20", subtotal: "53.76", fulfilled: true }),
      // Tax added, 1 x 50.00 + 5.00 tax, free shipping: the 10.00 shipping line is discounted to 0.00. #9104 counts the 10.00 in its discounts
      // (shipping 10.00 before the discount, total 50.00 - 10.00 + 10.00 + 5.00 = 55.00); #9105 leaves it out (shipping 0.00, total 55.00).
      ...shopifyOrder(9104, { taxesIncluded: false, lines: [{ unit: "50.00", quantity: 1, tax: "5.00" }], shippingLine: { price: "10.00", discounted: "0.00", tax: "0.00" },
        totalShipping: "10.00", totalDiscounts: "10.00", totalTax: "5.00", total: "55.00", subtotal: "50.00" }),
      ...shopifyOrder(9105, { taxesIncluded: false, lines: [{ unit: "50.00", quantity: 1, tax: "5.00" }], shippingLine: { price: "10.00", discounted: "0.00", tax: "0.00" },
        totalShipping: "0.00", totalDiscounts: "0.00", totalTax: "5.00", total: "55.00", subtotal: "50.00" }),
      // Tax added, a 5.00 line discount and free shipping left out of the discounts: 50.00 - 5.00 + 0.00 + 4.50 = 49.50, line items 45.00.
      ...shopifyOrder(9107, { taxesIncluded: false, lines: [{ unit: "50.00", quantity: 1, tax: "4.50", discount: "5.00" }], shippingLine: { price: "10.00", discounted: "0.00", tax: "0.00" },
        totalShipping: "0.00", totalDiscounts: "5.00", totalTax: "4.50", total: "49.50", subtotal: "45.00" }),
      // VAT inside, 1 x 60.00 with 10.00 VAT, free shipping counted in the discounts: 60.00 - 6.00 + 6.00 = 60.00.
      ...shopifyOrder(9106, { taxesIncluded: true, lines: [{ unit: "60.00", quantity: 1, tax: "10.00" }], shippingLine: { price: "6.00", discounted: "0.00", tax: "0.00" },
        totalShipping: "6.00", totalDiscounts: "6.00", totalTax: "10.00", total: "60.00", subtotal: "60.00" }),
    ]);
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  /** The subtotals Admin GraphQL and the webhook show, each as [presentment, shop] amounts. */
  const subtotals = async (name: string) => {
    const { legacy, gid } = await importedOrder(w, name);
    const set = "{ shopMoney { amount } presentmentMoney { amount } }";
    const g = (await adminGraphql(w, `query($id: ID!) { order(id: $id) { subtotalPriceSet ${set} currentSubtotalPriceSet ${set} } }`, { id: gid })).order;
    const hook = await webhookOf(w, legacy);
    const gset = (s: Json) => [Number(s.presentmentMoney.amount).toFixed(2), Number(s.shopMoney.amount).toFixed(2)];
    const hset = (s: Json) => [s.presentment_money.amount, s.shop_money.amount];
    return {
      graphql: { subtotal: gset(g.subtotalPriceSet), current: gset(g.currentSubtotalPriceSet) },
      webhook: { subtotal: hset(hook.subtotal_price_set), current: hset(hook.current_subtotal_price_set), currentPrice: hook.current_subtotal_price },
    };
  };
  const expectSubtotals = async (name: string, subtotal: string, current: string) => {
    const s = await subtotals(name);
    assert.deepEqual(s.graphql, { subtotal: [subtotal, subtotal], current: [current, current] }, `${name} on Admin GraphQL`);
    assert.deepEqual(s.webhook, { subtotal: [subtotal, subtotal], current: [current, current], currentPrice: current }, `${name} on the orders/updated webhook`);
  };

  describe("the current subtotal takes the refunded line items off", () => {
    test("#9001, VAT inside, one of two units refunded: 50.00, then 25.00", () => expectSubtotals("#9001", "50.00", "25.00"));
    test("#1003, tax added, a 12.50 line refunded: 43.00, then 30.50", () => expectSubtotals("#1003", "43.00", "30.50"));
    test("#9011, a refund of an amount alone takes nothing off: 50.00, then 50.00", () => expectSubtotals("#9011", "50.00", "50.00"));
    test("#9012, a refund of the shipping takes nothing off: 50.00, then 50.00", () => expectSubtotals("#9012", "50.00", "50.00"));
    test("#9013, tax added, discounted units: 54.00, then 27.00", () => expectSubtotals("#9013", "54.00", "27.00"));
    test("#9014, VAT inside, discounted units: 54.00, then 27.00", () => expectSubtotals("#9014", "54.00", "27.00"));
    test("#9015, tax added, three refunds in a row: 60.00, then 20.00", () => expectSubtotals("#9015", "60.00", "20.00"));
    test("#9016, VAT inside, two refunds in a row: 72.00, then 24.00", () => expectSubtotals("#9016", "72.00", "24.00"));
    test("#9017, VAT inside, a unit returned with a 5.00 fee kept: 50.00, then 25.00", () => expectSubtotals("#9017", "50.00", "25.00"));
    test("#9018, VAT inside, a unit returned for 3.00, less than its stated VAT: 50.00, then 25.00", () => expectSubtotals("#9018", "50.00", "25.00"));
  });

  describe("a shipping discount is not taken off the line items", () => {
    /** The subtotals, and the total discount Admin GraphQL and the webhook show. */
    const withDiscounts = async (name: string, subtotal: string, discounts: string) => {
      await expectSubtotals(name, subtotal, subtotal);
      const { legacy, gid } = await importedOrder(w, name);
      const g = (await adminGraphql(w, "query($id: ID!) { order(id: $id) { totalDiscountsSet { shopMoney { amount } presentmentMoney { amount } } } }", { id: gid })).order;
      const hook = await webhookOf(w, legacy);
      assert.deepEqual([Number(g.totalDiscountsSet.presentmentMoney.amount).toFixed(2), Number(g.totalDiscountsSet.shopMoney.amount).toFixed(2), hook.total_discounts],
        [discounts, discounts, discounts], `${name} total discounts`);
    };
    test("#9104, tax added, free shipping counted in the discounts: 50.00, with 10.00 of discounts", () => withDiscounts("#9104", "50.00", "10.00"));
    test("#9105, tax added, free shipping left out of the discounts: 50.00, with none", () => withDiscounts("#9105", "50.00", "0.00"));
    test("#9107, tax added, a line discount and free shipping left out of the discounts: 45.00, with 5.00 of discounts", () => withDiscounts("#9107", "45.00", "5.00"));
    test("#9106, VAT inside, free shipping counted in the discounts: 60.00, with 6.00 of discounts", () => withDiscounts("#9106", "60.00", "6.00"));
  });

  describe("a line item's prices are Shopify's", () => {
    /** Each line item's five prices on Admin GraphQL, and its price and discount on the webhook, as amounts; with shop money equal to presentment. */
    const linePrices = async (name: string) => {
      const { legacy, gid } = await importedOrder(w, name);
      const set = "{ shopMoney { amount } presentmentMoney { amount } }";
      const fields = `originalUnitPriceSet ${set} originalTotalSet ${set} discountedUnitPriceSet ${set} discountedTotalSet ${set} totalDiscountSet ${set}`;
      const order = (await adminGraphql(w, `query($id: ID!) { order(id: $id) { lineItems(first: 10) { nodes { quantity ${fields} } }
        fulfillments(first: 5) { fulfillmentLineItems(first: 10) { nodes { quantity originalTotalSet ${set} discountedTotalSet ${set} lineItem { ${fields} } } } } } }`, { id: gid })).order;
      const amount = (s: Json) => { assert.equal(Number(s.shopMoney.amount), Number(s.presentmentMoney.amount)); return Number(s.presentmentMoney.amount).toFixed(2); };
      const prices = (l: Json) => ({ unit: amount(l.originalUnitPriceSet), total: amount(l.originalTotalSet), discountedUnit: amount(l.discountedUnitPriceSet),
        discountedTotal: amount(l.discountedTotalSet), discount: amount(l.totalDiscountSet) });
      const hook = await webhookOf(w, legacy);
      return {
        lines: order.lineItems.nodes.map((l: Json) => ({ quantity: l.quantity, ...prices(l) })),
        shipped: order.fulfillments.flatMap((f: Json) => f.fulfillmentLineItems.nodes.map((l: Json) => ({
          quantity: l.quantity, total: amount(l.originalTotalSet), discountedTotal: amount(l.discountedTotalSet), line: prices(l.lineItem) }))),
        webhook: hook.line_items.map((l: Json) => ({ quantity: l.quantity, price: l.price, discount: l.total_discount })),
      };
    };

    test("#9002, VAT inside: 26.88 a unit, 53.76 for two, as listed; shipped at 53.76", async () => {
      const line = { unit: "26.88", total: "53.76", discountedUnit: "26.88", discountedTotal: "53.76", discount: "0.00" };
      assert.deepEqual(await linePrices("#9002"), {
        lines: [{ quantity: 2, ...line }], shipped: [{ quantity: 2, total: "53.76", discountedTotal: "53.76", line }], webhook: [{ quantity: 2, price: "26.88", discount: "0.00" }],
      });
    });
    test("#9014, VAT inside, 6.00 off two units of 30.00: 60.00, less 6.00, 54.00, 27.00 a unit", async () => {
      assert.deepEqual(await linePrices("#9014"), {
        lines: [{ quantity: 2, unit: "30.00", total: "60.00", discountedUnit: "27.00", discountedTotal: "54.00", discount: "6.00" }], shipped: [],
        webhook: [{ quantity: 2, price: "30.00", discount: "6.00" }],
      });
    });
    test("#9001, VAT inside, a line the importer keeps as two rows (8.33 VAT does not split evenly): 25.00 a unit on each", async () => {
      const unit = { quantity: 1, unit: "25.00", total: "25.00", discountedUnit: "25.00", discountedTotal: "25.00", discount: "0.00" };
      assert.deepEqual(await linePrices("#9001"), { lines: [unit, unit], shipped: [], webhook: [{ quantity: 1, price: "25.00", discount: "0.00" }, { quantity: 1, price: "25.00", discount: "0.00" }] });
    });
    test("#9013, tax added: the prices as listed, without the tax (unchanged)", async () => {
      assert.deepEqual((await linePrices("#9013")).lines, [{ quantity: 2, unit: "30.00", total: "60.00", discountedUnit: "27.00", discountedTotal: "54.00", discount: "6.00" }]);
    });
  });
});
