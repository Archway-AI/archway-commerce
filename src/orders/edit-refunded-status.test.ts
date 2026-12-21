// A refunded order that an edit raises and a customer pays is partly refunded again, so refund, return and fulfil work on the money it now holds
// Before, the status stayed "refunded" and all three answered 409.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { payEdit } from "../checkout/invariants-cross-row-test-support.ts";
import { orders } from "../db/schema.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

describe("a refunded order that takes a paid edit raise", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("refpaid", { stockA: 50 }); });
  after(async () => { await w.done(); });

  const refund = async (orderId: string, amountMinor: number) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${orderId}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ amountMinor, reason: "refpaid" }),
    });
    return { status: res.status, json: await res.json() as Json };
  };
  const view = async (number: number) => (await w.ok("GET", `/orders/${number}`, undefined)).order as Json;
  const lineOf = async (orderId: string, variantId: string) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2 order by id limit 1", [orderId, variantId])).rows[0].id as string;

  /**
   * An order of 1500 (one B and shipping), refunded in full, then edited up by one A (+2000). The refund settled no edit, so it is not a debt (OWEDFIX1):
   * the edit leaves its raise (2000) owed, and that is what the customer then pays.
   */
  async function refundedThenRaised() {
    const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    assert.equal((await refund(order.id, 1500)).status, 201);
    assert.equal((await view(order.number)).financialStatus, "refunded");
    const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "mike" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${session.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201);
    const done = await w.ok("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link" }, 201);
    assert.equal(done.balance.amountMinor, "2000");
    return { order, editId: done.orderEdit.id as string };
  }

  for (const how of ["its payment link", "mark paid"] as const) {
    test(`refunded in full, then edited up and paid by ${how}: partially refunded, refund and fulfil are open, and a return meets the fence`, async () => {
      const { order, editId } = await refundedThenRaised();
      if (how === "mark paid") await w.ok("POST", `/order-edits/${editId}/mark-paid`, { by: "ann at the counter" });
      else await payEdit(w, editId);
      const after = await view(order.number);
      assert.deepEqual([after.financialStatus, after.totals.capturedMinor, after.totals.refundedMinor], ["partially_refunded", "3500", "1500"]);

      const added = await lineOf(order.id, w.shop.A.id);
      const lined = await refund(order.id, 500);
      // Money taken at the counter has no Stripe charge to give back: that refusal is about the tender, not the order's status.
      if (how === "mark paid") assert.match(JSON.stringify(lined.json), /cannot go back through Stripe|No Stripe charge/);
      else assert.equal(lined.status, 201, JSON.stringify(lined.json));
      assert.doesNotMatch(JSON.stringify(lined.json), /is refunded, not paid/);
      // FENCE1: a return on an edited order is refused until the ledger lanes lift the fence (orders/fence.ts). The status is what this test is about:
      // the order is partially refunded, so the refusal is the fence's, not "is refunded, not paid".
      const made = await w.admin("POST", `/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: added, quantity: 1 }] });
      assert.equal(made.status, 409, JSON.stringify(made.json));
      assert.match(JSON.stringify(made.json), /not available on edited or exchanged orders/);
      assert.doesNotMatch(JSON.stringify(made.json), /is refunded, not paid/);
      const fulfilled = await w.admin("POST", `/orders/${order.id}/fulfillments`, { lines: [{ orderLineId: added, quantity: 1 }] });
      assert.ok(fulfilled.status < 300, JSON.stringify(fulfilled.json));
      assert.deepEqual(await w.violations(), []);
    });
  }

  test("further refunds are allowed up to what was paid (2000), the status follows the money, and one unit more is refused", async () => {
    const { order, editId } = await refundedThenRaised();
    await payEdit(w, editId);
    assert.equal((await refund(order.id, 500)).status, 201);
    assert.equal((await view(order.number)).financialStatus, "partially_refunded");
    assert.equal((await refund(order.id, 1500)).status, 201);
    const refunded = (await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id))))[0];
    assert.deepEqual([refunded.financialStatus, refunded.capturedMinor, refunded.refundedMinor], ["refunded", 3500n, 3500n]);
    assert.equal((await refund(order.id, 1)).status, 409);
    assert.deepEqual(await w.violations(), []);
  });
});
