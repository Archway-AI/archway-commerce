// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// A refund reads a line at the quantity it has now, after any order edit.
// A (20.00) x1 and B (10.00) x3 with 5.00 shipping is 55.00. An edit takes B to 1 and its 20.00 is paid back; the line now holds one B, so a line
// refund can give back at most that one B's 10.00. And an edit that takes B from 1 to 3 (paid by link) leaves three B the customer paid for: all
// three returned are worth 30.00. Orders are made by the default checkout path and edited and refunded through the admin routes.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

describe("a refund counts a line's units and value as the order edits left them", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f8edit", { stockA: 50 }); });
  after(async () => { await w.done(); });

  const lineOf = async (order: Json, variantId: string) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3", [w.shop.orgId, order.id, variantId])).rows[0].id as string;
  const money = async (order: Json) => (await w.t.pool.query("select captured_minor::int as captured, refunded_minor::int as refunded from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id])).rows[0] as { captured: number; refunded: number };
  // This order's violations: those that name it (#N, "#N line ...") and those that name one of its lines by id ("order line <id>").
  const violations = async (order: Json) => {
    const { rows } = await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id]);
    const lines = new Set(rows.map((r: { id: string }) => r.id));
    return formatViolations((await checkInvariants(w.t.pool)).filter((v) =>
      v.ref === `#${order.number}` || v.ref.startsWith(`#${order.number} `) || lines.has(v.ref.replace(/^order line /, ""))));
  };
  async function edit(order: Json, lineId: string, quantity: number, commit: Json = {}) {
    const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${lineId}/quantity`, { quantity });
    return w.ok("POST", `/edit-sessions/${session.id}/commit`, commit, 201);
  }

  /** A x1 and B x3 placed; an edit takes B to 1 and the 20.00 it offers is paid back. */
  async function cutB() {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 3 }]);
    const b = await lineOf(order, w.shop.B.id);
    const done = await edit(order, b, 1);
    assert.equal(done.refundOffer.amountMinor, "2000", JSON.stringify(done.refundOffer));
    const paid = await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 2000, reason: "the edit took two B off" });
    assert.equal(paid.status, 201, JSON.stringify(paid.json));
    assert.deepEqual(await money(order), { captured: 5500, refunded: 2000 });
    return { order, b };
  }

  test.skip("after the edit takes B 3 -> 1, a line refund of B x3 is refused, by the refund and by suggest (GET suggest takes no lines)", async () => {
    const { order, b } = await cutB();
    const post = await w.admin("POST", `/orders/${order.number}/refunds/suggest`, { refundLineItems: [{ lineItemId: b, quantity: 3 }] });
    assert.equal(post.status, 409, JSON.stringify(post.json));
    const refused = await w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: b, quantity: 3 }] });
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.match(JSON.stringify(refused.json), /only 1 unit/);
    assert.deepEqual(await money(order), { captured: 5500, refunded: 2000 });
    assert.equal(await violations(order), "");
  });

  test.skip("after the edit takes B 3 -> 1, B x1 refunds 10.00 once and a second B x1 is refused", async () => {
    const { order, b } = await cutB();
    const suggested = await w.admin("POST", `/orders/${order.number}/refunds/suggest`, { refundLineItems: [{ lineItemId: b, quantity: 1 }] });
    assert.equal(suggested.status, 200, JSON.stringify(suggested.json));
    const first = await w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: b, quantity: 1 }] });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.equal(Number(first.json.refund.amountMinor), 1000);
    const second = await w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: b, quantity: 1 }] });
    assert.equal(second.status, 409, JSON.stringify(second.json));
    assert.deepEqual(await money(order), { captured: 5500, refunded: 3000 }, "B's 30.00 went back once: 20.00 for the edit, 10.00 for the last B");
    assert.equal(await violations(order), "");
  });

  test.skip("after the edit takes B 3 -> 2 and one B is refunded by a return, line refunds pay for the other B once", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 3 }]);
    const b = await lineOf(order, w.shop.B.id);
    const done = await edit(order, b, 2);
    assert.equal(done.refundOffer.amountMinor, "1000", JSON.stringify(done.refundOffer));
    assert.equal((await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 1000, reason: "the edit took one B off" })).status, 201);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const ret = (await w.ok("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: b, quantity: 1, returnReason: "OTHER" }] }, 201)).return as Json;
    const r = await w.ok("GET", `/returns/${ret.id}`, undefined);
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: (r.return ?? r).version, returnLineItems: (r.return ?? r).returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
    const back = await w.admin("POST", `/returns/${ret.id}/refund`, {});
    assert.equal(back.status, 201, JSON.stringify(back.json));
    assert.equal(Number(back.json.refund.amountMinor), 1000);
    const first = await w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: b, quantity: 1 }] });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.equal(Number(first.json.refund.amountMinor), 1000);
    const second = await w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: b, quantity: 1 }] });
    assert.equal(second.status, 409, JSON.stringify(second.json));
    assert.deepEqual(await money(order), { captured: 5500, refunded: 3000 }, "B's 30.00 went back once: 10.00 by the edit, 10.00 by the return, 10.00 by the line");
    assert.equal(await violations(order), "");
  });

  test.skip("an edit that takes B 1 -> 3, paid by link: all three B returned are worth 30.00", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const b = await lineOf(order, w.shop.B.id);
    const done = await edit(order, b, 3, { collectBalance: "payment_link", by: "owner" });
    const [sessionId, link] = [...w.stripe.sessions.entries()].find(([, s]) => (s as Json).params.metadata?.order_edit_id === done.orderEdit.id)! as [string, Json];
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
      id: sessionId, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid", status: "complete",
      amount_total: Number(done.balance.amountMinor), currency: "cad", payment_intent: "pi_f8_raise",
    }))).status, 200);
    assert.deepEqual(await money(order), { captured: 3500, refunded: 0 });
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const ret = (await w.ok("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: b, quantity: 3, returnReason: "OTHER" }] }, 201)).return as Json;
    const r = await w.ok("GET", `/returns/${ret.id}`, undefined);
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: (r.return ?? r).version, returnLineItems: (r.return ?? r).returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
    const detail = await w.ok("GET", `/returns/${ret.id}`, undefined);
    assert.equal(String(detail.refund.refundableMinor), "3000", JSON.stringify(detail.refund));
    const paid = await w.admin("POST", `/returns/${ret.id}/refund`, {});
    assert.equal(paid.status, 201, JSON.stringify(paid.json));
    assert.equal(Number(paid.json.refund.amountMinor), 3000);
    assert.deepEqual(await money(order), { captured: 3500, refunded: 3000 });
    assert.equal(await violations(order), "");
  });

  test.skip("an edit that takes B 1 -> 3, paid by link: a line refund of all three B pays 30.00", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const b = await lineOf(order, w.shop.B.id);
    const done = await edit(order, b, 3, { collectBalance: "payment_link", by: "owner" });
    const [sessionId, link] = [...w.stripe.sessions.entries()].find(([, s]) => (s as Json).params.metadata?.order_edit_id === done.orderEdit.id)! as [string, Json];
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
      id: sessionId, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid", status: "complete",
      amount_total: Number(done.balance.amountMinor), currency: "cad", payment_intent: "pi_f8_raise_line",
    }))).status, 200);
    const paid = await w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: b, quantity: 3 }] });
    assert.equal(paid.status, 201, JSON.stringify(paid.json));
    assert.equal(Number(paid.json.refund.amountMinor), 3000);
    assert.deepEqual(await money(order), { captured: 3500, refunded: 3000 });
    assert.equal(await violations(order), "");
  });
});
