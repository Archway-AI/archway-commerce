// Ruling 3 (Mike): the line-tax review cap (orders/line-tax-review.ts) is a cap on item tax. The shipping tax has its own cap: the shipping's
// own tax, which refunds of shipping take (refund-calc.ts calculateRefundMath). A line cleared by hand may hold no more than the order's item tax
// less its other lines'; a shipping refund then carries its whole tax, an item refund its line's, and an over-refund of either is still refused.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { placeOrder } from "../checkout/invariants-cross-row-test-support.ts";
import { recoverHistoricalLineTaxes } from "../tax/historical-line-tax.ts";
import { orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

describe("ruling 3: shipping tax is not part of the item-line tax review cap", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("ruling3"); });
  after(async () => { await w.done(); });

  /** One A (20.00), one B (10.00), shipping 5.00; tax 4.55, of which 0.65 on the shipping (the receipt says so): item tax 3.90. Both lines in review. */
  async function reviewed() {
    const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], { tax: 455, shippingTax: 65 });
    await recoverHistoricalLineTaxes(w.db, w.stripe, w.shop.orgId);
    const { rows } = await w.t.pool.query("select tax_recovery_state as state, shipping_tax_minor::int as ship from base.cm__order_lines l join base.cm__orders o on o.id = l.order_id where l.order_id = $1", [order.id]);
    assert.deepEqual(rows, [{ state: "review", ship: 65 }, { state: "review", ship: 65 }]);
    const [a, b] = order.lines;
    return { order, a: a.id, b: b.id };
  }
  const clear = (orderId: string, lineId: string, taxMinor: number) => w.admin("POST", `/orders/${orderId}/lines/${lineId}/clear-tax-review`, { taxMinor, reason: "Stripe receipt" });
  const refund = (number: number, body: Json) => w.admin("POST", `/orders/${number}/refunds`, body);

  test("a line may hold the item tax its other lines leave, never the shipping's", async () => {
    const { order, a, b } = await reviewed();
    assert.equal((await clear(order.id, b, 130)).status, 200);
    // 4.55 less B's 1.30 is 3.25, but 0.65 of it is the shipping's: A may hold 2.60 at most.
    const over = await clear(order.id, a, 325);
    assert.equal(over.status, 409, JSON.stringify(over.json));
    assert.match(JSON.stringify(over.json), /can hold at most 260, not 325/);
    assert.equal((await clear(order.id, a, 261)).status, 409);
    assert.equal((await clear(order.id, a, 260)).status, 200);
  });

  test("the shipping refund carries its whole tax and the item refunds theirs; over-refunding either is refused", async () => {
    const { order, a, b } = await reviewed();
    assert.equal((await clear(order.id, b, 130)).status, 200);
    assert.equal((await clear(order.id, a, 260)).status, 200);
    const shipping = await refund(order.number, { shipping: { fullRefund: true } });
    assert.equal(shipping.status, 201, JSON.stringify(shipping.json));
    assert.equal((shipping.json.refund as Json).amountMinor, 565);
    const again = await refund(order.number, { shipping: { amountMinor: 1 } });
    assert.equal(again.status, 409, JSON.stringify(again.json));
    const item = (lineItemId: string) => ({ refundLineItems: [{ lineItemId, quantity: 1, restockType: "NO_RESTOCK" }] });
    const refundA = await refund(order.number, item(a));
    assert.equal(refundA.status, 201, JSON.stringify(refundA.json));
    assert.equal((refundA.json.refund as Json).amountMinor, 2260);
    const refundB = await refund(order.number, item(b));
    assert.equal(refundB.status, 201, JSON.stringify(refundB.json));
    assert.equal((refundB.json.refund as Json).amountMinor, 1130);
    const twice = await refund(order.number, item(a));
    assert.equal(twice.status, 409, JSON.stringify(twice.json));
    const { rows: [o] } = await w.t.pool.query("select refunded_minor::int as refunded, captured_minor::int as captured from base.cm__orders where id = $1", [order.id]);
    assert.deepEqual(o, { refunded: 3955, captured: 3955 });
  });

  test("the item refunds first, then the shipping: the shipping still carries its 0.65", async () => {
    const { order, a, b } = await reviewed();
    assert.equal((await clear(order.id, b, 130)).status, 200);
    assert.equal((await clear(order.id, a, 260)).status, 200);
    const both = await refund(order.number, { refundLineItems: [a, b].map((lineItemId) => ({ lineItemId, quantity: 1, restockType: "NO_RESTOCK" })) });
    assert.equal(both.status, 201, JSON.stringify(both.json));
    assert.equal((both.json.refund as Json).amountMinor, 3390);
    const shipping = await refund(order.number, { shipping: { fullRefund: true } });
    assert.equal(shipping.status, 201, JSON.stringify(shipping.json));
    assert.equal((shipping.json.refund as Json).amountMinor, 565);
  });
});
