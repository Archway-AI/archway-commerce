// The other places an erased person's details stay: an earlier privacy request's reason, the outbox's recipient and errors, a webhook delivery's
// error, emails still waiting to go, and a dismissed money finding's reason.
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { test } from "node:test";
import { webhookDeliveries, webhookSubscriptions } from "../db/schema.ts";
import { orderWorld } from "../orders/test-support.ts";
import type { OrderWorld } from "../orders/test-support.ts";
import { erase } from "./erasure-test-support.ts";

const email = "stores@zqr-stores.test";

async function outboxRow(w: OrderWorld, topic: string, payload: unknown, recipient: string | null, lastError: string | null) {
  const id = randomUUIDv7();
  await w.t.pool.query("insert into base.cm__outbox (org_id, id, topic, payload, email_recipient, last_error, next_attempt_at) values ($1, $2, $3, $4, $5, $6, now() + interval '1 day')",
    [w.shop.orgId, id, topic, JSON.stringify(payload), recipient, lastError]);
  return id;
}
const rowOf = async (w: OrderWorld, id: string) => (await w.t.pool.query("select email_recipient, last_error, delivered_at from base.cm__outbox where org_id = $1 and id = $2", [w.shop.orgId, id])).rows[0];

test("erasure removes the person from request reasons, the outbox, webhook delivery errors and dismissed findings, and cancels their waiting emails", async () => {
  const w = await orderWorld("erasurestores");
  try {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }], { email });
    const other = await w.place([{ variant: w.shop.B, quantity: 1 }], { email: "other@zqr-stores.test" });
    const [{ customer_id: customerId }] = (await w.t.pool.query("select customer_id from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id])).rows;
    await w.ok("POST", `/customers/${customerId}/privacy/data-request`, { by: "support", reason: "PIIWORDS asked by phone" });

    const edited = await outboxRow(w, "orders/edited", { id: Number(order.legacyId) }, email, `SMTP 550 <${email}>`);
    const reminder = await outboxRow(w, "checkouts/abandoned", { cartId: randomUUIDv7(), email }, null, null);
    const invoice = await outboxRow(w, "draft_orders/update", { id: 1, email, invoice_url: "https://x.test/i", status: "completed" }, null, null);
    const staff = await outboxRow(w, "staff_notifications/new_order", { id: Number(order.legacyId) }, "staff@zqr-stores.test", null);
    const bystander = await outboxRow(w, "orders/edited", { id: Number(other.legacyId) }, "other@zqr-stores.test", "SMTP 550 <other@zqr-stores.test>");
    const subscriptionId = randomUUIDv7();
    await w.db.insert(webhookSubscriptions).values({ orgId: w.shop.orgId, id: subscriptionId, legacyId: 9001n, topic: "orders/edited", callbackUrl: "https://hooks.example.test/x" });
    await w.db.insert(webhookDeliveries).values([edited, bystander].map((outboxId) => ({ orgId: w.shop.orgId, subscriptionId, outboxId, lastError: `refused: PIIWORDS ${outboxId === edited ? email : "other"}` })));
    const run = randomUUIDv7();
    const finding = async (orderId: string, identity: string) => {
      const id = randomUUIDv7();
      await w.t.pool.query(`insert into base.cm__reconcile_findings (org_id, id, identity, kind, order_id, first_seen_at, last_seen_at, resolved_at, first_run_id, last_run_id, dismissed_at, dismissed_by_id, dismissed_by_name, dismissed_reason)
        values ($1, $2, $3, 'order_amount_differs', $4, now(), now(), now(), $5, $5, now(), 'u1', 'Owner', 'Confirmed by PIIWORDS')`, [w.shop.orgId, id, identity, orderId, run]);
      return id;
    };
    const mine = await finding(order.id, "amount:mine");
    const theirs = await finding(other.id, "amount:other");

    await erase(w, String(customerId));

    const reasons = (await w.t.pool.query("select kind, reason from base.cm__privacy_requests where org_id = $1 and customer_id = $2 order by kind", [w.shop.orgId, customerId])).rows;
    assert.deepEqual(reasons, [{ kind: "data_request", reason: "[redacted]" }, { kind: "redact", reason: "test" }]);
    for (const [name, id] of [["orders/edited", edited], ["checkouts/abandoned", reminder], ["draft_orders/update", invoice]]) {
      const row = await rowOf(w, id);
      assert.equal(row.email_recipient, null, name);
      assert.ok(row.delivered_at, `${name} is not sent`);
      assert.equal(row.last_error, "customer redacted", name);
    }
    assert.equal((await rowOf(w, staff)).delivered_at, null, "a notice to staff still goes, without the person in it");
    assert.equal((await rowOf(w, staff)).email_recipient, "staff@zqr-stores.test");
    assert.deepEqual(await rowOf(w, bystander), { email_recipient: "other@zqr-stores.test", last_error: "SMTP 550 <other@zqr-stores.test>", delivered_at: null });
    const deliveries = Object.fromEntries((await w.t.pool.query("select outbox_id, last_error from base.cm__webhook_deliveries where org_id = $1", [w.shop.orgId])).rows.map((r) => [r.outbox_id, r.last_error]));
    assert.equal(deliveries[edited], "[redacted]");
    assert.equal(deliveries[bystander], "refused: PIIWORDS other");
    const findings = Object.fromEntries((await w.t.pool.query("select id, dismissed_reason from base.cm__reconcile_findings where org_id = $1", [w.shop.orgId])).rows.map((r) => [r.id, r.dismissed_reason]));
    assert.equal(findings[mine], "[redacted]");
    assert.equal(findings[theirs], "Confirmed by PIIWORDS");

    // Erasing again clears what the first erasure was asked with: by then it is an earlier row about them.
    await erase(w, String(customerId));
    const later = (await w.t.pool.query("select kind, reason from base.cm__privacy_requests where org_id = $1 and customer_id = $2 order by kind", [w.shop.orgId, customerId])).rows;
    assert.deepEqual(later, [{ kind: "data_request", reason: "[redacted]" }, { kind: "redact", reason: "[redacted]" }]);
  } finally { await w.done(); }
});
