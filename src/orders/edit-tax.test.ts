// Tax on order edits, through the real app: a shop on Stripe Tax edits an order that was charged tax. The preview shows the new tax, the commit records it,
// an increase is collected (tax inside it) and its tax is recorded once when paid, a decrease is refunded with the tax reversed.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { chargeObject, deliver, stripeEvent } from "../checkout/test-support.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { reverseRefundTax } from "../checkout/tax-sale.ts";
import { checkouts, orderEdits, orders, shops } from "../db/schema.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";
import { sweepEditTax } from "./edit-tax.ts";

const ADDRESS = { name: "A B", address: { country: "CA", state: "ON", city: "Toronto", postal_code: "M5V 2T6", line1: "1 King St", line2: null } };

describe("order edits recalculate tax", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("edittax", { stockA: 50 }); });
  after(async () => { await w.done(); });
  const edit = (id: string) => `/edit-sessions/${id}`;
  const lineOf = async (orderId: string, variantId: string) => (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3", [w.shop.orgId, orderId, variantId])).rows[0].id as string;

  /** A paid order that was charged 13% on its lines and shipping (B x2 at 10.00, shipping 5.00: tax 3.25) by a Stripe Tax checkout, in a shop on Stripe Tax. */
  async function taxedOrder() {
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxRateBps = 1300;
    const placed = await w.place([{ variant: w.shop.B, quantity: 2 }], { tax: 325, shippingTax: 65 });
    assert.equal(placed.taxMinor, 325n);
    assert.equal(placed.holdReason, null, "the checkout took Stripe's tax without holding the order");
    return placed;
  }
  const begin = async (order: { number: number }) => (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;

  test("a taxed order can be edited: the preview shows the tax of the new lines, and an untouched edit changes nothing", async () => {
    const order = await taxedOrder();
    const calls = w.stripe.taxCalls.length;
    const s = await begin(order);
    assert.equal(s.totals.taxMinor, "325");
    assert.equal(s.totals.differenceMinor, "0");
    assert.equal(s.totals.taxDifferenceMinor, "0");
    assert.equal(w.stripe.taxCalls.length, calls, "no lines changed, so Stripe is not asked");

    // Two more of A (20.00 each): 13% of (2000 + 4000 + 500 shipping) is 845, so 520 more tax.
    const added = await w.ok("POST", edit(s.id) + "/variants", { variantId: w.shop.A.id, quantity: 2 }, 201);
    const t = added.calculatedOrder.totals;
    assert.deepEqual([t.taxMinor, t.previousTaxMinor, t.taxDifferenceMinor, t.differenceMinor, t.totalMinor], ["845", "325", "520", "4520", (order.totalMinor + 4520n).toString()]);
    assert.equal(added.calculatedOrder.balance.amountMinor, "4520");
    assert.equal(added.calculatedOrder.tax.status, "calculated");
    const call = w.stripe.taxCalls.at(-1)!;
    assert.deepEqual(call.line_items!.map((l) => l.amount), [4000]);
    assert.equal(call.shipping_cost!.amount, 0);
    assert.equal(call.customer_details!.address!.country, "CA");

    // A discount on the new line lowers its tax too: 10 percent off 4000.
    const lineA = added.addedLineId;
    const discounted = await w.ok("POST", `${edit(s.id)}/line-items/${lineA}/discounts`, { discount: { description: "Welcome", percentValue: 10 } }, 201);
    assert.equal(discounted.calculatedOrder.totals.taxMinor, (Math.round((2000 + 3600 + 500) * 0.13)).toString());
    // Reading the session again does not ask Stripe: the quote is kept on the session.
    const reads = w.stripe.taxCalls.length;
    await w.ok("GET", edit(s.id), undefined);
    assert.equal(w.stripe.taxCalls.length, reads);
    await w.ok("POST", edit(s.id) + "/discard", {});
  });

  test("an increase: the commit records the tax difference, the balance carries it, and the tax is recorded once the balance is paid", async () => {
    const order = await taxedOrder();
    const s = await begin(order);
    await w.ok("POST", edit(s.id) + "/variants", { variantId: w.shop.A.id, quantity: 2 }, 201);
    const done = await w.ok("POST", edit(s.id) + "/commit", { collectBalance: "payment_link", by: "mike" }, 201);
    assert.equal(done.balance.amountMinor, "4520");
    assert.equal(done.orderEdit.taxDifferenceMinor, "520");
    assert.equal(done.orderEdit.priceDifferenceMinor, "4520");
    const editId = done.orderEdit.id as string;
    const link = [...w.stripe.sessions.entries()].find(([, v]) => (v.params.metadata as Json | undefined)?.order_edit_id === editId)!;
    assert.deepEqual((link[1].params.line_items as Json[]).map((l) => l.price_data.unit_amount), [4520]);
    const [row] = await w.t.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.id, editId)));
    assert.deepEqual([row.taxDifferenceMinor, row.taxTransactionId], [520n, null], "nothing is recorded with Stripe until the money is in");
    assert.equal((await w.events("orders/edited")).at(-1)!.order_edit.tax_difference_minor, "520");
    assert.equal((await w.events("orders/updated")).at(-1)!.current_total_tax_minor, "845");
    const detail = (await w.admin("GET", `/orders/${order.number}`)).json;
    assert.equal(detail.order.currentTaxMinor, "845");
    assert.equal(detail.order.currentTotalMinor, (order.totalMinor + 4520n).toString());

    const quoteCalls = w.stripe.taxCalls.length;
    const paid = stripeEvent("checkout.session.completed", { id: link[0], object: "checkout.session", metadata: link[1].params.metadata, payment_status: "paid", status: "complete", amount_total: 4520, currency: "cad", payment_intent: "pi_test_taxedit_1" });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200, "a second delivery");
    const [after] = await w.t.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.id, editId)));
    assert.equal(after.taxTransactionId, `tax_sale_tax-collect-${editId}`);
    assert.deepEqual([...w.stripe.taxSales.keys()].filter((k) => k === `tax-collect-${editId}`), [`tax-collect-${editId}`]);
    assert.equal(w.stripe.taxCalls.length, quoteCalls);
    assert.deepEqual(await w.violations(), []);
  });

  test("an increase paid by hand records its tax too", async () => {
    const order = await taxedOrder();
    const s = await begin(order);
    await w.ok("POST", edit(s.id) + "/custom-items", { title: "Engraving", price: { amount: "10.00", currencyCode: "CAD" }, quantity: 1, requiresShipping: false }, 201);
    const done = await w.ok("POST", edit(s.id) + "/commit", {}, 201);
    assert.equal(done.orderEdit.taxDifferenceMinor, "130");
    assert.equal(done.balance.amountMinor, "1130");
    await w.ok("POST", `/order-edits/${done.orderEdit.id}/mark-paid`, { by: "ann" });
    const [row] = await w.t.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.id, done.orderEdit.id)));
    assert.equal(row.taxTransactionId, `tax_sale_tax-collect-${done.orderEdit.id}`);
  });

  test("an edit records the quoted tax per added line after rates change", async () => {
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { tax: 100 });
    const calculateTax = w.stripe.calculateTax.bind(w.stripe);
    const calculations = new Map<string, { amount: number; tax: number }[]>();
    let ratesChanged = false;
    w.stripe.calculateTax = async (params, key) => {
      const quote = await calculateTax(params, key);
      const lines = params.line_items!.map((line) => {
        const rate = ratesChanged ? 0.10 : line.amount === 500 ? 0.10 : 0.05;
        const tax = Math.round(line.amount * (line.tax_behavior === "inclusive" ? rate / (1 + rate) : rate));
        return { amount: line.amount, tax };
      });
      const amountTotal = params.line_items!.reduce((sum, line, i) => sum + line.amount + (line.tax_behavior === "inclusive" ? 0 : lines[i].tax), params.shipping_cost?.amount ?? 0);
      calculations.set(quote.id, lines);
      return { ...quote, amount_total: amountTotal, lineTaxes: Object.fromEntries(params.line_items!.map((line, i) => [line.reference, lines[i].tax])) };
    };
    try {
      const s = await begin(order);
      for (const amount of ["5.00", "15.00"]) {
        await w.ok("POST", edit(s.id) + "/custom-items", { title: `Extra ${amount}`, price: { amount, currencyCode: "CAD" }, quantity: 1, requiresShipping: false }, 201);
      }
      const done = await w.ok("POST", edit(s.id) + "/commit", {}, 201);
      assert.equal(done.orderEdit.taxDifferenceMinor, "125");
      assert.equal(done.balance.amountMinor, "2125");
      ratesChanged = true;
      await w.ok("POST", `/order-edits/${done.orderEdit.id}/mark-paid`, { by: "ann" });
      const recorded = w.stripe.taxSales.get(`tax-collect-${done.orderEdit.id}`);
      assert.ok(recorded);
      assert.deepEqual(calculations.get(recorded), [{ amount: 500, tax: 50 }, { amount: 1500, tax: 75 }]);
    } finally {
      w.stripe.calculateTax = calculateTax;
    }
  });

  test("a decrease: the commit lowers the tax, and the refund of the balance reverses that tax at Stripe, tax included", async () => {
    const order = await taxedOrder();
    await w.t.db.update(checkouts).set({ taxTransactionId: "tax_sale_decrease" }).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, order.checkoutId!)));
    await w.t.pool.query("update base.cm__order_lines set tax_reference='original-b' where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    const s = await begin(order);
    const bLine = await lineOf(order.id, w.shop.B.id);
    const removed = await w.ok("PUT", `${edit(s.id)}/line-items/${bLine}/quantity`, { quantity: 1 });
    // One B (10.00) and shipping 5.00 are taxed: 195, which is 130 less.
    assert.deepEqual([removed.calculatedOrder.totals.taxMinor, removed.calculatedOrder.totals.taxDifferenceMinor, removed.calculatedOrder.totals.differenceMinor], ["195", "-130", "-1130"]);
    assert.equal(removed.calculatedOrder.balance.kind, "refundable");
    const done = await w.ok("POST", edit(s.id) + "/commit", {}, 201);
    assert.deepEqual(done.refundOffer, { amountMinor: "1130", unrefundableMinor: "0", path: `/orders/${order.id}/refunds` });
    assert.equal(done.orderEdit.taxDifferenceMinor, "-130");
    const [row] = await w.t.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.id, done.orderEdit.id)));
    assert.equal(row.taxTransactionId, null, "a decrease records no sale");

    const refund = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.id}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() },
      body: JSON.stringify({ amountMinor: 1130, reason: "Order edit" }),
    });
    assert.equal(refund.status, 201, await refund.clone().text());
    const refundId = ((await refund.json()) as Json).refund.id as string;
    const call = w.stripe.refundCalls.at(-1)!;
    const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent: order.stripePaymentIntentId!, amountRefunded: 1130, orgId: w.shop.orgId, refunds: [{ id: refundId, amount: 1130, reason: "requested_by_customer", created: 1_800_000_500, metadata: call.params.metadata as Record<string, string> }] }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const reversal = w.stripe.taxReversals.find((r) => r.transaction === "tax_sale_decrease")!;
    assert.equal(reversal.amountMinor, 1130);
    assert.deepEqual(await w.violations(), []);
  });

  const engrave = async (order: { number: number }, amount: string) => {
    const s = await begin(order);
    await w.ok("POST", edit(s.id) + "/custom-items", { title: "Engraving " + amount, price: { amount, currencyCode: "CAD" }, quantity: 1, requiresShipping: false }, 201);
    return (await w.ok("POST", edit(s.id) + "/commit", {}, 201)).orderEdit as Json;
  };

  test("refunds reverse the sale's tax up to what it sold, and what is above it against the increase's own transaction", async () => {
    const order = await taxedOrder(); // 2825 sold
    await w.t.db.update(checkouts).set({ taxTransactionId: "tax_sale_spill" }).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, order.checkoutId!)));
    const e = await engrave(order, "10.00");
    await w.ok("POST", `/order-edits/${e.id}/mark-paid`, { by: "ann" });
    for (const amount of [2000, 1500]) {
      // The refund rows as a succeeded refund leaves them.
      await w.t.pool.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, status) values ($1, gen_random_uuid(), $2, $3, 'succeeded')", [w.shop.orgId, order.id, amount]);
      await reverseRefundTax(w.t.db, w.stripe as unknown as StripePort, w.shop.orgId, order.id);
    }
    const mine = w.stripe.taxReversals.filter((r) => r.transaction === "tax_sale_spill" || r.transaction === `tax_sale_tax-collect-${e.id}`);
    assert.deepEqual(mine.map((r) => [r.transaction === "tax_sale_spill" ? "sale" : "edit", r.amountMinor]), [["sale", 2000], ["sale", 825], ["edit", 675]]);
    assert.equal(new Set(mine.map((r) => r.reference)).size, 3);
  });

  test("tax refunds wait for a paid edit's failed tax sale to be retried", async () => {
    const order = await taxedOrder();
    await w.t.db.update(checkouts).set({ taxTransactionId: "tax_sale_wait" }).where(and(eq(checkouts.orgId, w.shop.orgId), eq(checkouts.id, order.checkoutId!)));
    const e = await engrave(order, "10.00");
    w.stripe.failRecordTax = true;
    try {
      await w.ok("POST", `/order-edits/${e.id}/mark-paid`, { by: "ann" });
    } finally {
      w.stripe.failRecordTax = false;
    }
    await w.t.pool.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, status) values ($1, gen_random_uuid(), $2, $3, 'succeeded')", [w.shop.orgId, order.id, 3955]);
    const before = w.stripe.taxReversals.length;
    await reverseRefundTax(w.db, w.stripe, w.shop.orgId, order.id);
    assert.equal(w.stripe.taxReversals.length, before);

    assert.deepEqual(await sweepEditTax(w.db, w.stripe, w.shop.orgId), { recorded: 1, failed: 0 });
    await reverseRefundTax(w.db, w.stripe, w.shop.orgId, order.id);
    assert.deepEqual(w.stripe.taxReversals.slice(before).map((r) => [r.transaction, r.amountMinor]), [
      ["tax_sale_wait", 2825], [`tax_sale_tax-collect-${e.id}`, 1130],
    ]);
  });

  test("a mixed edit replaces a 1000 item with a 2000 item and collects the 1100 difference", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order; PR #39 expects the return to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxRateBps = 1000;
    const { draftOrder } = await w.ok("POST", "/draft-orders", {
      email: "mixed@example.test", lines: [{ variantId: w.shop.B.id, quantity: 2 }],
      shippingAddress: { countryCode: "CA", provinceCode: "ON", zip: "M5V 2T6", city: "Toronto", address1: "1 King St" },
    }, 201);
    const completed = await w.ok("POST", `/draft-orders/${draftOrder.id}/complete`, { expectedVersion: draftOrder.version }, 201);
    const [order] = await w.db.select().from(orders).where(eq(orders.id, completed.order.id));
    const payment = stripeEvent("checkout.session.completed", { id: order.stripeCheckoutSessionId, object: "checkout.session",
      metadata: { org_id: w.shop.orgId, order_id: order.id, draft_order_id: draftOrder.id }, payment_status: "paid", status: "complete",
      amount_total: 2200, currency: "cad", payment_intent: "pi_mixed_original" });
    assert.equal((await deliver(w.app, w.shop.orgId, payment)).status, 200);
    const s = await begin(order);
    const bLine = await lineOf(order.id, w.shop.B.id);
    await w.ok("PUT", `${edit(s.id)}/line-items/${bLine}/quantity`, { quantity: 1 });
    const added = await w.ok("POST", edit(s.id) + "/variants", { variantId: w.shop.A.id, quantity: 1 }, 201);
    assert.equal(added.calculatedOrder.tax.status, "calculated");
    const done = await w.ok("POST", edit(s.id) + "/commit", { collectBalance: "payment_link" }, 201);
    assert.deepEqual([done.orderEdit.taxDifferenceMinor, done.balance.amountMinor], ["100", "1100"]);
    const [sessionId, link] = [...w.stripe.sessions].find(([, v]) => v.params.metadata?.order_edit_id === done.orderEdit.id)!;
    const event = stripeEvent("checkout.session.completed", { id: sessionId, object: "checkout.session", metadata: link.params.metadata,
      payment_status: "paid", status: "complete", amount_total: 1100, currency: "cad", payment_intent: "pi_mixed_edit" });
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
    const sale = w.stripe.taxSales.get(`tax-collect-${done.orderEdit.id}`)!;
    const items = JSON.parse(w.stripe.taxCalcKeys.get(sale.replace(/^taxcalc_/, ""))!).line_items;
    assert.deepEqual(items.map((l: Json) => [l.reference, l.amount]), [[added.addedLineId, 2000]]);
    const removed = w.stripe.taxReversals.filter(r => r.transaction === `tax_sale_${order.id}`);
    assert.deepEqual(removed.map(r => r.lines), [[{ reference: "line-0", amountMinor: 1000, taxMinor: 100 }]]);
    const { return: ret } = await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: added.addedLineId, quantity: 1 }] }, 201);
    await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: 2, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    await w.ok("POST", `/returns/${ret.id}/refund`, {}, 201);
    await reverseRefundTax(w.db, w.stripe, w.shop.orgId, order.id);
    const reversed = w.stripe.taxReversals.filter(r => r.transaction === `tax_sale_tax-collect-${done.orderEdit.id}`);
    assert.equal(reversed.reduce((sum, r) => sum + r.amountMinor, 0), 2200);
    const lines = reversed.flatMap(r => r.lines ?? []);
    assert.deepEqual([...new Set(lines.map(l => l.reference))], [added.addedLineId]);
    assert.equal(lines.reduce((sum, l) => sum + l.taxMinor, 0), 200);
    assert.equal((await w.t.pool.query("select attention_reason from base.cm__orders where org_id=$1 and id=$2", [w.shop.orgId, order.id])).rows[0].attention_reason, null);
    assert.equal((await w.t.pool.query("select tax_minor from base.cm__order_lines where org_id = $1 and id = $2", [w.shop.orgId, added.addedLineId])).rows[0].tax_minor, "200");
  });

  for (const knownReference of [true, false]) {
    test(`an unpaid 5% addition consumes a 13% reduction and refunds 160 (reference ${knownReference})`, async () => {
      const order = await taxedOrder();
      const original = `tax_sale_rates_${knownReference}`;
      await w.t.pool.query("update base.cm__checkouts set tax_transaction_id=$3 where org_id=$1 and id=$2", [w.shop.orgId, order.checkoutId, original]);
      if (knownReference) await w.t.pool.query("update base.cm__order_lines set tax_reference='original-b' where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
      w.stripe.taxRateBps = 500;
      const added = await engrave(order, "20.00");
      assert.equal(added.priceDifferenceMinor, "2100");
      const s = await begin(order);
      const line = await lineOf(order.id, w.shop.B.id);
      await w.ok("PUT", `${edit(s.id)}/line-items/${line}/quantity`, { quantity: 0 });
      const done = await w.ok("POST", edit(s.id) + "/commit", {}, 201);
      assert.equal(done.refundOffer.amountMinor, "160");
      const { refund } = await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 160, reason: "Order edit" }, 201);
      assert.equal(refund.amountMinor, 160);
      await reverseRefundTax(w.db, w.stripe, w.shop.orgId, order.id);
      assert.ok(w.stripe.taxSales.get(`tax-collect-${added.id}`));
      const reversals = w.stripe.taxReversals.filter(r => r.transaction === original);
      const reason = (await w.t.pool.query("select attention_reason from base.cm__orders where org_id=$1 and id=$2", [w.shop.orgId, order.id])).rows[0].attention_reason;
      if (knownReference) {
        assert.equal(reversals.reduce((sum, r) => sum + r.amountMinor, 0), 2260);
        assert.equal(reversals.flatMap(r => r.lines ?? []).reduce((sum, l) => sum + l.taxMinor, 0), 260);
        assert.equal(reason, null);
      } else {
        assert.deepEqual(reversals, []);
        assert.match(reason, /reconcil/i);
      }
    });
  }

  test("a 1082 reduction and six minor units in cash settle a 1088 addition at 8.25%", async () => {
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxRateBps = 825;
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { tax: 123, shippingTax: 41 });
    await w.t.pool.query("update base.cm__checkouts set tax_transaction_id='tax_sale_rounding' where org_id=$1 and id=$2", [w.shop.orgId, order.checkoutId]);
    await w.t.pool.query("update base.cm__order_lines set tax_reference='rounding-b' where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    const added = await engrave(order, "10.05");
    assert.equal(added.priceDifferenceMinor, "1088");
    const s = await begin(order);
    const line = await lineOf(order.id, w.shop.B.id);
    await w.ok("PUT", `${edit(s.id)}/line-items/${line}/quantity`, { quantity: 0 });
    const done = await w.ok("POST", edit(s.id) + "/commit", {}, 201);
    assert.equal(done.balance.amountMinor, "6");
    await w.ok("POST", `/order-edits/${added.id}/mark-paid`, {});
    assert.ok(w.stripe.taxSales.get(`tax-collect-${added.id}`));
    const [after] = await w.db.select().from(orders).where(eq(orders.id, order.id));
    assert.equal(after.attentionReason, null);
  });

  test("cancelling an unpaid purchase releases the 1100 funded by an earlier removal", async () => {
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxRateBps = 1000;
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { tax: 150, shippingTax: 50 });
    await w.t.pool.query("update base.cm__checkouts set tax_transaction_id='tax_sale_cancel' where org_id=$1 and id=$2", [w.shop.orgId, order.checkoutId]);
    await w.t.pool.query("update base.cm__order_lines set tax_reference='original-b' where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    const added = await engrave(order, "20.00");
    const b = await lineOf(order.id, w.shop.B.id);
    for (const line of [b, added.changes[0].lineId]) {
      const s = await begin(order);
      await w.ok("PUT", `${edit(s.id)}/line-items/${line}/quantity`, { quantity: 0 });
      await w.ok("POST", edit(s.id) + "/commit", {}, 201);
    }
    await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 1100, reason: "Cancelled replacement" }, 201);
    await reverseRefundTax(w.db, w.stripe, w.shop.orgId, order.id);
    const [settled] = (await w.t.pool.query("select tax_reversal_id, tax_reversal_legs from base.cm__refunds where org_id=$1 and order_id=$2", [w.shop.orgId, order.id])).rows;
    assert.equal(settled.tax_reversal_id, "not-recorded", "the credit already reversed B and the unpaid A was cancelled");
    assert.deepEqual(w.stripe.taxReversals.filter(r => r.transaction === "tax_sale_cancel").map(r => r.amountMinor), [1100]);
    assert.equal(w.stripe.taxSales.has(`tax-collect-${added.id}`), false);
  });

  test("two unpaid 2200 purchases share 1100 merchandise credit and 3300 cash once", async () => {
    await w.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxRateBps = 1000;
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { tax: 150, shippingTax: 50 });
    await w.t.pool.query("update base.cm__checkouts set tax_transaction_id='tax_sale_multi' where org_id=$1 and id=$2", [w.shop.orgId, order.checkoutId]);
    await w.t.pool.query("update base.cm__order_lines set tax_reference='original-b' where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    const first = await engrave(order, "20.00");
    const second = await engrave(order, "20.00");
    const s = await begin(order);
    await w.ok("PUT", `${edit(s.id)}/line-items/${await lineOf(order.id, w.shop.B.id)}/quantity`, { quantity: 0 });
    await w.ok("POST", edit(s.id) + "/commit", {}, 201);
    const payment = await w.ok("POST", `/order-edits/${second.id}/mark-paid`, {});
    assert.equal(payment.paidMinor, "3300");
    for (const id of [first.id, second.id]) {
      const sale = w.stripe.taxSales.get(`tax-collect-${id}`)!;
      assert.ok(sale);
      assert.equal(JSON.parse(w.stripe.taxCalcKeys.get(sale.replace(/^taxcalc_/, ""))!).line_items[0].amount, 2000);
    }
    assert.deepEqual(w.stripe.taxReversals.filter(r => r.transaction === "tax_sale_multi").map(r => r.amountMinor), [1100]);
  });

  test("reducing a line bought on two sales with different rates flags the original sale for reconciliation", async () => {
    const order = await taxedOrder();
    const line = await lineOf(order.id, w.shop.B.id);
    w.stripe.taxRateBps = 500;
    let s = await begin(order);
    await w.ok("PUT", `${edit(s.id)}/line-items/${line}/quantity`, { quantity: 3 });
    const added = await w.ok("POST", edit(s.id) + "/commit", {}, 201);
    await w.ok("POST", `/order-edits/${added.orderEdit.id}/mark-paid`, {});
    s = await begin(order);
    await w.ok("PUT", `${edit(s.id)}/line-items/${line}/quantity`, { quantity: 1 });
    await w.ok("POST", edit(s.id) + "/commit", {}, 201);
    const [after] = await w.db.select().from(orders).where(eq(orders.id, order.id));
    assert.match(after.attentionReason ?? "", /reconcil/i);
  });

  test("a paid zero-rated addition records the quoted line with zero tax", async () => {
    const order = await taxedOrder();
    w.stripe.taxRateBps = 0;
    const addition = await engrave(order, "20.00");
    await w.ok("POST", `/order-edits/${addition.id}/mark-paid`, {});
    const sale = w.stripe.taxSales.get(`tax-collect-${addition.id}`);
    assert.ok(sale);
    assert.equal(JSON.parse(w.stripe.taxCalcKeys.get(sale.replace(/^taxcalc_/, ""))!).line_items[0].amount, 2000);
  });

  test("removing one unit after a rate change credits only its original tax", async () => {
    const order = await taxedOrder();
    w.stripe.taxRateBps = 2000;
    const s = await begin(order);
    const lineId = await lineOf(order.id, w.shop.B.id);
    const changed = await w.ok("PUT", `${edit(s.id)}/line-items/${lineId}/quantity`, { quantity: 1 });
    assert.deepEqual([changed.calculatedOrder.totals.taxDifferenceMinor, changed.calculatedOrder.totals.differenceMinor], ["-130", "-1130"]);
  });

  test("the one-step edit charges tax and keeps each added line's tax for a return", async () => {
    const order = await taxedOrder();
    const done = await w.ok("POST", `/orders/${order.number}/edits`, { by: "ann", changes: [{ op: "add", variantId: w.shop.A.id, quantity: 1 }] }, 201);
    assert.equal(done.edit.priceDifferenceMinor, "2260");
    const line = await w.t.pool.query("select tax_minor from base.cm__order_lines where org_id = $1 and id = $2", [w.shop.orgId, done.edit.changes[0].lineId]);
    assert.equal(line.rows[0].tax_minor, "260");
  });

  test("a newly added unit is returnable once its balance is paid", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order; PR #39 expects the return to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const order = await taxedOrder();
    const s = await begin(order);
    const added = await w.ok("POST", edit(s.id) + "/variants", { variantId: w.shop.A.id, quantity: 1 }, 201);
    const { orderEdit } = await w.ok("POST", edit(s.id) + "/commit", {}, 201);
    const request = () => w.admin("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: added.addedLineId, quantity: 1 }] });
    assert.equal((await request()).status, 409);
    await w.ok("POST", `/order-edits/${orderEdit.id}/mark-paid`, {});
    assert.equal((await request()).status, 201);
  });

  test("when Stripe Tax cannot be reached the change is staged and says the tax is not calculated; the commit waits, and recalculating the tax lets it through", async () => {
    const order = await taxedOrder();
    const s = await begin(order);
    w.stripe.failCalculateTax = true;
    const added = await w.ok("POST", edit(s.id) + "/variants", { variantId: w.shop.A.id, quantity: 1 }, 201);
    assert.equal(added.calculatedOrder.tax.status, "pending");
    assert.match(added.calculatedOrder.tax.error, /stripe tax is down/);
    assert.equal(added.calculatedOrder.totals.taxMinor, "325", "no new tax is guessed");
    const refused = await w.admin("POST", edit(s.id) + "/commit", {});
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.userErrors[0].code, "TAX_RECALCULATION_REQUIRED");
    assert.equal((await w.t.db.select().from(orderEdits).where(and(eq(orderEdits.orgId, w.shop.orgId), eq(orderEdits.orderId, order.id)))).length, 0);

    const still = await w.admin("POST", edit(s.id) + "/recalculate-tax", {});
    assert.equal(still.status, 200);
    assert.equal(still.json.calculatedOrder.tax.status, "pending");
    w.stripe.failCalculateTax = false;
    const fixed = await w.ok("POST", edit(s.id) + "/recalculate-tax", {});
    assert.equal(fixed.calculatedOrder.tax.status, "calculated");
    assert.equal(fixed.calculatedOrder.totals.taxDifferenceMinor, "260"); // 13% of (2000 + 2000 + 500) is 585
    const done = await w.ok("POST", edit(s.id) + "/commit", {}, 201);
    assert.equal(done.orderEdit.taxDifferenceMinor, "260");
  });

  test("a tax-exempt customer's order is edited without tax", async () => {
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]); // an exempt buyer's order carries no tax
    await w.t.pool.query("update base.cm__customers set tax_exempt = true where org_id = $1 and id = $2", [w.shop.orgId, order.customerId]);
    const s = await begin(order);
    const calls = w.stripe.taxCalls.length;
    const added = await w.ok("POST", edit(s.id) + "/variants", { variantId: w.shop.A.id, quantity: 1 }, 201);
    assert.deepEqual([added.calculatedOrder.totals.taxMinor, added.calculatedOrder.totals.differenceMinor, added.calculatedOrder.tax.status], ["0", "2000", "calculated"]);
    assert.equal(w.stripe.taxCalls.length, calls);
    await w.t.pool.query("update base.cm__customers set tax_exempt = false where org_id = $1 and id = $2", [w.shop.orgId, order.customerId]);
  });

  test("a shop that no longer calculates tax cannot edit an order that was charged tax", async () => {
    const order = await taxedOrder();
    await w.t.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, w.shop.orgId));
    const refused = await w.admin("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.equal(refused.json.userErrors[0].code, "TAX_RECALCULATION_REQUIRED");
    assert.match(refused.json.error, /no longer calculates tax/);
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
  });
});
