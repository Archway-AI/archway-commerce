// Edits, refunds and returns on the commonest order: an ordinary Stripe Checkout with automatic tax (src/checkout/start.ts). Stripe records that sale
// itself, so the engine holds no tax transaction and no line reference for it, and Stripe lowers its tax when a charge of the session is refunded
// (docs.stripe.com/tax/reports: "Creating a refund of a charge associated with an invoice or a Checkout Session" decreases the tax reported).
// Every order here is placed through the default checkout path; nothing is patched in by SQL.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { chargeObject, deliver, stripeEvent } from "../checkout/test-support.ts";
import { reverseRefundTax, sweepStripeTax } from "../checkout/tax-sale.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { sweepEditTax } from "./edit-tax.ts";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

describe("tax on edits of a Stripe Checkout order with automatic tax", () => {
  let w: OrderWorld;
  /** The gross (tax included) of every calculation the engine asked for, by id. */
  const gross = new Map<string, number>();
  before(async () => {
    w = await orderWorld("cotax", { stockA: 50 });
    await w.t.pool.query("update base.cm__shops set tax_mode='stripe_tax', flat_shipping_minor=0 where org_id=$1", [w.shop.orgId]);
    w.stripe.taxRateBps = 1300;
    const calculate = w.stripe.calculateTax.bind(w.stripe);
    w.stripe.calculateTax = async (params, key) => {
      const quote = await calculate(params, key);
      gross.set(quote.id, quote.amount_total);
      return quote;
    };
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  /** Two units of B at 1000 and 13% tax: 2260 paid at Stripe Checkout. */
  async function place() {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { tax: 260, shippingTax: 0 });
    const { rows: [line] } = await w.t.pool.query("select id, tax_reference from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    const { rows: [sale] } = await w.t.pool.query("select tax_transaction_id from base.cm__checkouts where org_id=$1 and id=$2", [w.shop.orgId, order.checkoutId]);
    assert.deepEqual([line.tax_reference, sale.tax_transaction_id], [null, null], "Stripe Checkout keeps the sale: the engine has no reference to it");
    return { order, lineId: line.id as string };
  }

  /** What the engine has recorded at Stripe Tax since `mark`: sales less reversals, tax included. Stripe's own Checkout sale is not in it. */
  const mark = () => ({ sales: new Set(w.stripe.taxSales.keys()), reversals: w.stripe.taxReversals.length });
  const engineNet = (since: ReturnType<typeof mark>) =>
    [...w.stripe.taxSales].filter(([ref]) => !since.sales.has(ref)).reduce((sum, [, calc]) => sum + gross.get(calc)!, 0)
    - w.stripe.taxReversals.slice(since.reversals).reduce((sum, r) => sum + r.amountMinor, 0);

  async function settle(orderId: string) {
    for (let i = 0; i < 2; i++) {
      await sweepEditTax(w.db, w.stripe, w.shop.orgId);
      await sweepStripeTax(w.db, w.stripe, w.shop.orgId);
      await reverseRefundTax(w.db, w.stripe, w.shop.orgId, orderId);
    }
  }
  const attention = async (orderId: string) =>
    (await w.t.pool.query("select attention_reason from base.cm__orders where org_id=$1 and id=$2", [w.shop.orgId, orderId])).rows[0].attention_reason as string | null;

  async function payLink(editId: string, amount: number, paymentIntent: string) {
    const [id, session] = [...w.stripe.sessions.entries()].filter(([, s]) => s.params.metadata?.order_edit_id === editId).at(-1)!;
    const paid = stripeEvent("checkout.session.completed", { id, object: "checkout.session", metadata: session.params.metadata, payment_status: "paid",
      status: "complete", amount_total: amount, currency: "cad", payment_intent: paymentIntent });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
  }

  async function bookRefund(paymentIntent: string, refundId: string, amount: number) {
    const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent, orgId: w.shop.orgId, amountRefunded: amount,
      refunds: [{ id: refundId, amount, reason: "requested_by_customer", created: 1_800_000_500, metadata: w.stripe.refundCalls.at(-1)!.params.metadata as Record<string, string> }] }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
  }

  test("one unit swapped for a 2000 item records only the 1000 more that was sold, with no reconciliation flag", async () => {
    const { order, lineId } = await place();
    const since = mark();
    const { calculatedOrder: session } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${lineId}/quantity`, { quantity: 1 });
    await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const committed = await w.ok("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link" }, 201);
    assert.deepEqual(committed.balance, { kind: "owed", amountMinor: "1130" });
    await payLink(committed.orderEdit.id, 1130, `pi_cotax_swap_${order.number}`);
    await settle(order.id);
    assert.equal(engineNet(since), 1130, "Stripe's Checkout sale still holds the removed unit, which now pays for half of the new item");
    assert.equal(await attention(order.id), null);
  });

  test("a credit carried from an earlier edit pays for a later item: only the difference is recorded", async () => {
    const { order, lineId } = await place();
    const since = mark();
    const { calculatedOrder: removal } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${removal.id}/line-items/${lineId}/quantity`, { quantity: 1 });
    assert.equal((await w.ok("POST", `/edit-sessions/${removal.id}/commit`, {}, 201)).refundOffer.amountMinor, "1130");
    const { calculatedOrder: addition } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("POST", `/edit-sessions/${addition.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const committed = await w.ok("POST", `/edit-sessions/${addition.id}/commit`, { collectBalance: "payment_link" }, 201);
    assert.deepEqual(committed.balance, { kind: "owed", amountMinor: "1130" });
    await payLink(committed.orderEdit.id, 1130, `pi_cotax_carry_${order.number}`);
    await settle(order.id);
    assert.equal(engineNet(since), 1130);
    assert.equal(await attention(order.id), null);
  });

  test("an edit decrease refunded on the Checkout charge is left to Stripe: nothing reversed, no flag", async () => {
    const { order, lineId } = await place();
    const since = mark();
    const { calculatedOrder: session } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${lineId}/quantity`, { quantity: 1 });
    assert.equal((await w.ok("POST", `/edit-sessions/${session.id}/commit`, {}, 201)).refundOffer.amountMinor, "1130");
    const { refund } = await w.ok("POST", `/orders/${order.id}/refunds`, { amountMinor: 1130, reason: "Order edit" }, 201);
    await bookRefund(order.stripePaymentIntentId!, refund.id, 1130);
    await settle(order.id);
    assert.equal(engineNet(since), 0);
    assert.equal(await attention(order.id), null);
  });

  test("a returned unit refunded on the Checkout charge is left to Stripe: nothing reversed, no flag", async () => {
    const { order, lineId } = await place();
    const since = mark();
    const { return: ret } = await w.ok("POST", `/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity: 1 }] }, 201);
    const { return: approved } = await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    const { refund } = await w.ok("POST", `/returns/${ret.id}/refund`, {}, 201);
    assert.equal(refund.amountMinor, 1130);
    await bookRefund(order.stripePaymentIntentId!, refund.id, 1130);
    await settle(order.id);
    assert.equal(engineNet(since), 0);
    assert.equal(await attention(order.id), null);
  });

  test("the swapped-in item returned and refunded on both payments leaves nothing recorded by the engine, with no flag", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order; PR #39 expects the return to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const { order, lineId } = await place();
    const since = mark();
    const { calculatedOrder: session } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${lineId}/quantity`, { quantity: 1 });
    const { addedLineId } = await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const committed = await w.ok("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link" }, 201);
    const linkIntent = `pi_cotax_ret_${order.number}`;
    await payLink(committed.orderEdit.id, 1130, linkIntent);
    await settle(order.id);
    const { return: ret } = await w.ok("POST", `/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: addedLineId, quantity: 1 }] }, 201);
    const { return: approved } = await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    const { refund } = await w.ok("POST", `/returns/${ret.id}/refund`, {}, 201);
    assert.equal(refund.amountMinor, 2260);
    const calls = w.stripe.refundCalls.filter((c) => (c.params.metadata as Json)?.order_id === order.id);
    assert.deepEqual(calls.map((c) => c.params.amount).sort(), [1130, 1130], "each payment returns its share");
    for (const call of calls) await bookRefundOn(call.id, call.params.payment_intent as string, call.params.amount as number, call.params.metadata as Record<string, string>);
    await settle(order.id);
    assert.equal(engineNet(since), 0, "the engine's own 1130 is reversed; Stripe lowers its Checkout sale for the refund of that charge");
    assert.equal(await attention(order.id), null);
  });

  async function bookRefundOn(id: string, paymentIntent: string, amount: number, metadata: Record<string, string>) {
    const event = stripeEvent("charge.refunded", chargeObject({ paymentIntent, orgId: w.shop.orgId, amountRefunded: amount,
      refunds: [{ id, amount, reason: "requested_by_customer", created: 1_800_000_600, metadata }] }));
    assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
  }
});
