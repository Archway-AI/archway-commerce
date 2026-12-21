// The tax rate changed between the sale and an edit. 2 x B sold at 5% through Checkout with automatic tax (Stripe keeps
// that sale); an edit at 13% swaps one B for A (2000 + 260) and the customer pays 1210 by link. The edit's own tax sale holds A's line; B's 1050
// credit comes off it as B's own net and tax (1000 + 50), so the line holds 1000 net and 210 tax after the edit. When A goes back, by a return
// (T8) or by an edit that removes it and a refund of the credit (T9), the reversal takes what the line holds, and Stripe ends holding no tax for
// A. A reversal Stripe refuses outright flags the order once and is not sent again; an outage is retried.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { reverseRefundTax, sweepStripeTax } from "../checkout/tax-sale.ts";
import { shops } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { eq } from "drizzle-orm";
import { sweepEditTax } from "./edit-tax.ts";
import { ADMIN_TOKEN, orderWorld, type OrderWorld } from "./test-support.ts";

type Json = any;

describe("returning a line an edit added after the tax rate changed", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("ratert", { stockA: 500 }); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  const q = async (sql: string, args: unknown[]) => (await w.t.pool.query(sql, args)).rows;
  const setRate = async (bps: number) => {
    await w.t.db.update(shops).set({ taxMode: "stripe_tax" }).where(eq(shops.orgId, w.shop.orgId));
    w.stripe.taxRateBps = bps;
  };
  const post = async (path: string, body: Json) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, { method: "POST",
      headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() as Json };
  };
  const settle = async (orderId: string) => {
    await sweepEditTax(w.db, w.stripe, w.shop.orgId);
    await sweepStripeTax(w.db, w.stripe, w.shop.orgId);
    await reverseRefundTax(w.db, w.stripe, w.shop.orgId, orderId).catch(() => {});
    await sweepEditTax(w.db, w.stripe, w.shop.orgId);
    await sweepStripeTax(w.db, w.stripe, w.shop.orgId);
  };
  const staged = async (orderId: string, stage: (path: string) => Promise<void>, body: Json = {}) => {
    const { calculatedOrder } = await w.ok("POST", `/orders/${orderId}/edit-sessions`, { by: "mike" }, 201);
    await stage(`/edit-sessions/${calculatedOrder.id}`);
    return w.admin("POST", `/edit-sessions/${calculatedOrder.id}/commit`, body);
  };

  let seq = 0;
  /** 2 x B at 5%, then at 13% one B swapped for A in one edit, the 1210 paid by link. Returns A's line and the edit's tax sale. */
  async function swapped(o: { refuse?: boolean } = {}) {
    const n = ++seq;
    await setRate(500);
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }], { tax: 125, shippingTax: 25 });
    const [b] = await q("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    await setRate(1300);
    let added = "";
    const done = await staged(order.id, async (p) => {
      await w.ok("PUT", `${p}/line-items/${b.id}/quantity`, { quantity: 1 });
      added = (await w.ok("POST", `${p}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201)).addedLineId;
    }, { collectBalance: "payment_link", by: "mike" });
    assert.deepEqual(done.json.balance, { kind: "owed", amountMinor: "1210" });
    const editId = done.json.orderEdit.id as string;
    const link = [...w.stripe.sessions.entries()].filter(([, v]) => (v.params.metadata as Json)?.order_edit_id === editId).at(-1)!;
    const { stripeEvent, deliver } = await import("../checkout/test-support.ts");
    const paid = stripeEvent("checkout.session.completed", { id: link[0], object: "checkout.session", metadata: link[1].params.metadata, payment_status: "paid", status: "complete",
      amount_total: 1210, currency: "cad", payment_intent: `pi_rate_${n}` });
    // The edit's credit comes off its sale once the link is paid: a refusal is made to happen there.
    w.stripe.rejectReverseTax = !!o.refuse;
    try {
      assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
      await settle(order.id);
    } finally {
      w.stripe.rejectReverseTax = false;
    }
    if (o.refuse) return { order, added, editId, sale: "" };
    const [edit] = await q("select tax_transaction_id from base.cm__order_edits where org_id=$1 and id=$2", [w.shop.orgId, editId]);
    assert.ok(edit.tax_transaction_id, "the edit's tax sale is recorded");
    // What the edit's sale holds for A once B's credit came off it: 2000 - 1000 net, 260 - 50 tax.
    assert.deepEqual(heldOn(edit.tax_transaction_id, added), { net: 1000, tax: 210 });
    return { order, added, editId, sale: edit.tax_transaction_id as string };
  }
  /** What a line of one of the fake's sales holds after every reversal Stripe accepted. */
  function heldOn(transaction: string, reference: string) {
    const sold = w.stripe.calculationLines.get(w.stripe.taxSales.get(transaction.slice("tax_sale_".length)) ?? "")?.get(reference);
    assert.ok(sold, `${transaction} sold ${reference}`);
    const taken = w.stripe.taxReversals.filter((r) => r.transaction === transaction).flatMap((r) => r.lines ?? []).filter((l) => l.reference === reference);
    return { net: sold.amount - taken.reduce((s, l) => s + l.amountMinor, 0), tax: sold.tax - taken.reduce((s, l) => s + l.taxMinor, 0) };
  }
  const refundRows = (orderId: string) => q("select amount_minor, tax_reversal_id from base.cm__refunds where org_id=$1 and order_id=$2 order by created_at, id", [w.shop.orgId, orderId]);
  const attention = async (orderId: string) => (await q("select attention_reason from base.cm__orders where id=$1", [orderId]))[0].attention_reason as string | null;

  async function returnA(orderId: string, added: string) {
    const made = await w.admin("POST", `/orders/${orderId}/returns`, { returnLineItems: [{ lineItemId: added, quantity: 1 }] });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const ret = made.json.return;
    const { return: approved } = await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    const refunded = await post(`/returns/${ret.id}/refund`, {});
    assert.equal(refunded.status, 201, JSON.stringify(refunded.json));
    assert.equal(refunded.json.refund.amountMinor, 2260);
  }

  test("T8: a return of A reverses what A's line holds (1000 net, 210 tax): Stripe holds no tax for A, and no refund is left unreversed", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order; PR #39 expects the return to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const { order, added, sale } = await swapped();
    await returnA(order.id, added);
    await settle(order.id);
    assert.deepEqual(heldOn(sale, added), { net: 0, tax: 0 });
    const rows = await refundRows(order.id);
    assert.equal(rows.length, 2, "one refund per payment: the link's 1210 and the original charge's 1050");
    for (const row of rows) assert.ok(row.tax_reversal_id, `refund of ${row.amount_minor} is settled`);
    assert.equal(await attention(order.id), null);
  });

  test("T9: an edit that removes A and a refund of its credit reverse what A's line holds: Stripe holds no tax for A", async () => {
    const { order, added, sale } = await swapped();
    const removal = await staged(order.id, async (p) => { await w.ok("PUT", `${p}/line-items/${added}/quantity`, { quantity: 0 }); });
    assert.equal(removal.status, 201, JSON.stringify(removal.json));
    assert.equal(removal.json.refundOffer.amountMinor, "2260");
    assert.equal((await post(`/orders/${order.id}/refunds`, { amountMinor: 2260, reason: "Order edit" })).status, 201);
    await settle(order.id);
    assert.deepEqual(heldOn(sale, added), { net: 0, tax: 0 });
    for (const row of await refundRows(order.id)) assert.ok(row.tax_reversal_id, `refund of ${row.amount_minor} is settled`);
    assert.equal(await attention(order.id), null);
  });

  /** T9's path: an edit takes A off and its 2260 credit is refunded by amount. FENCE1 (orders/fence.ts) allows it on an edited order; a return of A it refuses. */
  async function removeA(orderId: string, added: string) {
    const removal = await staged(orderId, async (p) => { await w.ok("PUT", `${p}/line-items/${added}/quantity`, { quantity: 0 }); });
    assert.equal(removal.status, 201, JSON.stringify(removal.json));
    assert.equal((await post(`/orders/${orderId}/refunds`, { amountMinor: 2260, reason: "Order edit" })).status, 201);
  }

  test("a tax reversal Stripe refuses outright flags the order once and is not sent again; one Stripe could not answer is retried and goes through", async () => {
    const { order, added, sale } = await swapped();
    w.stripe.rejectReverseTax = true;
    try {
      await removeA(order.id, added);
      await settle(order.id);
      const flagged = await attention(order.id);
      assert.match(flagged ?? "", /Stripe refused the tax reversal of refund [0-9a-f-]{36}; reconciliation required/);
      const sent = w.stripe.reverseTaxCalls;
      await settle(order.id);
      await settle(order.id);
      assert.equal(w.stripe.reverseTaxCalls, sent, "a refused reversal is not sent again");
      assert.equal(await attention(order.id), flagged, "one flag");
      for (const row of await refundRows(order.id)) assert.ok(row.tax_reversal_id, "the refund's tax is settled as far as it can be: it is not due again");
    } finally {
      w.stripe.rejectReverseTax = false;
    }
    assert.deepEqual(heldOn(sale, added), { net: 1000, tax: 210 }, "Stripe took nothing: a person reconciles it");

    const second = await swapped();
    w.stripe.failReverseTax = true;
    try {
      await removeA(second.order.id, second.added);
      await settle(second.order.id);
      assert.equal(await attention(second.order.id), null, "an outage is not a refusal");
      assert.ok((await refundRows(second.order.id)).some((r) => !r.tax_reversal_id), "the reversal is still due");
    } finally {
      w.stripe.failReverseTax = false;
    }
    await settle(second.order.id);
    assert.deepEqual(heldOn(second.sale, second.added), { net: 0, tax: 0 });
    assert.equal(await attention(second.order.id), null);
  });

  test("Stripe refusing the reversal of the edit's credit records it on the transfer, flags the order once, and does not send it again", async () => {
    const { order, added, editId } = await swapped({ refuse: true });
    const transfers = await q("select error, reversal_id from base.cm__edit_tax_transfers where org_id=$1 and edit_id=$2", [w.shop.orgId, editId]);
    assert.equal(transfers.length, 1);
    assert.match(transfers[0].error ?? "", /^Stripe refused the tax reversal of order edit [0-9a-f-]{36} credit .+; reconciliation required$/);
    assert.equal(transfers[0].reversal_id, null);
    const flagged = await attention(order.id);
    assert.match(flagged ?? "", /Stripe refused the tax reversal of order edit/);
    const calls = w.stripe.reverseTaxCalls;
    await settle(order.id);
    await settle(order.id);
    assert.equal(w.stripe.reverseTaxCalls, calls, "a refused credit is not sent again");
    assert.equal(await attention(order.id), flagged, "flagged once");
    const [edit] = await q("select tax_transaction_id from base.cm__order_edits where org_id=$1 and id=$2", [w.shop.orgId, editId]);
    assert.deepEqual(heldOn(edit.tax_transaction_id, added), { net: 2000, tax: 260 }, "nothing came off A's line");
  });

  // One added line of several units, returned one unit at a time. 3 x B at 5%; at 13% two B come off (a credit of
  // 2000 net + 100 tax) and `units` x A go on (2000 + 260 each), the difference paid by link. The edit's sale holds one line for A, which the credit
  // took 2000 net and 100 tax from. A unit that goes back reverses that unit's own 2000 net and 260 tax, as far as the line still holds them; only
  // what the line has left after that (here 160 of tax) goes back in the line's own mix.
  async function exchangedUnits(units: number, sold = 3, removed = 2) {
    const n = ++seq;
    await setRate(500);
    const order = await w.place([{ variant: w.shop.B, quantity: sold }], { tax: sold * 50 + 25, shippingTax: 25 });
    const [b] = await q("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    await setRate(1300);
    let added = "";
    const done = await staged(order.id, async (p) => {
      await w.ok("PUT", `${p}/line-items/${b.id}/quantity`, { quantity: sold - removed });
      added = (await w.ok("POST", `${p}/variants`, { variantId: w.shop.A.id, quantity: units }, 201)).addedLineId;
    }, { collectBalance: "payment_link", by: "mike" });
    const owed = units * 2260 - removed * 1050;
    assert.deepEqual(done.json.balance, { kind: "owed", amountMinor: String(owed) });
    const editId = done.json.orderEdit.id as string;
    const link = [...w.stripe.sessions.entries()].filter(([, v]) => (v.params.metadata as Json)?.order_edit_id === editId).at(-1)!;
    const { stripeEvent, deliver } = await import("../checkout/test-support.ts");
    const paid = stripeEvent("checkout.session.completed", { id: link[0], object: "checkout.session", metadata: link[1].params.metadata, payment_status: "paid", status: "complete",
      amount_total: owed, currency: "cad", payment_intent: `pi_units_${n}` });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    await settle(order.id);
    const [edit] = await q("select tax_transaction_id from base.cm__order_edits where org_id=$1 and id=$2", [w.shop.orgId, editId]);
    assert.ok(edit.tax_transaction_id, "the edit's tax sale is recorded");
    assert.deepEqual(heldOn(edit.tax_transaction_id, added), { net: units * 2000 - removed * 1000, tax: units * 260 - removed * 50 }, "what the line holds once the credit came off it");
    return { order, added, sale: edit.tax_transaction_id as string, credit: { net: removed * 1000, tax: removed * 50 } };
  }
  async function returnUnit(orderId: string, added: string) {
    const made = await w.admin("POST", `/orders/${orderId}/returns`, { returnLineItems: [{ lineItemId: added, quantity: 1 }] });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const ret = made.json.return;
    const { return: approved } = await w.ok("POST", `/returns/${ret.id}/approve`, {});
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    const refunded = await post(`/returns/${ret.id}/refund`, {});
    assert.equal(refunded.status, 201, JSON.stringify(refunded.json));
    assert.equal(refunded.json.refund.amountMinor, 2260);
  }
  /** What the reversals Stripe accepted took off the edit's sale line so far. */
  const reversedOn = (transaction: string, reference: string) => w.stripe.taxReversals.filter((r) => r.transaction === transaction).flatMap((r) => r.lines ?? [])
    .filter((l) => l.reference === reference).reduce((sum, l) => ({ net: sum.net + l.amountMinor, tax: sum.tax + l.taxMinor }), { net: 0, tax: 0 });

  // `removed` B come off at 13% (a credit of 1000 + 50 each), `units` x A go on as one line, and the units go back one at a time.
  for (const [units, sold, removed] of [[2, 3, 2], [3, 3, 2], [2, 2, 1]] as const) {
    test(`T21: ${units} units of one added line (${removed} of ${sold} B swapped) returned one at a time reverse each unit's own mix, and Stripe ends holding none of the line`, { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order; PR #39 expects the return to go through. Open question in TAXREC1 REPORT.md" }, async () => {
      const { order, added, sale, credit } = await exchangedUnits(units, sold, removed);
      const before = reversedOn(sale, added);
      assert.deepEqual(before, credit, "only the credit came off so far");
      const steps: { net: number; tax: number }[] = [];
      for (let unit = 1; unit <= units; unit++) {
        await returnUnit(order.id, added);
        await settle(order.id);
        const now = reversedOn(sale, added);
        steps.push({ net: now.net - before.net - steps.reduce((s, x) => s + x.net, 0), tax: now.tax - before.tax - steps.reduce((s, x) => s + x.tax, 0) });
      }
      // The first units go back at their own 2000 + 260 while the line holds them; the last takes what is left of the line.
      const rest = { net: units * 2000 - credit.net - (units - 1) * 2000, tax: units * 260 - credit.tax - (units - 1) * 260 };
      const expected = Array.from({ length: units }, (_, i) => i < units - 1 ? { net: 2000, tax: 260 } : rest);
      assert.deepEqual(steps, expected, "net and tax taken off the line by each unit's return");
      assert.deepEqual(heldOn(sale, added), { net: 0, tax: 0 }, "Stripe holds no tax for the line");
      for (const row of await refundRows(order.id)) assert.ok(row.tax_reversal_id, `refund of ${row.amount_minor} is settled`);
      assert.equal(await attention(order.id), null);
    });
  }

  // 3 x B sold through Checkout with automatic tax (Stripe keeps that sale). The rate then moves, one B is swapped for two A
  // (2000 each) in an edit, and the difference is paid by link. The edit's sale holds the A line (4000 net) less B's credit, which came off it at B's own
  // net and tax. One A goes back.
  //   Rate UP (5% to 13%, T26u): A carries 260 a unit and the line still holds the unit's own tax. The reversal is exact and nothing is flagged.
  //   Rate DOWN (13% to 5%, T26): A carries 100 a unit, but B's credit took 130 of the line's 200 tax, so the line holds 70. The unit's own 100 does not
  //   fit. The line gives back all it holds (2030 net, 70 tax), the reversal IS sent, Stripe is left 30 over the order's tax, and the order is flagged.
  for (const [name, from, to] of [["T26 rate down 13% to 5%", 1300, 500], ["T26u rate up 5% to 13%", 500, 1300]] as const) {
    test(`${name}: one of two A returned after a swap`, { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order; PR #39 expects the return to go through. Open question in TAXREC1 REPORT.md" }, async () => {
      const n = ++seq;
      await setRate(from);
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { tax: Math.round(3500 * from / 10000), shippingTax: Math.round(500 * from / 10000) });
      const [b] = await q("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
      await setRate(to);
      let added = "";
      const done = await staged(order.id, async (p) => {
        await w.ok("PUT", `${p}/line-items/${b.id}/quantity`, { quantity: 2 });
        added = (await w.ok("POST", `${p}/variants`, { variantId: w.shop.A.id, quantity: 2 }, 201)).addedLineId;
      }, { collectBalance: "payment_link", by: "mike" });
      const unit = 2000 + Math.round(2000 * to / 10000);
      const credit = 1000 + Math.round(1000 * from / 10000);
      assert.deepEqual(done.json.balance, { kind: "owed", amountMinor: String(2 * unit - credit) });
      const editId = done.json.orderEdit.id as string;
      const link = [...w.stripe.sessions.entries()].filter(([, v]) => (v.params.metadata as Json)?.order_edit_id === editId).at(-1)!;
      const { stripeEvent, deliver } = await import("../checkout/test-support.ts");
      const paid = stripeEvent("checkout.session.completed", { id: link[0], object: "checkout.session", metadata: link[1].params.metadata, payment_status: "paid", status: "complete",
        amount_total: 2 * unit - credit, currency: "cad", payment_intent: `pi_down_${n}` });
      assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
      await settle(order.id);
      const [edit] = await q("select tax_transaction_id from base.cm__order_edits where org_id=$1 and id=$2", [w.shop.orgId, editId]);
      const sale = edit.tax_transaction_id as string;
      assert.equal(await attention(order.id), null, "nothing is wrong before the return");
      const made = await w.admin("POST", `/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: added, quantity: 1 }] });
      assert.equal(made.status, 201, JSON.stringify(made.json));
      const { return: approved } = await w.ok("POST", `/returns/${made.json.return.id}/approve`, {});
      await w.ok("POST", `/returns/${made.json.return.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: made.json.return.returnLineItems[0].id, quantity: 1 }] });
      const refunded = await post(`/returns/${made.json.return.id}/refund`, {});
      assert.equal(refunded.status, 201, JSON.stringify(refunded.json));
      assert.equal(refunded.json.refund.amountMinor, unit);
      await settle(order.id);
      const taken = reversedOn(sale, added);
      const held = heldOn(sale, added);
      // The tax the order keeps is the two kept B at their rate, the shipping, and the one A kept at its rate. Stripe keeps the original sale's tax
      // and whatever its edit sale still holds.
      const orderTax = 2 * Math.round(1000 * from / 10000) + Math.round(500 * from / 10000) + Math.round(2000 * to / 10000);
      const stripeTax = Math.round(3500 * from / 10000) + held.tax;
      for (const row of await refundRows(order.id)) assert.ok(row.tax_reversal_id, `refund of ${row.amount_minor} is settled`);
      if (to > from) {
        assert.deepEqual(taken, { net: 1000 + 2000, tax: 50 + 260 }, "T26u: the credit and the unit, each at its own net and tax");
        assert.equal(stripeTax, orderTax, "T26u: Stripe holds the order's tax");
        assert.equal(await attention(order.id), null, "T26u: exact, no flag");
      } else {
        assert.deepEqual(taken, { net: 1000 + 2030, tax: 130 + 70 }, "T26: the unit goes back at all the tax the line holds");
        assert.deepEqual(held, { net: 970, tax: 0 });
        assert.equal(stripeTax - orderTax, 30, "T26: Stripe is left 30 over");
        assert.match(await attention(order.id) ?? "", /Refund [0-9a-f-]{36} took back another tax than the order's own split.*reconciliation required/, "T26: flagged");
      }
    });
  }

  // The rate-up mirror of T26. Every B of the order comes off at 5% and A goes on at 13%, so the edit's sale holds A's line less the
  // credit (net and tax at 5%) and no more: one A going back takes all the line holds, though the order still has an A. The sale is then emptied while
  // the order keeps the tax of the unit that stays (260, less the 50 a credited B left on the original sale each). The reversal is sent and
  // the order is flagged: Stripe would end holding another tax than the order, and nothing said so.
  for (const [units, sold] of [[2, 3], [3, 5]] as const) {
    test(`T27: ${units} x A bought with all ${sold} B swapped at 5% to 13%: one A returned empties the edit's sale while the order keeps A, so the order is flagged`, { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order; PR #39 expects the return to go through. Open question in TAXREC1 REPORT.md" }, async () => {
      const { order, added, sale } = await exchangedUnits(units, sold, sold);
      assert.equal(await attention(order.id), null, "nothing is wrong before the return");
      await returnUnit(order.id, added);
      await settle(order.id);
      const held = heldOn(sale, added);
      // Stripe keeps the original sale (sold B and shipping at 5%) and holds what the edit's line still holds; the order keeps the A it did not return.
      const orderTax = 25 + (units - 1) * 260;
      const stripeTax = sold * 50 + 25 + held.tax;
      assert.notEqual(stripeTax, orderTax, "Stripe and the order end apart");
      for (const row of await refundRows(order.id)) assert.ok(row.tax_reversal_id, `refund of ${row.amount_minor} is settled`);
      assert.match(await attention(order.id) ?? "", /Refund [0-9a-f-]{36} took back another tax than the order's own split.*reconciliation required/, "flagged");
    });
  }
  // 5 x B at 5%, four swapped for 3 x A at 13%: the line holds 3 x 2000 less four credits, so the first A back is exact and the
  // second takes all the line holds while the order keeps its own tax for the unit that stays. Only the second return is flagged.
  test("T27f: 5 x B, four swapped for 3 x A at 5% to 13%: the first A back is exact, the second leaves Stripe apart from the order and is flagged", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order; PR #39 expects the return to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const { order, added, sale } = await exchangedUnits(3, 5, 4);
    await returnUnit(order.id, added);
    await settle(order.id);
    assert.equal(await attention(order.id), null, "the first return is exact: no flag");
    await returnUnit(order.id, added);
    await settle(order.id);
    const held = heldOn(sale, added);
    const orderTax = 50 + 25 + 260;
    const stripeTax = 5 * 50 + 25 + held.tax;
    assert.notEqual(stripeTax, orderTax, "Stripe and the order end apart");
    assert.match(await attention(order.id) ?? "", /Refund [0-9a-f-]{36} took back another tax than the order's own split.*reconciliation required/, "the second return is flagged");
  });
  test("T27u: the same swap with part of the B kept (the line's tax still covers the unit that stays): exact, no flag", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order; PR #39 expects the return to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const { order, added, sale } = await exchangedUnits(2, 3, 2);
    await returnUnit(order.id, added);
    await settle(order.id);
    const held = heldOn(sale, added);
    assert.equal(3 * 50 + 25 + held.tax, 1 * 50 + 25 + 260, "Stripe holds the order's tax: one B, shipping, one A");
    assert.equal(await attention(order.id), null);
  });

  // A refund that names the line (refundLineItems) has no returned-line split, so Stripe takes it off the edit's sale
  // flat, at the sale's own mix. After a rate change that sale holds a mix other than the unit's own: the order is flagged.
  test("T28: refundLineItems of one A after the swap of every B (rate up) reverses flat, and the order is flagged because Stripe's split can differ", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses an item refund on an edited order; PR #39 expects the item refund to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    const { order, added, sale } = await exchangedUnits(2, 3, 3);
    const lined = await post(`/orders/${order.id}/refunds`, { amountMinor: 2260, reason: "lined", refundLineItems: [{ lineItemId: added, quantity: 1 }] });
    assert.equal(lined.status, 201, JSON.stringify(lined.json));
    await settle(order.id);
    assert.ok(w.stripe.taxReversals.some((r) => r.transaction === sale && !r.lines), "the edit's sale was reversed flat");
    for (const row of await refundRows(order.id)) assert.ok(row.tax_reversal_id, `refund of ${row.amount_minor} is settled`);
    assert.match(await attention(order.id) ?? "", /Refund [0-9a-f-]{36} reversed an edit's tax sale flat.*reconciliation required/);
  });

  // An order placed before Stripe Tax has no sale of its own at Stripe (its checkout was not in stripe_tax mode), and
  // settleMerchandiseCredits takes a credit off the destination's own sale for it, as it does for a Stripe Tax checkout. That flat amount is gone from
  // the sale as surely as a refund of it, so a credit the sale can no longer give back is not sent and the order is flagged.
  test("F1p: an order placed before Stripe Tax: an edit's sale is not reversed for more than it holds", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses an item refund on an edited order, and an edit while that item refund is live; PR #39 expects both to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    await w.t.db.update(shops).set({ taxMode: "none" }).where(eq(shops.orgId, w.shop.orgId));
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }]);
    const [b] = await q("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    await setRate(1300);
    let added = "";
    const first = await staged(order.id, async (p) => {
      await w.ok("PUT", `${p}/line-items/${b.id}/quantity`, { quantity: 2 });
      added = (await w.ok("POST", `${p}/variants`, { variantId: w.shop.A.id, quantity: 2 }, 201)).addedLineId;
    }, { collectBalance: "payment_link", by: "mike" });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const editId = first.json.orderEdit.id as string;
    const link = [...w.stripe.sessions.entries()].filter(([, v]) => (v.params.metadata as Json)?.order_edit_id === editId).at(-1)!;
    const { stripeEvent, deliver } = await import("../checkout/test-support.ts");
    const owed = Number(first.json.balance.amountMinor);
    const paid = stripeEvent("checkout.session.completed", { id: link[0], object: "checkout.session", metadata: link[1].params.metadata, payment_status: "paid", status: "complete",
      amount_total: owed, currency: "cad", payment_intent: `pi_pre_${++seq}` });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    await settle(order.id);
    const [edit] = await q("select tax_transaction_id from base.cm__order_edits where org_id=$1 and id=$2", [w.shop.orgId, editId]);
    const sale = edit.tax_transaction_id as string;
    const reversedGross = () => w.stripe.taxReversals.filter((r) => r.transaction === sale).reduce((sum, r) => sum + r.amountMinor, 0);
    const soldGross = () => [...(w.stripe.calculationLines.get(w.stripe.taxSales.get(sale.slice("tax_sale_".length)) ?? "")?.values() ?? [])].reduce((sum, l) => sum + l.amount + l.tax, 0);
    assert.equal(reversedGross(), 1000, "B's credit came off the edit's sale as a flat amount");
    const more = await staged(order.id, async (p) => { await w.ok("POST", `${p}/variants`, { variantId: w.shop.A.id, quantity: 1, allowDuplicates: true }, 201); }, { collectBalance: "payment_link", by: "mike" });
    assert.equal(more.status, 201, JSON.stringify(more.json));
    await settle(order.id);
    const lined = await post(`/orders/${order.id}/refunds`, { amountMinor: 2100, reason: "lined", refundLineItems: [{ lineItemId: added, quantity: 1 }] });
    assert.equal(lined.status, 201, JSON.stringify(lined.json));
    await settle(order.id);
    const off = await staged(order.id, async (p) => { await w.ok("PUT", `${p}/line-items/${added}/quantity`, { quantity: 1 }); }, { collectBalance: "payment_link", by: "mike" });
    assert.equal(off.status, 201, JSON.stringify(off.json));
    await settle(order.id);
    assert.ok(reversedGross() <= soldGross(), `the sale holds ${soldGross()} and was reversed for ${reversedGross()}`);
    assert.match(await attention(order.id) ?? "", /cannot map credit .+ to sufficient original tax sale capacity; reconciliation required/);
  });

  // A sale is never asked to give back more than it holds. 3 x B at 13% through Checkout with automatic tax; one B is
  // swapped for two A and paid by link (the edit's sale holds 4520: 4000 + 520, and B's credit of 1130 comes off it as a flat amount); one more A is
  // added unpaid; 2100 is refunded on the first A line; then an edit takes one A off, whose credit (2260) would pay for the unpaid A. The edit's sale has
  // 4520 - 1130 - 2100 = 1290 left, so it cannot give back 2260: the credit is not sent, and the order is flagged. (Counting only the refund left 2420
  // and Stripe was reversed for 5490 of a 4520 sale.)
  test("F1: an edit's sale is not reversed for more than it holds when the credit that paid for it came off as a flat amount: the order is flagged instead", { skip: "FENCE1 (src/orders/fence.ts, owner ruling 8 Dec) refuses an item refund on an edited order, and an edit while that item refund is live; PR #39 expects both to go through. Open question in TAXREC1 REPORT.md" }, async () => {
    await setRate(1300);
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { tax: 455, shippingTax: 65 });
    const [b] = await q("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
    let added = "";
    const first = await staged(order.id, async (p) => {
      await w.ok("PUT", `${p}/line-items/${b.id}/quantity`, { quantity: 2 });
      added = (await w.ok("POST", `${p}/variants`, { variantId: w.shop.A.id, quantity: 2 }, 201)).addedLineId;
    }, { collectBalance: "payment_link", by: "mike" });
    assert.deepEqual(first.json.balance, { kind: "owed", amountMinor: "3390" });
    const editId = first.json.orderEdit.id as string;
    const link = [...w.stripe.sessions.entries()].filter(([, v]) => (v.params.metadata as Json)?.order_edit_id === editId).at(-1)!;
    const { stripeEvent, deliver } = await import("../checkout/test-support.ts");
    const paid = stripeEvent("checkout.session.completed", { id: link[0], object: "checkout.session", metadata: link[1].params.metadata, payment_status: "paid", status: "complete",
      amount_total: 3390, currency: "cad", payment_intent: `pi_flat_${++seq}` });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    await settle(order.id);
    const [edit] = await q("select tax_transaction_id from base.cm__order_edits where org_id=$1 and id=$2", [w.shop.orgId, editId]);
    const sale = edit.tax_transaction_id as string;
    const reversedGross = () => w.stripe.taxReversals.filter((r) => r.transaction === sale).reduce((sum, r) => sum + r.amountMinor, 0);
    assert.equal(reversedGross(), 1130, "B's credit came off the edit's sale as a flat amount");
    const more = await staged(order.id, async (p) => { await w.ok("POST", `${p}/variants`, { variantId: w.shop.A.id, quantity: 1, allowDuplicates: true }, 201); }, { collectBalance: "payment_link", by: "mike" });
    assert.deepEqual(more.json.balance, { kind: "owed", amountMinor: "2260" });
    await settle(order.id);
    const lined = await post(`/orders/${order.id}/refunds`, { amountMinor: 2100, reason: "lined", refundLineItems: [{ lineItemId: added, quantity: 1 }] });
    assert.equal(lined.status, 201, JSON.stringify(lined.json));
    await settle(order.id);
    assert.equal(reversedGross(), 1130 + 2100);
    assert.equal(await attention(order.id), null, "nothing is wrong yet");
    const off = await staged(order.id, async (p) => { await w.ok("PUT", `${p}/line-items/${added}/quantity`, { quantity: 1 }); }, { collectBalance: "payment_link", by: "mike" });
    assert.equal(off.status, 201, JSON.stringify(off.json));
    await settle(order.id);
    assert.ok(reversedGross() <= 4520, `the sale holds 4520 and was reversed for ${reversedGross()}`);
    assert.equal(reversedGross(), 1130 + 2100, "the credit the sale cannot give back is not sent");
    const flagged = await attention(order.id);
    assert.match(flagged ?? "", /cannot map credit .+ to sufficient original tax sale capacity; reconciliation required/);
    const [transfer] = await q("select error, reversal_id from base.cm__edit_tax_transfers where org_id=$1 and order_id=$2 and error is not null", [w.shop.orgId, order.id]);
    assert.ok(transfer && transfer.reversal_id === null, "the transfer records why it was not sent");
  });
});
