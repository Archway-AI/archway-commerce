// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// Paying an exchange's balance adds to what the order captured (bookExchangeCharge, db/0719), but left financial_status as it was.
// An order refunded in full, then paid a balance, still said "refunded" with captured 3000 and refunded 2000, and financial_status_matches_money
// failed. The status is worked out again from the money whenever the balance is booked: here, partially refunded.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

describe("an exchange balance paid sets the order's financial status from its money", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f4exstatus"); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  /** Two B (20.00) placed and shipped; one goes back for A (20.00 for 10.00: the buyer owes 10.00). `refundFirst` refunds all that was captured first. */
  async function paidBalance(refundFirst: boolean) {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const ret = (await w.ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "COLOR" }], exchangeLineItems: [{ variantId: w.shop.A.id, quantity: 1 }],
    }, 201)).return as Json;
    if (refundFirst) {
      const { rows: [o] } = await w.t.pool.query("select captured_minor::int as captured from base.cm__orders where id = $1", [order.id]);
      await w.ok("POST", `/orders/${order.number}/refunds`, { amountMinor: o.captured, reason: "other" }, 201);
      const { rows: [r] } = await w.t.pool.query("select financial_status from base.cm__orders where id = $1", [order.id]);
      assert.equal(r.financial_status, "refunded");
    }
    const s = (await w.ok("POST", `/returns/${ret.id}/settle`, { mode: "payment_link" }, 201)).settlement as Json;
    const paid = stripeEvent("checkout.session.completed", {
      id: s.stripeCheckoutSessionId, object: "checkout.session", payment_status: "paid", amount_total: 1000, currency: "cad", payment_intent: `pi_f4_status_${order.number}`,
      metadata: { org_id: w.shop.orgId, order_id: order.id, return_id: ret.id, return_settlement_id: s.id } });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    const { rows: [o] } = await w.t.pool.query("select financial_status, captured_minor::text as captured, refunded_minor::text as refunded, exchange_paid_minor::text as exchange from base.cm__orders where id = $1", [order.id]);
    return { order, o };
  }

  test.skip("refunded in full, then the balance paid: partially refunded, and the invariants hold", async () => {
    const { order, o } = await paidBalance(true);
    assert.equal(o.exchange, "1000", JSON.stringify(o));
    assert.equal(o.financial_status, "partially_refunded", JSON.stringify(o));
    assert.equal(formatViolations((await checkInvariants(w.t.pool)).filter((v) => v.ref === `#${order.number}`)), "");
  });

  test.skip("paid, then the balance paid: still paid, and the invariants hold", async () => {
    const { order, o } = await paidBalance(false);
    assert.equal(o.financial_status, "paid", JSON.stringify(o));
    assert.equal(formatViolations((await checkInvariants(w.t.pool)).filter((v) => v.ref === `#${order.number}`)), "");
  });
});
