// The refund guard that makes a renewal in tax review wait (src/orders/refund.ts) is for subscription renewals. A native order in
// the same shape (shipping, tax, an unknown shipping tax, a line in review) is a pre-0712 legacy shape no current writer makes; it is forced here by SQL.
// It refunds as on m1/v1: the shipping with no tax, and a line with the order's merchandise tax shared out by value.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { placeOrder } from "../checkout/invariants-cross-row-test-support.ts";
import { recoverHistoricalLineTaxes } from "../tax/historical-line-tax.ts";
import { orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

describe("a native order in tax review with an unknown shipping tax", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("native_review"); });
  after(async () => { await w.done(); });

  test("refunds its shipping and its lines as on m1/v1", async () => {
    // One A (20.00), one B (10.00), shipping 5.00, tax 4.55 of which 0.65 on the shipping.
    const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], { tax: 455, shippingTax: 65 });
    await w.t.pool.query("update base.cm__orders set shipping_tax_minor = null where id = $1", [order.id]);
    await w.t.pool.query("update base.cm__order_lines set tax_recovery_state = 'review' where id = $1", [order.lines[0].id]);
    const suggest = async (body: Json) => ((await w.ok("POST", `/orders/${order.number}/refunds/suggest`, body)).suggestedRefund as Json).amountMinor;
    const refund = async (body: Json) => ((await w.ok("POST", `/orders/${order.number}/refunds`, body, 201)).refund as Json).amountMinor;
    const line = { refundLineItems: [{ lineItemId: order.lines[1].id, quantity: 1, restockType: "NO_RESTOCK" }] };
    const shipping = { shipping: { fullRefund: true } };
    // The numbers m1/v1 (cd1f1bc9) answers for this order: the line 10.00 with 1.52 of the 4.55 (by value, 10.00 of 30.00), the shipping 5.00 with none.
    assert.deepEqual([await suggest(line), await suggest(shipping), await refund(line), await refund(shipping)], ["1152", "500", 1152, 500]);
  });

  // Codex SUBREV4 P2 4: a current payment-mode checkout, 30.00 of merchandise and 5.00 shipping with 4.37 tax. The session gives no line tax, so the
  // lines are pending, and the tax sweep (no breakdown to read) puts them in review. With no shipping tax in the receipt the shipping refunds 5.00, and
  // with 0.47 it refunds 5.47: the numbers m1/v1 answers.
  for (const shippingTax of [undefined, 47]) {
    test(`a native payment-mode order in tax review refunds its shipping as on m1/v1 (${shippingTax === undefined ? "no" : "a"} shipping tax in the receipt)`, async () => {
      const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], { tax: 437, ...(shippingTax === undefined ? {} : { shippingTax }) });
      await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId);
      const { rows } = await w.t.pool.query("select tax_recovery_state from base.cm__order_lines where order_id = $1", [order.id]);
      const shipping = { shipping: { fullRefund: true } };
      const suggested = ((await w.ok("POST", `/orders/${order.number}/refunds/suggest`, shipping)).suggestedRefund as Json).amountMinor;
      const refunded = ((await w.ok("POST", `/orders/${order.number}/refunds`, shipping, 201)).refund as Json).amountMinor;
      const amount = 500 + (shippingTax ?? 0);
      assert.deepEqual([rows.map((r) => r.tax_recovery_state), suggested, refunded], [["review", "review"], String(amount), amount]);
    });
  }
});
