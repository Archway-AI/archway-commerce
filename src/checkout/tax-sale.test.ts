import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { STRIPE_CLIENT_CALL, stripePort } from "./stripe.ts";
import { and, eq } from "drizzle-orm";
import { checkouts, orderLines, orders, refunds, shops } from "../db/schema.ts";
import { orderWorld, type OrderWorld } from "../orders/test-support.ts";
import { reverseRefundTax, sweepStripeTax } from "./tax-sale.ts";
import { deliver, stripeEvent } from "./test-support.ts";

describe("refunds against the tax sale that collected the payment", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("taxrefund", { stockA: 30 });
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxRateBps = 1000;
  });
  after(async () => { await w?.done(); });

  async function placeAndEdit(paid = 2200) {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { tax: 250, shippingTax: 50 });
    assert.equal(order.totalMinor, 2750n);
    const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    const path = `/edit-sessions/${calculatedOrder.id}`;
    await w.ok("POST", path + "/variants", { variantId: w.shop.A.id, quantity: 1 }, 201);
    const { orderEdit } = await w.ok("POST", path + "/commit", { collectBalance: "payment_link" }, 201);
    const session = [...w.stripe.sessions.entries()].find(([, s]) => s.params.metadata?.order_edit_id === orderEdit.id)!;
    const paymentIntent = "pi_edit_" + orderEdit.id;
    const event = stripeEvent("checkout.session.completed", { id: session[0], object: "checkout.session", metadata: session[1].params.metadata,
      payment_status: "paid", status: "complete", amount_total: paid, currency: "cad", payment_intent: paymentIntent });
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    return { order, paymentIntent, editId: orderEdit.id as string, sale: "tax_sale_tax-collect-" + orderEdit.id };
  }

  test("an edit payment refunded 2,200 reverses the edit's recorded sale", async () => {
    const { order, paymentIntent, sale } = await placeAndEdit();
    await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 2200, reason: "Customer request" }, 201);
    assert.equal(w.stripe.refundCalls.at(-1)?.params.payment_intent, paymentIntent);
    assert.deepEqual(w.stripe.taxReversals.filter(r => r.transaction === sale).map(r => r.amountMinor), [2200]);
  });

  test("the sweep recovers a 2,200 edit refund historically marked not-recorded exactly once", async () => {
    const { order, paymentIntent, sale } = await placeAndEdit();
    const row = { orgId: w.shop.orgId, orderId: order.id, amountMinor: 2200n, taxReversalId: "not-recorded", status: "succeeded" as const };
    await w.db.insert(refunds).values([
      { ...row, id: crypto.randomUUID(), stripeRefundId: "re_old_edit", paymentIntent },
      { ...row, id: crypto.randomUUID(), stripeRefundId: "re_old_auto", amountMinor: 100n },
      { ...row, id: crypto.randomUUID(), stripeRefundId: "re_missing_payment", paymentIntent: "pi_historical_unknown", amountMinor: 50n },
    ]);
    assert.deepEqual(await sweepStripeTax(w.db, w.stripe, w.shop.orgId), { sales: 0, refunds: 1, failed: 0 });
    assert.deepEqual(w.stripe.taxReversals.filter(r => r.transaction === sale).map(r => r.amountMinor), [2200]);
    assert.deepEqual(await sweepStripeTax(w.db, w.stripe, w.shop.orgId), { sales: 0, refunds: 0, failed: 0 });
    const [flagged] = await w.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    assert.match(flagged.attentionReason ?? "", /no identifiable historical tax sale/);
  });

  test("returning a payment link's excess does not reverse the tax collected on its items", async () => {
    const { order, sale } = await placeAndEdit(3300);
    await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 1100, reason: "Overpayment" }, 201);
    assert.equal(w.stripe.taxReversals.filter(r => r.transaction === sale).length, 0);
    await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 1100, reason: "Order edit" }, 201);
    assert.deepEqual(w.stripe.taxReversals.filter(r => r.transaction === sale).map(r => r.amountMinor), [1100]);
  });

  test("a credit for the original line returns to the original payment even with a newer edit payment", async () => {
    const { order, sale } = await placeAndEdit();
    const originalSale = "tax_checkout_" + order.id;
    await w.db.update(checkouts).set({ taxTransactionId: originalSale }).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, order.checkoutId!)));
    const [line] = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id), eq(orderLines.variantId, w.shop.B.id)));
    await w.db.update(orderLines).set({ taxReference: "original-B" }).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.id, line.id)));
    const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    const path = `/edit-sessions/${calculatedOrder.id}`;
    await w.ok("PUT", `${path}/line-items/${line.id}/quantity`, { quantity: 1 });
    await w.ok("POST", path + "/commit", {}, 201);
    await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 1100, reason: "Order edit" }, 201);
    assert.equal(w.stripe.refundCalls.at(-1)?.params.payment_intent, order.stripePaymentIntentId);
    assert.deepEqual(w.stripe.taxReversals.filter(r => r.transaction === originalSale).map(r => r.amountMinor), [1100]);
    assert.deepEqual(w.stripe.taxReversals.filter(r => r.transaction === sale), []);
  });

  test("a received original 10% line refunds its own sale after a later 20% edit", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order; PR #39 expects the return to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    w.stripe.taxRateBps = 2000;
    try {
      const { order, sale } = await placeAndEdit(2400);
      const originalSale = "tax_checkout_" + order.id;
      await w.db.update(checkouts).set({ taxTransactionId: originalSale }).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, order.checkoutId!)));
      const [line] = await w.db.update(orderLines).set({ taxReference: "original-B", editedTaxMinor: 200n })
        .where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.orderId, order.id), eq(orderLines.variantId, w.shop.B.id))).returning();
      const { return: ret } = await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1 }] }, 201);
      await w.ok("POST", `/returns/${ret.id}/approve`, {});
      await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
      w.stripe.failReverseTax = true;
      let result;
      try { result = await w.ok("POST", `/returns/${ret.id}/refund`, {}, 201); }
      finally { w.stripe.failReverseTax = false; }
      assert.equal(result.refund.amountMinor, 1100);
      await reverseRefundTax(w.db, w.stripe, w.shop.orgId, order.id);
      assert.equal(w.stripe.refundCalls.at(-1)?.params.payment_intent, order.stripePaymentIntentId);
      assert.deepEqual(w.stripe.taxReversals.filter(r => r.transaction === originalSale).map(r => r.lines),
        [[{ reference: "original-B", amountMinor: 1000, taxMinor: 100 }]]);
      assert.equal(w.stripe.taxReversals.filter(r => r.transaction === sale).length, 0);
    } finally {
      w.stripe.taxRateBps = 1000;
    }
  });

  test("two partial refunds reverse the credited line with its paid tax after rates change", async () => {
    const { order, editId, sale } = await placeAndEdit();
    const [line] = await w.db.select().from(orderLines).where(and(eq(orderLines.orgId, w.shop.orgId), eq(orderLines.addedByEditId, editId)));
    w.stripe.taxRateBps = 2000;
    try {
      const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
      const path = `/edit-sessions/${calculatedOrder.id}`;
      await w.ok("PUT", `${path}/line-items/${line.id}/quantity`, { quantity: 0 });
      const { orderEdit } = await w.ok("POST", path + "/commit", {}, 201);
      assert.equal(orderEdit.taxDifferenceMinor, "-200");
      for (let i = 0; i < 2; i++) {
        await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 1100, reason: "Order edit" }, 201);
      }
      const expected = [{ reference: line.taxReference, amountMinor: 1000, taxMinor: 100 }];
      assert.deepEqual(w.stripe.taxReversals.filter(r => r.transaction === sale).map(r => r.lines), [expected, expected]);
    } finally {
      w.stripe.taxRateBps = 1000;
    }
  });

  test("a failed 1,100 refund restores only the 550 reversed against an edit", async () => {
    const { order, sale } = await placeAndEdit();
    const refund = async (amountMinor: bigint) => {
      const id = crypto.randomUUID();
      await w.db.insert(refunds).values({ orgId: w.shop.orgId, orderId: order.id, id, amountMinor, status: "succeeded" });
      await reverseRefundTax(w.db, w.stripe, w.shop.orgId, order.id);
      return id;
    };
    await refund(2200n);
    const failed = await refund(1100n);
    assert.deepEqual(w.stripe.taxReversals.filter(r => r.transaction === sale).map(r => r.amountMinor), [550]);
    await w.db.update(refunds).set({ status: "failed" }).where(eq(refunds.id, failed));
    await reverseRefundTax(w.db, w.stripe, w.shop.orgId, order.id);
    await reverseRefundTax(w.db, w.stripe, w.shop.orgId, order.id);
    const corrected = w.stripe.taxCorrections.filter(r => r.transaction === sale);
    assert.deepEqual(corrected.map(r => r.amountMinor), [550]);
    // The failed refund freed 550 on automatic Checkout and made 550 of fresh edit sale capacity.
    await refund(2750n);
    assert.deepEqual(w.stripe.taxReversals.filter(r => r.transaction === sale).map(r => r.amountMinor), [550, 1650]);
    assert.deepEqual(w.stripe.taxReversals.filter(r => r.transaction === corrected[0].id).map(r => r.amountMinor), [550]);
  });
});

