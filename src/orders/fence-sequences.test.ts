// FENCE1 acceptance (b): the recorded money sequences now stop with 409 at the first step the fence forbids, and no later step pays.
// Before the fence each of these paid out more than the customer paid. Order: A (20.00), B (10.00), 5.00 shipping.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { FENCE_MESSAGES } from "./fence.ts";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

describe("recorded sequences stop at the first fenced step", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("fencesq", { stockA: 100 }); });
  after(async () => { if (w) await w.done(); });

  const lineOf = async (order: Json, variantId: string) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3 and added_by_edit_id is null", [w.shop.orgId, order.id, variantId])).rows[0].id as string;
  const refunded = async (order: Json) => Number((await w.t.pool.query("select refunded_minor::int as r from base.cm__orders where id = $1", [order.id])).rows[0].r);
  const lineRefund = (order: Json, lineId: string, quantity: number) => w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: lineId, quantity, restockType: "NO_RESTOCK" }] });
  const amountRefund = (order: Json, amountMinor: number) => w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor, reason: "edit credit" });
  const returnOf = (order: Json, lineId: string, quantity: number) => w.admin("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: lineId, quantity, returnReason: "OTHER" }] });
  const directEdit = (order: Json, lineId: string, quantity: number) => w.admin("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId, quantity }] });
  const is409 = (r: { status: number; json: Json }, message: string) => {
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.ok(JSON.stringify(r.json).includes(message), JSON.stringify(r.json));
  };

  test("S1A: B x2 raised to 4 by an edit paid on a second payment intent: the item refund of B x3 stops at once; nothing is sent to Stripe", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const b = await lineOf(order, w.shop.B.id);
    const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${b}/quantity`, { quantity: 4 });
    const committed = await w.ok("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link", by: "owner" }, 201);
    const link = [...w.stripe.sessions.entries()].find(([, s]) => (s.params.metadata as Json | undefined)?.order_edit_id === committed.orderEdit.id)!;
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
      id: link[0], object: "checkout.session", metadata: link[1].params.metadata, payment_status: "paid", status: "complete", amount_total: 2000, currency: "cad", payment_intent: "pi_fence_edit_1",
    }))).status, 200);
    const calls = w.stripe.refundCalls.length;
    is409(await lineRefund(order, b, 3), FENCE_MESSAGES.unitsFenced);
    is409(await lineRefund(order, b, 3), FENCE_MESSAGES.unitsFenced);
    is409(await returnOf(order, b, 1), FENCE_MESSAGES.unitsFenced);
    assert.equal(w.stripe.refundCalls.length, calls);
    assert.equal(await refunded(order), 0);
  });

  test("S2: a discount edit, its 5.00 credit refunded by amount, the discount removed: A x2 by line and by return both stop; only the 5.00 ever left", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }]);
    const a = await lineOf(order, w.shop.A.id);
    const s1 = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${s1.id}/line-items/${a}/discounts`, { discount: { description: "sorry", fixedValue: { amount: "5.00" } } }, 201);
    await w.ok("POST", `/edit-sessions/${s1.id}/commit`, {}, 201);
    assert.equal((await amountRefund(order, 500)).status, 201, "a refund by amount is allowed on an edited order");
    const s2 = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
    const restored = (s2.lines as Json[]).find((l) => l.discount)?.discount;
    await w.ok("DELETE", `/edit-sessions/${s2.id}/discounts/${restored.id}`, undefined);
    await w.ok("POST", `/edit-sessions/${s2.id}/commit`, { collectBalance: "later" }, 201);
    is409(await lineRefund(order, a, 2), FENCE_MESSAGES.unitsFenced);
    is409(await returnOf(order, a, 2), FENCE_MESSAGES.unitsFenced);
    assert.equal(await refunded(order), 500);
  });

  test("B1: B x2 refunded by item, then the cut of B 4 -> 2 stops (the raise of A and the refund of A that paid 4000 cannot follow)", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 4 }]);
    const [a, b] = [await lineOf(order, w.shop.A.id), await lineOf(order, w.shop.B.id)];
    assert.equal((await lineRefund(order, b, 2)).status, 201);
    is409(await directEdit(order, b, 2), FENCE_MESSAGES.editFenced);
    is409(await directEdit(order, a, 2), FENCE_MESSAGES.editFenced);
    is409((await w.admin("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" })), FENCE_MESSAGES.editFenced);
    const [{ n }] = (await w.t.pool.query("select count(*)::int as n from base.cm__order_edits where order_id = $1", [order.id])).rows;
    assert.equal(n, 0, "no edit was written");
    assert.equal(await refunded(order), 2000, "only the first refund paid");
  });

  test("B1 in the other order: the cut first, then the item refund of B x2 stops, and so does everything after", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 4 }]);
    const [a, b] = [await lineOf(order, w.shop.A.id), await lineOf(order, w.shop.B.id)];
    assert.equal((await directEdit(order, b, 2)).status, 201);
    assert.equal((await directEdit(order, a, 2)).status, 201, "the raise of A is owed, not paid");
    is409(await lineRefund(order, b, 2), FENCE_MESSAGES.unitsFenced);
    is409(await lineRefund(order, a, 2), FENCE_MESSAGES.unitsFenced);
    is409(await returnOf(order, a, 2), FENCE_MESSAGES.unitsFenced);
    assert.equal(await refunded(order), 0);
  });

  test("B2: B x2 refunded by item and cut by an edit, then the refund fails at Stripe: the cut was refused, so B x1 four times can never pay 4000 on a line of 2", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 4 }]);
    const b = await lineOf(order, w.shop.B.id);
    assert.equal((await lineRefund(order, b, 2)).status, 201);
    is409(await directEdit(order, b, 2), FENCE_MESSAGES.editFenced);
    for (let i = 0; i < 3; i++) await lineRefund(order, b, 1);
    const lines = (await w.t.pool.query("select coalesce(sum(l.quantity), 0)::int as q from base.cm__refund_lines l join base.cm__refunds r on r.id = l.refund_id where l.order_line_id = $1 and r.status in ('succeeded', 'pending')", [b])).rows[0];
    assert.ok(lines.q <= 4, `at most the four units sold were refunded by item, got ${lines.q}`);
    assert.ok(await refunded(order) <= 4000);
  });

  // PBT1 finding 4 (an edit that raises a line cut to 0 divided by zero: HTTP 500). Found again by the fenced walks; fixed in src/orders/edit.ts.
  test("a line cut to 0 can be raised again by a direct edit (no 500)", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 2 }]);
    const b = await lineOf(order, w.shop.B.id);
    assert.equal((await directEdit(order, b, 0)).status, 201);
    assert.equal((await directEdit(order, b, 1)).status, 201);
  });
});
