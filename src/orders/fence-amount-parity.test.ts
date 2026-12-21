// FENCE1 acceptance (c): a refund by amount on an edited order gives the figures it gives on m1/v1 (6524234aee). EXPECTED below was produced by running this scenario on
// origin/m1/v1 and on the fenced head: the two outputs were identical. Edited orders: a discount edit, a cut, and a quantity raised and paid on a second payment intent.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

let w: OrderWorld;
const out: Json = {};
const EXPECTED = {"discount": {"first": {"status": 201, "amount": 500}, "second": {"status": 201, "amount": 1000}, "over": {"status": 409}, "snap": {"c": 5500, "r": 1500, "s": "partially_refunded", "refunds": [{"a": 500, "status": "succeeded"}, {"a": 1000, "status": "succeeded"}]}}, "cut": {"first": {"status": 201, "amount": 1000}, "second": {"status": 201, "amount": 700}, "snap": {"c": 8500, "r": 1700, "s": "partially_refunded", "refunds": [{"a": 700, "status": "succeeded"}, {"a": 1000, "status": "succeeded"}]}}, "twoPayments": {"first": {"status": 201, "amount": 3000}, "legs": [[2000, "pi_parity_edit"], [1000, "pi_test_ord_parity_3"]], "second": {"status": 201, "amount": 1500}, "snap": {"c": 4500, "r": 4500, "s": "refunded", "refunds": [{"a": 1000, "status": "succeeded"}, {"a": 1500, "status": "succeeded"}, {"a": 2000, "status": "succeeded"}]}}};
before(async () => { w = await orderWorld("parity", { stockA: 100 }); });
after(async () => { await w.done(); });
const lineOf = async (order: Json, v: string) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2 and added_by_edit_id is null", [order.id, v])).rows[0].id as string;
const snap = async (order: Json) => {
  const o = (await w.t.pool.query("select captured_minor::int c, refunded_minor::int r, financial_status s from base.cm__orders where id = $1", [order.id])).rows[0];
  const rows = (await w.t.pool.query("select amount_minor::int a, status from base.cm__refunds where order_id = $1 order by amount_minor, status", [order.id])).rows;
  return { ...o, refunds: rows };
};
const amount = async (order: Json, n: number) => { const r = await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: n, reason: "x" }); return { status: r.status, amount: r.json.refund?.amountMinor }; };

test("refunds by amount on edited orders: the same figures as m1/v1", async () => {
  // 1. discount edit (5.00 off A), credit refunded by amount, then the rest by amount
  const o1 = await w.place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }]);
  const a = await lineOf(o1, w.shop.A.id);
  const s = (await w.ok("POST", `/orders/${o1.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
  await w.ok("POST", `/edit-sessions/${s.id}/line-items/${a}/discounts`, { discount: { description: "sorry", fixedValue: { amount: "5.00" } } }, 201);
  await w.ok("POST", `/edit-sessions/${s.id}/commit`, {}, 201);
  out.discount = { first: await amount(o1, 500), second: await amount(o1, 1000), over: await amount(o1, 100000), snap: await snap(o1) };
  // 2. cut B 4 -> 3 by a direct edit, amount refunds
  const o2 = await w.place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 4 }]);
  const b2 = await lineOf(o2, w.shop.B.id);
  await w.ok("POST", `/orders/${o2.number}/edits`, { by: "m", changes: [{ op: "set_quantity", lineId: b2, quantity: 3 }] }, 201);
  out.cut = { first: await amount(o2, 1000), second: await amount(o2, 700), snap: await snap(o2) };
  // 3. B 2 -> 4 paid by link on a second payment intent, amount refund over both payments
  const o3 = await w.place([{ variant: w.shop.B, quantity: 2 }]);
  const b3 = await lineOf(o3, w.shop.B.id);
  const sess = (await w.ok("POST", `/orders/${o3.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
  await w.ok("PUT", `/edit-sessions/${sess.id}/line-items/${b3}/quantity`, { quantity: 4 });
  const committed = await w.ok("POST", `/edit-sessions/${sess.id}/commit`, { collectBalance: "payment_link", by: "owner" }, 201);
  const link = [...w.stripe.sessions.entries()].find(([, x]) => (x.params.metadata as Json | undefined)?.order_edit_id === committed.orderEdit.id)!;
  assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", { id: link[0], object: "checkout.session", metadata: link[1].params.metadata, payment_status: "paid", status: "complete", amount_total: 2000, currency: "cad", payment_intent: "pi_parity_edit" }))).status, 200);
  const before = w.stripe.refundCalls.length;
  out.twoPayments = { first: await amount(o3, 3000), legs: w.stripe.refundCalls.slice(before).map((c) => [Number(c.params.amount), String(c.params.payment_intent)]), second: await amount(o3, 1500), snap: await snap(o3) };
  assert.deepEqual(JSON.parse(JSON.stringify(out)), EXPECTED);
});
