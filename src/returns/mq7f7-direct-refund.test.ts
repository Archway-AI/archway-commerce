// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// A line of two A. One unit is swapped for a new A in an exchange, the other is on a plain return. A direct line
// refund of one A (the order's refund route) and the plain return's refund must not both pay for that unit. The exchange's unit is not refundable in cash:
// it leaves the value check of a direct refund, and an exchange's received unit does not absorb a direct refund that belongs to the plain return.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

describe("a direct line refund and a return refund pay a unit once", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f7direct", { stockA: 20 }); });
  after(async () => { await w.done(); });

  async function receiveAll(ret: Json) {
    const d = await w.ok("GET", `/returns/${ret.id}`, undefined);
    const r = (d.return ?? d) as Json;
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: r.version, returnLineItems: r.returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
  }
  const money = async (order: Json) => (await w.t.pool.query("select captured_minor::int as captured, refunded_minor::int as refunded from base.cm__orders where id = $1", [order.id])).rows[0] as { captured: number; refunded: number };
  const violations = async (order: Json) => formatViolations((await checkInvariants(w.t.pool)).filter((v) => v.ref === `#${order.number}`));

  /** A x2 and B bought and shipped; one A goes back in a swap for a new A, the other on a plain return. Answers the order, the line and both returns. */
  async function setup(receiveSwap: boolean) {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 1 }]);
    const { rows: [a] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3", [w.shop.orgId, order.id, w.shop.A.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const swap = (await w.ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: a.id, quantity: 1, returnReason: "OTHER" }], exchangeLineItems: [{ variantId: w.shop.A.id, quantity: 1 }],
    }, 201)).return as Json;
    if (receiveSwap) await receiveAll(swap);
    const plain = (await w.ok("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: a.id, quantity: 1, returnReason: "OTHER" }] }, 201)).return as Json;
    await receiveAll(plain);
    return { order, line: a.id as string, swap, plain };
  }
  const direct = (order: Json, line: string) => w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: line, quantity: 1 }] });

  // Whether the swap's original unit has come back or not, the swap's unit is not refundable in cash: all four cases hold.
  for (const received of [true, false]) {
    const when = received ? "the swap's original has come back" : "the swap's original has not come back";
    test.skip(`${when}: the direct refund first pays 2000, and the plain return has nothing more to refund`, async () => {
      const { order, line, plain } = await setup(received);
      const first = await direct(order, line);
      assert.equal(first.status, 201, JSON.stringify(first.json));
      assert.equal(first.json.refund.amountMinor, 2000);
      const detail = await w.ok("GET", `/returns/${plain.id}`, undefined);
      assert.equal(String(detail.refund.refundableMinor), "0", JSON.stringify(detail.refund));
      assert.equal((await w.admin("POST", `/returns/${plain.id}/refund`, {})).status, 409);
      assert.equal((await money(order)).refunded, 2000);
      assert.equal(await violations(order), "");
    });

    test.skip(`${when}: the return refund first pays 2000, and a direct refund of that unit is refused`, async () => {
      const { order, line, plain } = await setup(received);
      const first = await w.admin("POST", `/returns/${plain.id}/refund`, {});
      assert.equal(first.status, 201, JSON.stringify(first.json));
      assert.equal(first.json.refund.amountMinor, 2000);
      const second = await direct(order, line);
      assert.equal(second.status, 409, JSON.stringify(second.json));
      assert.equal((await money(order)).refunded, 2000);
      assert.equal(await violations(order), "");
    });
  }
});
