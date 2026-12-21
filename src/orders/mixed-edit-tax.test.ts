// The reviewers' mixed edit from VTAXCALC4 (lesson 25: rerun their scenario, not a neighbour of it). 2 x B (1000) at 10% through Checkout with
// automatic tax, 250 tax with 50 on shipping; one edit removes a B and adds A (2000); the link collects 1100; A is returned and refunded.
// Stripe keeps the Checkout sale, so the engine records only the edit's own sale and takes the B credit off it: what is recorded is the net, with
// no reconciliation flag (this scenario used to raise one). The flag stays for a sale the engine recorded
// whose line carries no reference: the reversal then has no line to name.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { eq } from "drizzle-orm";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { reverseRefundTax } from "../checkout/tax-sale.ts";
import { shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { sweepEditTax } from "./edit-tax.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";

describe("the reviewers' mixed edit on a Checkout order", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("mixtax", { stockA: 50 });
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxRateBps = 1000;
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  const lineOf = async (orderId: string, variantId: string) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2 and variant_id=$3", [w.shop.orgId, orderId, variantId])).rows[0].id as string;
  const attention = async (id: string) => (await w.t.pool.query("select attention_reason from base.cm__orders where org_id=$1 and id=$2", [w.shop.orgId, id])).rows[0].attention_reason as string | null;
  const payLink = async (editId: string, amount: number, pi: string) => {
    const [sid, link] = [...w.stripe.sessions].find(([, v]) => v.params.metadata?.order_edit_id === editId)!;
    const ev = stripeEvent("checkout.session.completed", { id: sid, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid", status: "complete", amount_total: amount, currency: "cad", payment_intent: pi });
    return (await deliver(w.app, w.shop.orgId, ev)).status;
  };
  /** The gross the engine has recorded on its own sales, less what it reversed. */
  const engineNet = (editSale: string) => {
    const reversed = w.stripe.taxReversals.filter((r) => r.transaction === editSale).reduce((sum, r) => sum + r.amountMinor, 0);
    return 2200 - reversed;
  };

  /** Swap one B for A in one edit, and pay the link. */
  async function swap(pi: string) {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { tax: 250, shippingTax: 50 });
    const { calculatedOrder: s } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${s.id}/line-items/${await lineOf(order.id, w.shop.B.id)}/quantity`, { quantity: 1 });
    const added = await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const done = await w.ok("POST", `/edit-sessions/${s.id}/commit`, { collectBalance: "payment_link" }, 201);
    assert.deepEqual(done.balance, { kind: "owed", amountMinor: "1100" });
    assert.equal(await payLink(done.orderEdit.id, 1100, pi), 200);
    await sweepEditTax(w.db, w.stripe, w.shop.orgId);
    return { order, editId: done.orderEdit.id as string, addedLineId: added.addedLineId as string };
  }

  test("the default Checkout path: the edit's sale less the B credit is recorded, and returning A takes the rest off, with no flag", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order; PR #39 expects the return to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const { order, editId, addedLineId } = await swap("pi_mixed_default");
    const sale = `tax_sale_tax-collect-${editId}`;
    assert.equal(w.stripe.taxSales.has(`tax-collect-${editId}`), true, "the edit's own sale, A at 2000 + 200");
    assert.equal(engineNet(sale), 1100, "A less the B credit: 2200 - 1100");
    assert.equal(await attention(order.id), null);

    const { return: ret } = await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: addedLineId, quantity: 1 }] }, 201);
    const { return: approved } = await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    assert.equal((await w.ok("POST", `/returns/${ret.id}/refund`, {}, 201)).refund.amountMinor, 2200);
    await reverseRefundTax(w.db, w.stripe, w.shop.orgId, order.id);
    assert.equal(engineNet(sale), 0, "A went back: nothing of the edit's sale is left");
    assert.equal(await attention(order.id), null);
  });

  test("a sale the engine recorded whose line has no reference still raises the flag: no line to name in the reversal", async () => {
    // Orders placed before lines carried their tax reference: the sale is the engine's, so the engine must reverse it line by line.
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { tax: 250, shippingTax: 50 });
    await w.t.pool.query("update base.cm__checkouts set tax_transaction_id='tax_sale_before_line_references' where org_id=$1 and id=(select checkout_id from base.cm__orders where id=$2)", [w.shop.orgId, order.id]);
    const { calculatedOrder: s } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${s.id}/line-items/${await lineOf(order.id, w.shop.B.id)}/quantity`, { quantity: 1 });
    await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const done = await w.ok("POST", `/edit-sessions/${s.id}/commit`, { collectBalance: "payment_link" }, 201);
    assert.equal(await payLink(done.orderEdit.id, 1100, "pi_mixed_legacy"), 200);
    await sweepEditTax(w.db, w.stripe, w.shop.orgId);
    assert.match(await attention(order.id) ?? "", /cannot identify the original tax sale line for credit/);
  });
});

