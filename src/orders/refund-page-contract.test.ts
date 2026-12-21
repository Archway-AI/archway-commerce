// The admin Refund page (apps/admin/src/lib/refund-form.ts) asks for a suggested refund, then posts Shopify's RefundInput with one transaction
// per suggested gateway. This test sends those exact shapes to the engine.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";

let w: OrderWorld;
before(async () => { w = await orderWorld("refund_page"); });
after(async () => { await settleBackgroundEmails(); if (w) await w.done(); });

test("the Refund page's suggest and post bodies are accepted, and the refund pays what was suggested", async () => {
  const order = await w.place([{ variant: w.shop.B, quantity: 3 }]);
  const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
  const base = `/orders/${order.id}/refunds`;
  const empty = await w.ok("POST", `${base}/suggest`, { refundLineItems: [] });
  assert.equal(empty.suggestedRefund.amountMinor, "0");
  const items = [{ lineItemId: line.id, quantity: 2, restockType: "NO_RESTOCK" }];
  const shipping = Number(empty.suggestedRefund.shipping.maximumRefundableMinor);
  const s = (await w.ok("POST", `${base}/suggest`, { refundLineItems: items, shipping: { amountMinor: shipping } })).suggestedRefund;
  assert.ok(s.suggestedTransactions.length >= 1);
  const body = {
    refundLineItems: [{ lineItemId: line.id, quantity: 2, restockType: "CANCEL" }],
    ...(shipping > 0 ? { shipping: { amountMinor: shipping } } : {}),
    transactions: s.suggestedTransactions.map((t: { gateway: string; amountMinor: string }) => ({ kind: "REFUND", gateway: t.gateway, amountMinor: Number(t.amountMinor) })),
    note: "damaged in transit", notify: false,
  };
  const done = await w.ok("POST", base, body, 201);
  assert.equal(done.refund.amountMinor, Number(s.amountMinor));
  assert.deepEqual(await w.violations(), []);
});