test("the Stripe adapter reverses the original line tax and restores only the historical tax on a failed partial refund", async () => {
  const writes: { path: string; body: URLSearchParams }[] = [];
  let correctionTax = 50;
  const taxDate = Math.floor(Date.now() / 1000) - 3600;
  const stripe = stripePort("unused", { fetch: async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = new URLSearchParams(String(init?.body ?? ""));
    if (init?.method === "POST") writes.push({ path, body });
    let result;
    if (path.endsWith("/sale_1/line_items")) {
      result = { object: "list", has_more: false, data: [{ id: "li_1", reference: "mug", tax_behavior: "exclusive" }] };
    } else if (path.endsWith("/create_reversal")) {
      result = { id: "rev_1" };
    } else if (path.endsWith("/rev_1")) {
      result = { reversal: { original_transaction: "sale_1" }, currency: "cad", tax_date: taxDate,
        customer_details: { address: { country: "CA" }, address_source: "shipping", taxability_override: "none", tax_ids: [] } };
    } else if (path.endsWith("/rev_1/line_items")) {
      result = { object: "list", has_more: false, data: [{ amount: -500, amount_tax: -50, quantity: 1, reference: "mug", tax_code: "code", tax_behavior: "exclusive" }] };
    } else if (path.endsWith("/calculations")) {
      result = { id: "calc_1", amount_total: 500 + correctionTax, tax_amount_exclusive: correctionTax, tax_amount_inclusive: 0 };
    } else if (path.endsWith("/create_from_calculation")) {
      result = { id: "correction_1" };
    } else {
      throw new Error(`Unexpected test request ${path}`);
    }
    return Response.json(result);
  } });
  const reversal = await stripe.reverseTax("sale_1", 550, "refund_1", "rev_key", STRIPE_CLIENT_CALL, [{ reference: "mug", amountMinor: 500, taxMinor: 50 }]);
  assert.equal(writes[0].body.get("line_items[0][original_line_item]"), "li_1");
  assert.equal(writes[0].body.get("line_items[0][amount_tax]"), "-50");
  assert.equal(writes[0].body.get("line_items[0][amount]"), "-500");
  assert.equal((await stripe.restoreTax("sale_1", 550, "fix_1", "fix_key", STRIPE_CLIENT_CALL, reversal.id)).id, "correction_1");
  assert.equal(writes.find(w => w.path.endsWith("/calculations"))?.body.get("tax_date"), String(taxDate));
  correctionTax = 100;
  await assert.rejects(stripe.restoreTax("sale_1", 550, "fix_2", "other_key", STRIPE_CLIENT_CALL, reversal.id), /reconciliation required/);
  assert.equal(writes.filter(w => w.path.endsWith("/create_from_calculation")).length, 1);
});