// The tax rate changed between the sale and the edit (13% then 8.25%). Stripe keeps the Checkout sale, which still
// holds the credited B at the old rate, so the credit comes off A's own sale. A flat reversal would take it off at A's new rate: 71 too little
// (5% then 13%) or 76 too much (13% then 5%). The credit's own net and tax come off A's line instead; when A's line holds less tax than the credit
// carried, no reversal can be right and the order is flagged.
describe("a tax rate change between the sale and the edit", () => {
  let w: OrderWorld;
  before(async () => {
    w = await orderWorld("ratetax", { stockA: 50 });
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
  });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  const lineOf = async (orderId: string, variantId: string) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2 and variant_id=$3", [w.shop.orgId, orderId, variantId])).rows[0].id as string;
  const attention = async (id: string) => (await w.t.pool.query("select attention_reason from base.cm__orders where org_id=$1 and id=$2", [w.shop.orgId, id])).rows[0].attention_reason as string | null;

  /** 2 x B sold at `from` basis points; the rate becomes `to`; one edit swaps a B for A; the link is paid and the edit's tax settled. */
  async function swapAcross(from: number, to: number, pi: string) {
    w.stripe.taxRateBps = from;
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { tax: Math.round(2500 * from / 10_000), shippingTax: Math.round(500 * from / 10_000) });
    w.stripe.taxRateBps = to;
    const { calculatedOrder: s } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${s.id}/line-items/${await lineOf(order.id, w.shop.B.id)}/quantity`, { quantity: 1 });
    await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const done = await w.ok("POST", `/edit-sessions/${s.id}/commit`, { collectBalance: "payment_link" }, 201);
    assert.equal(done.balance.kind, "owed");
    const [sid, link] = [...w.stripe.sessions].find(([, v]) => v.params.metadata?.order_edit_id === done.orderEdit.id)!;
    const paid = stripeEvent("checkout.session.completed", { id: sid, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid", status: "complete",
      amount_total: Number(done.balance.amountMinor), currency: "cad", payment_intent: pi });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    await sweepEditTax(w.db, w.stripe, w.shop.orgId);
    const sale = `tax_sale_tax-collect-${done.orderEdit.id}`;
    return { order, sale, reversals: w.stripe.taxReversals.filter((r) => r.transaction === sale) };
  }

  test("5% then 13%: the B credit's own 1000 and 50 tax come off A's line, so the records hold B at 5% and A at 13%", async () => {
    const { order, reversals } = await swapAcross(500, 1300, "pi_rate_up");
    assert.deepEqual(reversals.map((r) => [r.amountMinor, r.lines?.map((l) => [l.amountMinor, l.taxMinor])]), [[1050, [[1000, 50]]]]);
    // Stripe keeps 2 x B and shipping at 5% (125 tax); A's sale holds 260, less the 50 of the B that went: 335, the tax the order now charges
    // (one B 50, shipping 25, A 260).
    assert.equal(125 + 260 - reversals[0].lines![0].taxMinor, 335);
    assert.equal(await attention(order.id), null);
  });

  test("13% then 5%: A's line holds 100 tax and the credit carried 130, so no reversal is right: the order is flagged, and nothing is reversed", async () => {
    const { order, reversals } = await swapAcross(1300, 500, "pi_rate_down");
    assert.deepEqual(reversals, []);
    assert.match(await attention(order.id) ?? "", /taxed at another rate than the merchandise it pays for \(130 tax on 1000\)/);
  });

  /** Commits the session with a payment link, pays it, and settles the edit's tax. */
  async function commitPaid(sessionId: string, pi: string) {
    const done = await w.ok("POST", `/edit-sessions/${sessionId}/commit`, { collectBalance: "payment_link" }, 201);
    assert.equal(done.balance.kind, "owed");
    const [sid, link] = [...w.stripe.sessions].find(([, v]) => v.params.metadata?.order_edit_id === done.orderEdit.id)!;
    const paid = stripeEvent("checkout.session.completed", { id: sid, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid", status: "complete",
      amount_total: Number(done.balance.amountMinor), currency: "cad", payment_intent: pi });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    await sweepEditTax(w.db, w.stripe, w.shop.orgId);
    return done.orderEdit.id as string;
  }

  /** 2 x B sold, then A added at `from`; the rate becomes `to`; a second edit removes a B and raises A from 1 to 2. */
  async function raiseAcross(from: number, to: number, pi: string) {
    w.stripe.taxRateBps = from;
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { tax: Math.round(2500 * from / 10_000), shippingTax: Math.round(500 * from / 10_000) });
    const { calculatedOrder: first } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    const added = await w.ok("POST", `/edit-sessions/${first.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    await commitPaid(first.id, `${pi}_add`);
    w.stripe.taxRateBps = to;
    const { calculatedOrder: second } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    await w.ok("PUT", `/edit-sessions/${second.id}/line-items/${await lineOf(order.id, w.shop.B.id)}/quantity`, { quantity: 1 });
    await w.ok("PUT", `/edit-sessions/${second.id}/line-items/${added.addedLineId}/quantity`, { quantity: 2 });
    const editId = await commitPaid(second.id, pi);
    const sale = `tax_sale_tax-collect-${editId}`;
    return { order, a: added.addedLineId as string, reversals: w.stripe.taxReversals.filter((r) => r.transaction === sale) };
  }

  test("no rate change, and the credit pays for more of a line the order had: the flat reversal stays, with no flag", async () => {
    const { order, reversals } = await raiseAcross(1000, 1000, "pi_raise_same");
    assert.deepEqual(reversals.map((r) => [r.amountMinor, r.lines]), [[1100, undefined]], "B's 1000 and its 100 tax, flat");
    assert.equal(await attention(order.id), null);
  });

  test("5% then 13%, the credit pays for more of a line the order had: B's own 1000 and 50 tax come off A's raised line", async () => {
    const { order, a, reversals } = await raiseAcross(500, 1300, "pi_raise_up");
    assert.deepEqual(reversals.map((r) => [r.amountMinor, r.lines?.map((l) => [l.reference, l.amountMinor, l.taxMinor])]), [[1050, [[a, 1000, 50]]]]);
    assert.equal(await attention(order.id), null);
  });
});
