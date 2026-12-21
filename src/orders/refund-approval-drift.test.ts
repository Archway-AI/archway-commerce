// VFREF L1. FREF's H7 test checked drift with a fake query object. This one goes through the real approval endpoint: a line refund at L1
// (50 major units or more) waits for approval, the order changes, and the approval answers HTTP 200 with a failed approval whose outcome is
// the action's refusal, before any tender is touched. A new request then refunds what is left.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld, type OrderWorld } from "./test-support.ts";

let w: OrderWorld;
before(async () => { w = await orderWorld("refund_drift"); });
after(async () => { await settleBackgroundEmails(); if (w) await w.done(); });

test("an approved refund whose quote changed fails at the approval endpoint, before Stripe is asked", async () => {
  const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Refunds" });
  const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Assistant", onBehalfOf: staff.id });
  const order = await w.place([{ variant: w.shop.B, quantity: 6 }]);
  const { rows: [line] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
  const path = `/orders/${order.number}/refunds`;
  const five = { refundLineItems: [{ lineItemId: line.id, quantity: 5, restockType: "NO_RESTOCK" }], note: "five back" };

  const pending = await w.admin("POST", path, five, agent.key);
  assert.equal(pending.status, 202, JSON.stringify(pending.json));
  await w.ok("POST", path, { refundLineItems: [{ lineItemId: line.id, quantity: 2, restockType: "NO_RESTOCK" }], note: "two first" }, 201);

  const calls = w.stripe.refundCalls.length;
  const approved = await w.admin("POST", `/approvals/${pending.json.requestId}/approve`, {});
  assert.equal(approved.status, 200, "the approval itself is answered");
  assert.equal(approved.json.approval.status, "failed");
  // The approval answers what the action said: no result, and an outcome with the action's refusal (its 409 is not the HTTP status here).
  assert.equal(approved.json.result, undefined);
  assert.equal(approved.json.approval.outcome.ok, false);
  // The stored outcome is a code and a fixed sentence (governance/failure.ts), never the raw message, which names the product.
  assert.equal(approved.json.approval.outcome.code, "refund_quantity_exceeded");
  assert.equal(approved.json.approval.outcome.error, "The refund names more units of a line than are left to refund.");
  assert.equal(w.stripe.refundCalls.length, calls, "no tender was asked");
  assert.equal((await w.ok("POST", path, { refundLineItems: [{ lineItemId: line.id, quantity: 4, restockType: "NO_RESTOCK" }] }, 201)).refund.amountMinor, 4000);
  assert.deepEqual(await w.violations(), []);
});
