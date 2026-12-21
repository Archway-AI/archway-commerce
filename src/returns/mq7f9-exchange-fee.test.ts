// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// A restocking fee is charged on what a returned item is worth, and the exchange's money is spent by its whole value, when the
// exchange's cap binds. B (10.00) x3 is bought (30.00 and 5.00 shipping), shipped, and exchanged up for A (20.00) x3; the 30.00 balance is paid and A x3 ships.
// B never comes back, so the exchange holds 30.00 for three A of 20.00 each. Three plain returns of one A each, the first with a 10% restocking fee (2.00 on
// its 20.00): the fee is kept and counts against the 30.00, whichever return is refunded first, so 28.00 goes back in all. Orders are made by the default
// checkout path; every step runs through the admin routes.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

describe("a restocking fee counts against the exchange's money when its cap binds", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f9fee", { stockA: 400 }); });
  after(async () => { await w.done(); });

  const addedBy = async (order: Json, retId: string) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and added_by_return_id = $3", [w.shop.orgId, order.id, retId])).rows[0].id as string;
  const violations = async (order: Json) => {
    const { rows } = await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id]);
    const lines = new Set(rows.map((r: { id: string }) => r.id));
    return formatViolations((await checkInvariants(w.t.pool)).filter((v) =>
      v.ref === `#${order.number}` || v.ref.startsWith(`#${order.number} `) || lines.has(v.ref.replace(/^order line /, ""))));
  };

  async function upgrade(n: number) {
    const order = await w.place([{ variant: w.shop.B, quantity: n }]);
    const { rows: [b] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const x = (await w.ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: b.id, quantity: n, returnReason: "OTHER" }], exchangeLineItems: [{ variantId: w.shop.A.id, quantity: n }],
    }, 201)).return as Json;
    const s = (await w.ok("POST", `/returns/${x.id}/settle`, { mode: "payment_link" }, 201)).settlement as Json;
    assert.equal(s.amountMinor, String(1000 * n));
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
      id: s.stripeCheckoutSessionId, object: "checkout.session", payment_status: "paid", amount_total: 1000 * n, currency: "cad", payment_intent: `pi_f9_${x.id}`,
      metadata: { org_id: w.shop.orgId, order_id: order.id, return_id: x.id, return_settlement_id: s.id },
    }))).status, 200);
    const a = await addedBy(order, x.id);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: a, quantity: n }] }, 201);
    return { order, a };
  }
  async function returnOne(order: Json, a: string, feePercent: number) {
    const ret = (await w.ok("POST", `/orders/${order.number}/returns/create`, {
      returnLineItems: [{ lineItemId: a, quantity: 1, returnReason: "OTHER", ...(feePercent ? { restockingFee: { percentage: feePercent } } : {}) }],
    }, 201)).return as Json;
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: ret.version, returnLineItems: ret.returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
    return ret.id as string;
  }
  async function refund(id: string) {
    const res = await w.admin("POST", `/returns/${id}/refund`, {});
    if (res.status === 201) return Number(res.json.refund.amountMinor);
    assert.equal(res.status, 409, JSON.stringify(res.json));
    return 0;
  }

  for (const [name, order] of [["the fee'd return refunded first", [0, 1, 2]], ["a plain return refunded first", [1, 0, 2]], ["the fee'd return refunded last", [1, 2, 0]]] as const) {
    test.skip(`three A back, one with a 10% fee, B never back: 28.00 goes back, ${name}`, async () => {
      const { order: placed, a } = await upgrade(3);
      const ids = [await returnOne(placed, a, 10), await returnOne(placed, a, 0), await returnOne(placed, a, 0)];
      const paid: number[] = [];
      for (const i of order) paid.push(await refund(ids[i]));
      assert.equal(paid.reduce((n, p) => n + p, 0), 2800, `paid ${paid.join(", ")} in the order ${order.join(", ")}`);
      const { rows: [m] } = await w.t.pool.query("select captured_minor::int captured, refunded_minor::int refunded from base.cm__orders where id = $1", [placed.id]);
      assert.deepEqual(m, { captured: 6500, refunded: 2800 });
      assert.equal(await violations(placed), "");
    });
  }
});
