// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// An order edit that takes off a paid exchange item that has not shipped must not offer back more than the exchange holds. B (10.00)
// is exchanged for A (20.00); the 10.00 balance is paid. While B has not come back the shop holds 10.00 for A and the customer still has B, so removing A
// offers 10.00 back, not 20.00. Once B is back the exchange holds all of A's price, and the edit offers it (the edit is the way out when the customer cancels).
// The edit itself is never refused, and the order's totals still add up.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

describe("an edit that removes an unshipped exchange item offers what the exchange holds", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f7edit", { stockA: 20 }); });
  after(async () => { await w.done(); });

  async function upgrade() {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const { rows: [b] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const ret = (await w.ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: b.id, quantity: 1, returnReason: "OTHER" }], exchangeLineItems: [{ variantId: w.shop.A.id, quantity: 1 }],
    }, 201)).return as Json;
    const s = (await w.ok("POST", `/returns/${ret.id}/settle`, { mode: "payment_link" }, 201)).settlement as Json;
    assert.equal(s.amountMinor, "1000");
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
      id: s.stripeCheckoutSessionId, object: "checkout.session", payment_status: "paid", amount_total: 1000, currency: "cad", payment_intent: `pi_f7edit_${order.number}`,
      metadata: { org_id: w.shop.orgId, order_id: order.id, return_id: ret.id, return_settlement_id: s.id },
    }))).status, 200);
    const { rows: [a] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and added_by_return_id = $3", [w.shop.orgId, order.id, ret.id]);
    return { order, ret, a: a.id as string };
  }
  async function removeA(order: Json, lineId: string) {
    const session = ((await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder) as Json;
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${lineId}/quantity`, { quantity: 0 });
    return w.ok("POST", `/edit-sessions/${session.id}/commit`, {}, 201);
  }
  const violations = async (order: Json) => formatViolations((await checkInvariants(w.t.pool)).filter((v) => v.ref === `#${order.number}`));

  test.skip("B has not come back: the edit goes through and offers the 10.00 the exchange holds, not A's 20.00", async () => {
    const { order, a } = await upgrade();
    const done = await removeA(order, a);
    assert.equal(done.refundOffer.amountMinor, "1000", JSON.stringify(done.refundOffer));
    assert.equal(await violations(order), "");
  });

  test.skip("B is back: the edit offers all of A's 20.00", async () => {
    const { order, ret, a } = await upgrade();
    const d = await w.ok("GET", `/returns/${ret.id}`, undefined);
    const r = (d.return ?? d) as Json;
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: r.version, returnLineItems: r.returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
    const done = await removeA(order, a);
    assert.equal(done.refundOffer.amountMinor, "2000", JSON.stringify(done.refundOffer));
    assert.equal(await violations(order), "");
  });
});
