import assert from "node:assert/strict";
import { test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";

test("a spent merchandise credit cannot send a later refund back to the checkout payment", async (t) => {
  const w = await orderWorld("paidshare", { stockA: 10 });
  t.after(() => w.done());
  await w.t.pool.query("update base.cm__shops set tax_mode='stripe_tax', flat_shipping_minor=0 where org_id=$1", [w.shop.orgId]);
  w.stripe.taxRateBps = 1300;
  const order = await w.place([{ variant: w.shop.B, quantity: 3 }], { tax: 390, shippingTax: 0 });
  const { rows: [original] } = await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);

  async function start() {
    const { calculatedOrder } = await w.ok("POST", `/orders/${order.id}/edit-sessions`, {}, 201);
    return `/edit-sessions/${calculatedOrder.id}`;
  }
  async function reduce(line: string) {
    const session = await start();
    await w.ok("PUT", `${session}/line-items/${line}/quantity`, { quantity: 1 });
    const { refundOffer } = await w.ok("POST", `${session}/commit`, {}, 201);
    assert.equal(refundOffer.amountMinor, "2260");
  }

  // Two removed B units pay for one A. A payment link pays for the other A.
  await reduce(original.id);
  const session = await start();
  const { addedLineId } = await w.ok("POST", `${session}/variants`, { variantId: w.shop.A.id, quantity: 2 }, 201);
  const { orderEdit, balance } = await w.ok("POST", `${session}/commit`, { collectBalance: "payment_link" }, 201);
  assert.deepEqual(balance, { kind: "owed", amountMinor: "2260" });
  const [id, payment] = [...w.stripe.sessions].find(([, v]) => v.params.metadata?.order_edit_id === orderEdit.id)!;
  const intent = "pi_paidshare_edit";
  const event = stripeEvent("checkout.session.completed", {
    id, object: "checkout.session", metadata: payment.params.metadata, payment_status: "paid", status: "complete",
    amount_total: 2260, currency: "cad", payment_intent: intent,
  });
  assert.equal((await deliver(w.app, w.shop.orgId, event)).status, 200);
  await reduce(addedLineId);

  const refund = () => w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${order.id}/refunds`, {
    method: "POST",
    headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": "paidshare-refund" },
    body: JSON.stringify({ amountMinor: 2260, reason: "Order edit" }),
  });
  const create = w.stripe.createRefund.bind(w.stripe);
  let attempts = 0;
  w.stripe.createRefund = (params, key) => {
    attempts++;
    return create(params, key);
  };
  w.stripe.refundFault = "timeout_after";
  assert.equal((await refund()).status, 502);
  w.stripe.failListRefunds = true;
  assert.equal((await refund()).status, 502);
  w.stripe.failListRefunds = false;
  const recovered = await refund();
  assert.equal(recovered.status, 201);
  const replay = await refund();
  assert.equal(replay.status, recovered.status);
  assert.deepEqual(await replay.json(), await recovered.json());
  assert.equal(attempts, 1);
  assert.deepEqual(w.stripe.refundListCalls, [intent, intent]);
  assert.deepEqual(w.stripe.refundCalls.map(c => [c.params.payment_intent, c.params.amount]), [[intent, 2260]]);
  const { rows } = await w.t.pool.query("select provider_payment_id, amount_minor from base.cm__refunds where org_id=$1 and order_id=$2", [w.shop.orgId, order.id]);
  assert.deepEqual(rows, [{ provider_payment_id: intent, amount_minor: "2260" }]);
  assert.equal((await w.events("refunds/create")).length, 1);
  assert.deepEqual(await w.violations(), []);
});
