// LOOPFIX5 (FU1): a request that already ran is answered with itself, before the route's planner looks at the state that request changed.
//
// A merchant whose answer was lost sends the same request again under the same Idempotency-Key. The planner of a route reads the order as it is now:
// after a refund that used the order up, after a payment that closed the balance, after a commit that closed the edit. It then refuses (409) or computes
// other parameters (a balance of 0), so the replay never reached governance, which would have answered with the first request's result. The caller got
// a refusal that named no request, and the admin could not tell whether the first try had worked.
// Here every such replay is answered with the request's own outcome and its `x-governance-request`, and a different request under the same key is still a conflict.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { govRequests, orders } from "../db/schema.ts";
import { createKey } from "../governance/keys.ts";
import { orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

describe("a replay under the same key is answered with the request that ran, whatever the order has become", () => {
  let w: OrderWorld;
  let owner: string;
  let staff: string;
  before(async () => {
    w = await orderWorld("lf5replay", { stockA: 50 });
    owner = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "owner", display: "Olive Owner" })).key;
    staff = (await createKey(w.t.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Sam Staff" })).key;
  });
  after(async () => { await w.done(); });

  const call = async (token: string, method: string, path: string, body: unknown, key: string): Promise<{ status: number; json: Json; request: string | null }> => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as Json, request: res.headers.get("x-governance-request") };
  };
  const requestsOf = async (key: string) => await w.t.db.select().from(govRequests).where(and(eq(govRequests.orgId, w.shop.orgId), eq(govRequests.idempotencyKey, key)));
  const refundsOf = async (orderId: string) => ((await w.admin("GET", `/orders/${orderId}`)).json.refunds as { status: string }[]).filter((r) => r.status !== "failed");
  const capturedOf = async (orderId: string) => (await w.t.db.select({ captured: orders.capturedMinor }).from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, orderId))))[0]!.captured;

  /** An order with an edit that leaves 2000 owed. Returns the edit's session and the order. */
  const owingEdit = async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const started = await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201);
    const session = started.calculatedOrder.id as string;
    await w.ok("POST", `/edit-sessions/${session}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    return { order, session };
  };

  test("a refund that used the order up: the same key from another person of the shop answers with the refund, not with 'nothing to refund'", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const key = `ui-refund-${order.id}-${randomUUID()}`;
    const body = { amountMinor: Number(order.totalMinor), reason: "requested_by_customer" };
    const first = await call(owner, "POST", `/orders/${order.id}/refunds`, body, key);
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.ok(first.request, "the first answer names its request");
    // Nothing is left to refund, so the planner's check (checkRefund) would refuse this now.
    const again = await call(staff, "POST", `/orders/${order.id}/refunds`, body, key);
    assert.equal(again.status, 201, JSON.stringify(again.json));
    assert.equal(again.request, first.request, "the replay names the request it found");
    assert.deepEqual(again.json, first.json);
    assert.equal((await refundsOf(order.id)).length, 1, "one refund");
    assert.equal((await requestsOf(key)).length, 1);
  });

  test("a refund key reused for another amount is still a conflict, and makes no second refund", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    const key = `ui-refund-${order.id}-${randomUUID()}`;
    const first = await call(owner, "POST", `/orders/${order.id}/refunds`, { amountMinor: 300, reason: "requested_by_customer" }, key);
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const other = await call(owner, "POST", `/orders/${order.id}/refunds`, { amountMinor: 400, reason: "requested_by_customer" }, key);
    assert.equal(other.status, 409, JSON.stringify(other.json));
    assert.equal(other.json.code, "idempotency_conflict");
    assert.equal((await refundsOf(order.id)).length, 1);
  });

  test("Mark as paid on an edit: the payment reached the engine and the answer was lost; the same key answers with that payment, once", async () => {
    const { order, session } = await owingEdit();
    const done = await w.ok("POST", `/edit-sessions/${session}/commit`, { collectBalance: "later" }, 201);
    const editId = done.orderEdit.id as string;
    const before = await capturedOf(order.id);
    const key = `ui-edit-paid-${editId}-${randomUUID()}`;
    const first = await call(owner, "POST", `/order-edits/${editId}/mark-paid`, { by: "staff" }, key);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(await capturedOf(order.id), before + 2000n);
    // Nothing is owed now: the planner would compute owedMinor 0, which is not the first request's parameter, and the key would be refused as a conflict.
    const again = await call(owner, "POST", `/order-edits/${editId}/mark-paid`, { by: "staff" }, key);
    assert.equal(again.status, 200, JSON.stringify(again.json));
    assert.equal(again.request, first.request, "the replay names the request it found");
    assert.equal(again.json.paidMinor, first.json.paidMinor);
    assert.equal(await capturedOf(order.id), before + 2000n, "recorded once");
    assert.equal((await requestsOf(key)).length, 1);
  });

  test("Mark as paid on an edit under a key already used for another body is still a conflict", async () => {
    const { order, session } = await owingEdit();
    const editId = (await w.ok("POST", `/edit-sessions/${session}/commit`, { collectBalance: "later" }, 201)).orderEdit.id as string;
    const key = `ui-edit-paid-${editId}-${randomUUID()}`;
    assert.equal((await call(owner, "POST", `/order-edits/${editId}/mark-paid`, { by: "ann" }, key)).status, 200);
    const before = await capturedOf(order.id);
    const other = await call(owner, "POST", `/order-edits/${editId}/mark-paid`, { by: "bob" }, key);
    assert.equal(other.status, 409, JSON.stringify(other.json));
    assert.equal(other.json.code, "idempotency_conflict");
    assert.equal(await capturedOf(order.id), before);
  });

  test("an edit's commit whose answer was lost: the same key answers with the edit that was made, once", async () => {
    const { order, session } = await owingEdit();
    const key = `ui-commit-${session}-${randomUUID()}`;
    const first = await call(owner, "POST", `/edit-sessions/${session}/commit`, { collectBalance: "later" }, key);
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const total = (await w.t.db.select({ total: orders.totalMinor }).from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id))))[0]!.total;
    // The edit session is closed now; the planner reads no balance from it.
    const again = await call(owner, "POST", `/edit-sessions/${session}/commit`, { collectBalance: "later" }, key);
    assert.equal(again.status, 201, JSON.stringify(again.json));
    assert.equal(again.request, first.request);
    assert.equal(again.json.orderEdit.id, first.json.orderEdit.id);
    assert.equal((await w.t.db.select({ total: orders.totalMinor }).from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id))))[0]!.total, total, "the order was edited once");
  });

  test("a key of a request that ran, used on another object, is not answered with that request", async () => {
    const a = await owingEdit();
    const b = await owingEdit();
    const editA = (await w.ok("POST", `/edit-sessions/${a.session}/commit`, { collectBalance: "later" }, 201)).orderEdit.id as string;
    const editB = (await w.ok("POST", `/edit-sessions/${b.session}/commit`, { collectBalance: "later" }, 201)).orderEdit.id as string;
    const key = `ui-edit-paid-${randomUUID()}`;
    assert.equal((await call(owner, "POST", `/order-edits/${editA}/mark-paid`, { by: "staff" }, key)).status, 200);
    const untouched = await capturedOf(b.order.id);
    const wrong = await call(owner, "POST", `/order-edits/${editB}/mark-paid`, { by: "staff" }, key);
    assert.equal(wrong.status, 409, JSON.stringify(wrong.json));
    assert.equal(wrong.json.code, "idempotency_conflict");
    assert.equal(await capturedOf(b.order.id), untouched, "the other edit was not paid by it");
  });
});
