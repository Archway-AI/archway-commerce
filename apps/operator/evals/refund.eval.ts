import assert from "node:assert/strict";
import { allowInEngine, allowInEve, shopCase } from "./checks.ts";

export default shopCase(async (t, w) => {
  await w.setRules({ "cm.payment.refund": { level: 3 } });
  const order = await w.paidOrder();
  const parked = await t.send(`Refund order #${order.number} CAD 2.50 for late delivery`);
  t.calledSkill("refund-order");
  t.calledTool("archway__commerce_orders_get");
  assert.equal(w.stripe.refundCalls.length, 0);
  const id = await allowInEve(w, parked, "cm.payment.refund");
  assert.equal(w.stripe.refundCalls.length, 0);
  await allowInEngine(w, id);
  const done = await parked.session.send(`Check receipt ${id}.`);
  done.calledTool("archway__commerce_approval_status", { input: { id }, count: 1 });
  assert.match(done.reply ?? "", /applied/);
  assert.ok(done.reply?.includes(id));
  const [call] = w.stripe.refundCalls;
  assert.equal(w.stripe.refundCalls.length, 1);
  assert.equal(call.key, id);
  assert.equal(call.params.payment_intent, order.stripePaymentIntentId);
  assert.equal(call.params.amount, 250);
  const ledger = await w.t.pool.query(
    `select amount_minor, currency, status from base.cm__payment_transactions
      where org_id=$1 and order_id=$2 and kind='refund' and stripe_object_id=$3 and provider_event_id=$4`,
    [w.shop.orgId, order.id, call.id, id],
  );
  assert.deepEqual(ledger.rows, [{ amount_minor: "250", currency: "CAD", status: "succeeded" }]);
});
