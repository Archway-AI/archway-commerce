// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// A line an exchange added is refunded only up to the money collected for it: the exchange's paid balance plus
// what its return's received items were worth (less fees), less what was already paid back. B (10.00) is bought and exchanged up for A (20.00);
// the 10.00 balance is paid; A ships, comes back and is received. When B arrived first, A's return pays 20.00. When B never arrives, the shop
// holds 10.00 for A, so A's return pays at most 10.00. An exchange item that was never paid for or shipped cannot be returned at all.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

describe("an exchange item's refund is capped by the money collected for it", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f6excap"); });
  after(async () => { await w.done(); });

  /** B bought and shipped, then a return of B for A: an upgrade with a 10.00 balance (or, with `swapFor`, for another variant). */
  async function upgrade(swapFor = w.shop.A) {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const ret = (await w.ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "COLOR" }], exchangeLineItems: [{ variantId: swapFor.id, quantity: 1 }],
    }, 201)).return as Json;
    const { rows: [ex] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and added_by_return_id = $3", [w.shop.orgId, order.id, ret.id]);
    return { order, ret, exLine: ex.id as string };
  }

  async function payBalance(order: Json, ret: Json) {
    const s = (await w.ok("POST", `/returns/${ret.id}/settle`, { mode: "payment_link" }, 201)).settlement as Json;
    assert.equal(s.amountMinor, "1000", JSON.stringify(s));
    const res = await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
      id: s.stripeCheckoutSessionId, object: "checkout.session", payment_status: "paid", amount_total: 1000, currency: "cad", payment_intent: `pi_f6excap_${order.number}`,
      metadata: { org_id: w.shop.orgId, order_id: order.id, return_id: ret.id, return_settlement_id: s.id },
    }));
    assert.equal(res.status, 200);
  }

  async function receiveAll(ret: Json) {
    const detail = await w.ok("GET", `/returns/${ret.id}`, undefined);
    const r = (detail.return ?? detail) as Json;
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: r.version, returnLineItems: r.returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
  }

  /** Ships A, then returns and receives it; answers the new return's refundable amount and what its default refund paid. */
  async function shipReturnAndRefund(order: Json, exLine: string) {
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: exLine, quantity: 1 }] }, 201);
    const back = (await w.ok("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: exLine, quantity: 1, returnReason: "OTHER" }] }, 201)).return as Json;
    await receiveAll(back);
    const detail = await w.ok("GET", `/returns/${back.id}`, undefined);
    const refund = await w.admin("POST", `/returns/${back.id}/refund`, {});
    return { refundable: String(detail.refund.refundableMinor), refund };
  }

  const money = async (order: Json) => (await w.t.pool.query("select captured_minor::text as captured, refunded_minor::text as refunded from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id])).rows[0] as { captured: string; refunded: string };
  const clean = async (order: Json) => assert.equal(formatViolations((await checkInvariants(w.t.pool)).filter((v) => v.ref === `#${order.number}`)), "");

  test.skip("the original arrived first: A's return pays A's full 20.00 (10.00 paid plus B's 10.00 received)", async () => {
    const { order, ret, exLine } = await upgrade();
    await receiveAll(ret);
    await payBalance(order, ret);
    const { refundable, refund } = await shipReturnAndRefund(order, exLine);
    assert.equal(refundable, "2000");
    assert.equal(refund.status, 201, JSON.stringify(refund.json));
    assert.equal(refund.json.refund.amountMinor, 2000);
    const m = await money(order);
    assert.ok(BigInt(m.refunded) <= BigInt(m.captured), JSON.stringify(m));
    await clean(order);
  });

  test.skip("the original never arrives: A's return pays at most the 10.00 balance collected for A", async () => {
    const { order, ret, exLine } = await upgrade();
    await payBalance(order, ret);
    const { refundable, refund } = await shipReturnAndRefund(order, exLine);
    assert.equal(refundable, "1000", "only the paid balance funds A while B is still out");
    assert.equal(refund.status, 201, JSON.stringify(refund.json));
    assert.equal(refund.json.refund.amountMinor, 1000);
    // B arrives later: B's value now funds A as well, and A's return can pay the rest of A.
    await receiveAll(ret);
    const back = (await w.t.pool.query("select id from base.cm__returns where org_id = $1 and order_id = $2 and id <> $3", [w.shop.orgId, order.id, ret.id])).rows[0].id as string;
    const rest = await w.ok("GET", `/returns/${back}`, undefined);
    assert.equal(String(rest.refund.refundableMinor), "1000", JSON.stringify(rest.refund));
    await clean(order);
  });

  test.skip("an even swap whose original never arrives: the received exchange item is refused, and the reason says why, not that nothing arrived", async () => {
    const { order, exLine } = await upgrade(w.shop.B);
    const { refundable, refund } = await shipReturnAndRefund(order, exLine);
    assert.equal(refundable, "0", "the swap collected no money: the shop holds nothing for the new item while the original is out");
    assert.equal(refund.status, 409, JSON.stringify(refund.json));
    assert.match(refund.json.error, /exchange that added them holds no money for them/);
    assert.doesNotMatch(refund.json.error, /nothing has been received/);
  });

  test.skip("an exchange item that was not paid for or shipped cannot be returned", async () => {
    const { order, exLine } = await upgrade();
    const res = await w.admin("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: exLine, quantity: 1, returnReason: "OTHER" }] });
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.match(JSON.stringify(res.json), /shipped/);
    const { refunded } = await money(order);
    assert.equal(refunded, "0");
  });
});
