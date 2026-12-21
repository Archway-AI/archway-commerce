import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";
import type { OrderWorld } from "./test-support.ts";

describe("replacement order edit payment links", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("editretire"); });
  after(async () => { await w.done(); });

  const owing = async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const start = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    const sessionId = start.calculatedOrder.id;
    await w.ok("POST", `/edit-sessions/${sessionId}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const edit = await w.ok("POST", `/edit-sessions/${sessionId}/commit`, { collectBalance: "payment_link" }, 201);
    const original = [...w.stripe.sessions.keys()].find((id) => edit.paymentUrl.endsWith(id))!;
    assert.ok(original);
    return { editId: edit.orderEdit.id as string, original, order };
  };

  const replace = (editId: string, key: string) => w.app.request(`/admin/v1/orgs/${w.shop.orgId}/order-edits/${editId}/payment-link`, {
    method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": key }, body: "{}",
  });

  test("a stale claim finishes retiring the prior link before returning the replacement", async (t) => {
    const { editId, original } = await owing();
    const key = randomUUID();
    const expire = t.mock.method(w.stripe, "expireSession", async () => { throw new Error("expiry unavailable"); });
    assert.equal((await replace(editId, key)).status, 502);
    assert.equal(w.stripe.sessions.get(original)?.status, "open");
    expire.mock.restore();

    const claim = await w.t.pool.query(
      `update base.cm__gov_requests set status = 'approved', outcome = null, claimed_at = now() - interval '1 hour'
       where org_id = $1 and idempotency_key = $2 and status = 'outcome_unknown' returning id`, [w.shop.orgId, key]);
    assert.equal(claim.rowCount, 1);
    const result = await replace(editId, key);
    assert.equal(result.status, 201);
    const { paymentUrl } = await result.json();
    assert.equal(w.stripe.sessions.get(original)?.status, "expired");
    const replacements = [...w.stripe.sessions].filter(([, s]) => s.key === claim.rows[0].id && s.status === "open");
    assert.equal(replacements.length, 1);
    assert.ok(paymentUrl.endsWith(replacements[0][0]));
  });

  test("a completed prior session holds the replacement until settlement is recorded", async () => {
    const { editId, original, order } = await owing();
    w.stripe.complete(original);
    const result = await replace(editId, randomUUID());
    assert.equal(result.status, 409);
    assert.equal((await result.json()).paymentUrl, undefined);
    assert.equal([...w.stripe.sessions.values()].filter((s) => s.params.metadata?.order_edit_id === editId && s.status === "open").length, 0);

    const session = w.stripe.sessions.get(original)!;
    const paid = stripeEvent("checkout.session.completed", {
      id: original, object: "checkout.session", metadata: session.params.metadata, payment_status: "paid",
      status: "complete", amount_total: 2000, currency: "cad",
    });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
    const next = await w.ok("POST", `/orders/${order.number}/edit-sessions`, {}, 201);
    await w.ok("POST", `/edit-sessions/${next.calculatedOrder.id}/variants`, { variantId: w.shop.B.id, quantity: 1, allowDuplicates: true }, 201);
    await w.ok("POST", `/edit-sessions/${next.calculatedOrder.id}/commit`, { collectBalance: "later" }, 201);
    assert.equal((await replace(editId, randomUUID())).status, 201);
  });

  test("a stale claim recognizes its published replacement when the session list misses it", async () => {
    const { editId, original } = await owing();
    const key = randomUUID();
    const first = await replace(editId, key);
    assert.equal(first.status, 201);
    const { paymentUrl } = await first.json();
    const calls = w.stripe.sessionCalls.length;
    await w.t.pool.query(
      `update base.cm__gov_requests set status = 'approved', outcome = null, claimed_at = now() - interval '1 hour'
       where org_id = $1 and idempotency_key = $2`, [w.shop.orgId, key]);
    w.stripe.blindListSessions = true;
    try {
      const again = await replace(editId, key);
      assert.equal(again.status, 201);
      assert.equal((await again.json()).paymentUrl, paymentUrl);
      assert.equal(w.stripe.sessionCalls.length, calls);
      assert.equal(w.stripe.sessions.get(original)?.status, "expired");
      const open = [...w.stripe.sessions].filter(([, s]) => s.params.metadata?.order_edit_id === editId && s.status === "open");
      assert.equal(open.length, 1);
      assert.ok(paymentUrl.endsWith(open[0][0]));
    } finally {
      w.stripe.blindListSessions = false;
    }
  });
});
