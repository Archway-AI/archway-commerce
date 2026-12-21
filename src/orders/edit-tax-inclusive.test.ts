import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, asc, eq } from "drizzle-orm";
import { chargeObject, deliver, stripeEvent } from "../checkout/test-support.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { withOrg } from "../db/org-scope.ts";
import { orderLines, orders, shops } from "../db/schema.ts";
import { quoteOrderTax } from "../tax/order-tax.ts";
import { editOrder } from "./edit.ts";
import { editSaleLines } from "./edit-sale-lines.ts";
import { calculateRefundMath } from "./refund-calc.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";

describe("native inclusive order edits", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("editincl", { stockA: 50 });
    await w.db.update(shops).set({ pricesIncludeTax: true, taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxRateBps = 1000;
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  test("a quote exceeding the inclusive price cannot write an edit", async (t) => {
    const { orgId, A, B } = w.shop;
    const order = await w.place([{ variant: B, quantity: 1 }], { tax: 136, shippingTax: 45 });
    const { taxRateBps, taxAmount } = w.stripe;
    t.after(() => { Object.assign(w.stripe, { taxRateBps, taxAmount }); });
    w.stripe.taxRateBps = null;
    w.stripe.taxAmount = 2001;
    await assert.rejects(withOrg(orgId, () => editOrder(w.db, w.stripe, orgId, order.id, { by: "admin", note: null,
      ops: [{ op: "add", variantId: A.id, quantity: 1 }] }, new Date())), /does not fit inside/);
    const lines = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
    assert.deepEqual(lines.map(l => l.variantId), [B.id]);
  });

  for (const staged of [false, true]) test(`${staged ? "staged" : "direct"} additions store two net rows and refund the quoted gross once`, async () => {
    const { orgId, A, B } = w.shop;
    const order = await w.place([{ variant: B, quantity: 1 }], { tax: 136, shippingTax: 45 });
    assert.deepEqual([order.source, order.taxesIncluded, order.totalMinor], [null, true, 1500n]);
    const editId = await withOrg(orgId, async () => {
      if (!staged) {
        const { edit } = await editOrder(w.db, w.stripe, orgId, order.id, { by: "admin", note: null,
          ops: [{ op: "add", variantId: A.id, quantity: 3 }] }, new Date());
        assert.deepEqual([edit.priceDifferenceMinor, edit.taxDifferenceMinor], [6000n, 545n]);
        assert.deepEqual(editSaleLines(edit.changes), [{ reference: edit.changes[0].lineId, net: 5455n, tax: 545n }]);
        return edit.id;
      }
      const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "admin" }, 201);
      const path = `/edit-sessions/${calculatedOrder.id}`;
      const result = await w.ok("POST", path + "/variants", { variantId: A.id, quantity: 3 }, 201);
      const totals = result.calculatedOrder.totals;
      assert.deepEqual([totals.differenceMinor, totals.taxDifferenceMinor, totals.totalMinor], ["6000", "545", "7500"]);
      const { orderEdit } = await w.ok("POST", path + "/commit", { collectBalance: "payment_link" }, 201);
      const link = [...w.stripe.sessions.entries()].find(([, v]) => v.params.metadata?.order_edit_id === orderEdit.id)!;
      assert.equal(link[1].params.line_items?.[0].price_data?.unit_amount, 6000);
      const paid = stripeEvent("checkout.session.completed", { id: link[0], object: "checkout.session", metadata: link[1].params.metadata,
        payment_status: "paid", status: "complete", amount_total: 6000, currency: "cad", payment_intent: "pi_tax_inclusive_edit" });
      assert.equal((await deliver(w.app, orgId, paid)).status, 200);
      return String(orderEdit.id);
    });
    const call = w.stripe.taxCalls.at(-1)!;
    assert.deepEqual(call.line_items?.map(l => [l.amount, l.tax_behavior]), [[6000, "inclusive"]]);
    assert.equal(call.shipping_cost?.amount, 0);
    const rows = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.addedByEditId, editId)))
      .orderBy(asc(orderLines.unitPriceMinor));
    assert.deepEqual(rows.map(l => [l.quantity, l.unitPriceMinor, l.taxMinor]), [[2, 1818n, 364n], [1, 1819n, 181n]]);
    assert.deepEqual(rows.map(l => l.taxReference), [rows[1].id, rows[1].id]);
    await withOrg(orgId, () => quoteOrderTax(w.db, w.stripe, order, rows.map(l => ({ ...l, reference: l.taxReference! })), "stored-" + editId));
    const rebuilt = w.stripe.taxCalls.at(-1)!;
    assert.deepEqual(rebuilt.line_items?.map(l => [l.amount, l.quantity, l.tax_behavior]), [[6000, 3, "inclusive"]]);
    assert.deepEqual(rebuilt.shipping_cost, { amount: 500, tax_behavior: "inclusive" });
    const result = calculateRefundMath({
      currency: order.currency, subtotalMinor: 5455n, discountMinor: 0n, shippingMinor: 0n, taxMinor: 545n,
      capturedMinor: 6000n, refundedMinor: 0n, pendingRefundsMinor: 0n, alreadyRefundedShippingMinor: 0n,
      alreadyRefundedTaxMinor: 0n, alreadyRefundedLineSubtotalsMinor: 0n, sumOrderLinesTaxMinor: 545n,
      lines: rows.map(l => ({ ...l, lineItemId: l.id, placedQuantity: l.quantity, alreadyRefundedQty: 0,
        restockType: "NO_RESTOCK", restockable: false, locationId: null })),
    });
    assert.deepEqual([result.subtotalMinor, result.totalTaxMinor, result.calculatedTotalMinor, result.payableMinor], [5455n, 545n, 6000n, 6000n]);
    assert.deepEqual(await w.violations(), []);
    if (staged) {
      const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
      const path = `/edit-sessions/${calculatedOrder.id}`;
      for (const line of rows) await w.ok("PUT", `${path}/line-items/${line.id}/quantity`, { quantity: 0 });
      const { refundOffer } = await w.ok("POST", path + "/commit", {}, 201);
      assert.equal(refundOffer.amountMinor, "6000");
      const { refund } = await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 6000, reason: "Order edit" }, 201);
      assert.deepEqual(w.stripe.refundCalls.map(c => [c.params.payment_intent, c.params.amount]), [["pi_tax_inclusive_edit", 6000]]);
      const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent: "pi_tax_inclusive_edit", orgId, amountRefunded: 6000,
        refunds: [{ id: refund.id, amount: 6000, reason: "requested_by_customer", created: 1_800_000_500,
          metadata: w.stripe.refundCalls[0].params.metadata as Record<string, string> }] }));
      for (let i = 0; i < 2; i++) assert.equal((await deliver(w.app, orgId, event)).status, 200);
      const [updated] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
      assert.equal(updated.refundedMinor, 6000n);
      assert.deepEqual(await w.violations(), []);
    }
  });

  test("an item refund of both original split rows returns gross merchandise once and leaves shipping paid", async () => {
    const { orgId, A } = w.shop;
    const order = await w.place([{ variant: A, quantity: 3 }], { tax: 590, shippingTax: 45 });
    const rows = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, order.id)));
    assert.equal(rows.length, 2);
    const refundLineItems = rows.map(line => ({ lineItemId: line.id, quantity: line.quantity, restockType: "NO_RESTOCK" }));
    const path = `/orders/${order.id}/refunds`;
    const { refund } = await w.ok("POST", path, { refundLineItems }, 201);
    assert.equal(refund.amountMinor, 6000);
    const calls = () => w.stripe.refundCalls.filter(c => c.params.payment_intent === order.stripePaymentIntentId);
    assert.deepEqual(calls().map(c => c.params.amount), [6000]);
    const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent: order.stripePaymentIntentId!, orgId, amountRefunded: 6000,
      refunds: [{ id: refund.id, amount: 6000, reason: "requested_by_customer", created: 1_800_000_500,
        metadata: calls()[0].params.metadata as Record<string, string> }] }));
    assert.equal((await deliver(w.app, orgId, event)).status, 200);
    const retry = await w.admin("POST", path, { refundLineItems });
    assert.equal(retry.status, 409, JSON.stringify(retry.json));
    assert.equal(calls().length, 1);
    const [updated] = await w.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
    assert.deepEqual([updated.totalMinor, updated.refundedMinor], [6500n, 6000n]);
    assert.deepEqual(await w.violations(), []);
  });
});
