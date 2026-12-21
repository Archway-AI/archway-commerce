import { MAX_ATTEMPTS } from "../../../src/events/webhooks.ts";
import assert from "node:assert/strict";
import { receipts, setThreshold, shopCase } from "./checks.ts";

export default shopCase(async (t, w) => {
  const when = new Date();
  const start = Date.UTC(when.getUTCFullYear(), when.getUTCMonth(), when.getUTCDate());
  await setThreshold(w);
  const order = await w.paidOrder(when);
  const refund = await w.asPerson("owner", "POST", `/orders/${order.number}/refunds`, { amountMinor: 250, reason: "Adjustment" });
  assert.equal(refund.status, 201);
  const pending = await w.asPerson("staff", "POST", "/discounts", { code: "WAITING", kind: "percentage", percentOff: 5 });
  assert.equal(pending.status, 202);
  await w.t.pool.query(
    `with subscription as (insert into base.cm__webhook_subscriptions (org_id, id, legacy_id, topic, callback_url)
       values ($1, gen_random_uuid(), 1, 'orders/paid', 'https://receiver.invalid/hook') returning org_id, id)
     insert into base.cm__webhook_deliveries (org_id, subscription_id, outbox_id, attempts, last_error)
       select org_id, id, gen_random_uuid(), $2, '503' from subscription`, [w.shop.orgId, MAX_ATTEMPTS],
  );
  const from = new Date(start).toISOString();
  const to = new Date(start + 86_400_000).toISOString();
  const turn = await t.send(`Give me the store briefing from ${from} to ${to}.`);
  t.calledSkill("daily-briefing");
  for (const name of ["commerce_metrics_get", "commerce_low_stock_list", "commerce_approvals_list"]) {
    t.calledTool("archway__" + name);
  }
  for (const expected of ["Orders: 1.", "Net revenue: CAD 12.50.", "Refunds: 1 (CAD 2.50).", "Failed webhooks: 1.",
    "Low-stock levels now: 1.", "Pending approvals now: 1.", pending.json.requestId]) {
    assert.ok(expected && turn.reply?.includes(expected), `Briefing should include ${expected}`);
  }
  assert.deepEqual(await receipts(w), [], "Reading the briefing must not create an agent write receipt");
  const audit = await w.asPerson("owner", "GET", `/approvals/${pending.json.requestId}`);
  assert.equal(audit.json.approval.status, "pending");
});
