// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// The item a customer got in an exchange can come back too. A (20.00) is returned for B (10.00) and the 10.00 difference refunded;
// B ships; then B is returned and received. Its refund was refused with "nothing has been received on this return yet": refundableOf counted a line an
// exchange added as never received. B is worth its own line (10.00), and the order's money stays whole: the two refunds come to what was captured.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

describe("a received return of an exchange item is refunded", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f4exitem"); });
  after(async () => { await w.done(); });

  async function returnAndReceive(order: Json, lineItemId: string, extra: Json = {}) {
    const { return: ret } = await w.ok("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId, quantity: 1, returnReason: "OTHER" }], ...extra }, 201);
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: ret.version, returnLineItems: [{ returnLineItemId: ret.returnLineItems[0].id, quantity: 1 }] });
    return ret as Json;
  }

  test.skip("B, got in an exchange for A, is returned, received and refunded at its own value", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }]);
    const { rows: [lineA] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const first = await returnAndReceive(order, lineA.id, { exchangeLineItems: [{ variantId: w.shop.B.id, quantity: 1 }] });
    assert.equal((await w.ok("POST", `/returns/${first.id}/refund`, {}, 201)).refund.amountMinor, 1000, "A less the exchange item");
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);

    const { rows: [lineB] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and added_by_return_id is not null", [w.shop.orgId, order.id]);
    const second = await returnAndReceive(order, lineB.id);
    const detail = await w.ok("GET", `/returns/${second.id}`, undefined);
    assert.equal(detail.refund.receivedValueMinor, "1000", JSON.stringify(detail.refund));
    assert.equal(detail.refund.refundableMinor, "1000");
    const refunded = await w.admin("POST", `/returns/${second.id}/refund`, {});
    assert.equal(refunded.status, 201, JSON.stringify(refunded.json));
    assert.equal(refunded.json.refund.amountMinor, 1000);

    const { rows: [money] } = await w.t.pool.query("select captured_minor::text as captured, refunded_minor::text as refunded from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
    assert.ok(BigInt(money.refunded) <= BigInt(money.captured), JSON.stringify(money));
    const again = await w.admin("POST", `/returns/${second.id}/refund`, {});
    assert.equal(again.status, 409, "the same units are not refunded twice");
    assert.equal(formatViolations((await checkInvariants(w.t.pool)).filter((v) => v.ref === `#${order.number}`)), "");
  });
});
