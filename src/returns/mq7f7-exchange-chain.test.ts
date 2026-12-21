// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// The money an exchange holds is one budget per exchange. Value that moves into a later exchange, or goes back as
// cash, comes off it once; a chain of exchanges never refunds more than was collected for the goods that came back.
// B (10.00) x2 is bought (20.00 and 5.00 shipping) and exchanged up for A (20.00) x2; the 20.00 balance is paid; B never arrives. The customer holds
// B x2 (20.00) for good, so at most 20.00 of what was paid can go back. The orders are made by the default checkout path; every refund
// goes through the admin routes.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";

describe("a chain of exchanges draws on one budget per exchange", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f7chain", { stockA: 20 }); });
  after(async () => { await w.done(); });

  const returnsOf = (order: Json) => `/orders/${order.number}/returns/create`;
  async function createReturn(order: Json, items: { lineItemId: string; quantity: number }[], exchange?: { variantId: string; quantity: number }[]) {
    const res = await w.ok("POST", returnsOf(order), {
      returnLineItems: items.map((i) => ({ ...i, returnReason: "OTHER" })), ...(exchange ? { exchangeLineItems: exchange } : {}),
    }, 201);
    return res.return as Json;
  }
  async function receiveAll(ret: Json) {
    const detail = await w.ok("GET", `/returns/${ret.id}`, undefined);
    const r = (detail.return ?? detail) as Json;
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: r.version, returnLineItems: r.returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
  }
  async function payBalance(order: Json, ret: Json, amount: number) {
    const s = (await w.ok("POST", `/returns/${ret.id}/settle`, { mode: "payment_link" }, 201)).settlement as Json;
    assert.equal(s.amountMinor, String(amount), JSON.stringify(s));
    const res = await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
      id: s.stripeCheckoutSessionId, object: "checkout.session", payment_status: "paid", amount_total: amount, currency: "cad", payment_intent: `pi_f7chain_${ret.id}`,
      metadata: { org_id: w.shop.orgId, order_id: order.id, return_id: ret.id, return_settlement_id: s.id },
    }));
    assert.equal(res.status, 200);
  }
  const addedBy = async (order: Json, ret: Json) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and added_by_return_id = $3", [w.shop.orgId, order.id, ret.id])).rows[0].id as string;
  const ship = (order: Json, lineId: string, quantity: number) => w.ok("POST", `/orders/${order.number}/fulfillments`, { lines: [{ orderLineId: lineId, quantity }] }, 201);
  const money = async (order: Json) => (await w.t.pool.query("select captured_minor::int as captured, refunded_minor::int as refunded from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id])).rows[0] as { captured: number; refunded: number };
  const violations = async (order: Json) => formatViolations((await checkInvariants(w.t.pool)).filter((v) => v.ref === `#${order.number}`));

  /** B x2 bought and shipped, then returned for A x2: a 20.00 balance, paid. B never arrives. Answers the order, A's order line and the exchange. */
  async function upgradeTwoB() {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const { rows: [b] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const first = await createReturn(order, [{ lineItemId: b.id, quantity: 2 }], [{ variantId: w.shop.A.id, quantity: 2 }]);
    await payBalance(order, first, 2000);
    const a = await addedBy(order, first);
    await ship(order, a, 2);
    assert.deepEqual(await money(order), { captured: 4500, refunded: 0 });
    return { order, a, first };
  }

  /** A returned unit of `lineId` for a new A: the exchange swaps even, so no balance is due. Ships the new unit and returns it. Answers that return. */
  async function swapAndReturnNew(order: Json, lineId: string) {
    const swap = await createReturn(order, [{ lineItemId: lineId, quantity: 1 }], [{ variantId: w.shop.A.id, quantity: 1 }]);
    await receiveAll(swap);
    const fresh = await addedBy(order, swap);
    await ship(order, fresh, 1);
    const back = await createReturn(order, [{ lineItemId: fresh, quantity: 1 }]);
    await receiveAll(back);
    return back;
  }

  test.skip("X1: one A for cash, the other swapped for a new A: the new A's return finds the exchange's money already spent", async () => {
    const { order, a } = await upgradeTwoB();
    const cashBack = await createReturn(order, [{ lineItemId: a, quantity: 1 }]);
    await receiveAll(cashBack);
    const first = await w.admin("POST", `/returns/${cashBack.id}/refund`, {});
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.equal(first.json.refund.amountMinor, 2000, "the exchange's 20.00 funds the first A");

    const second = await swapAndReturnNew(order, a);
    const detail = await w.ok("GET", `/returns/${second.id}`, undefined);
    assert.equal(String(detail.refund.refundableMinor), "0", JSON.stringify(detail.refund));
    const refused = await w.admin("POST", `/returns/${second.id}/refund`, {});
    assert.equal(refused.status, 409, JSON.stringify(refused.json));
    assert.match(refused.json.error, /exchange that added them holds no money for them/);

    assert.deepEqual(await money(order), { captured: 4500, refunded: 2000 }, "B x2 (20.00) never came back: no more than the 20.00 paid for A goes out");
    assert.equal(await violations(order), "");
  });

  test.skip("X2: both A units swapped for new A, then both new A returned: the exchange's money funds one of them", async () => {
    const { order, a } = await upgradeTwoB();
    const refunds: number[] = [];
    for (let i = 0; i < 2; i++) {
      const back = await swapAndReturnNew(order, a);
      const res = await w.admin("POST", `/returns/${back.id}/refund`, {});
      if (res.status === 201) refunds.push(res.json.refund.amountMinor);
      else assert.equal(res.status, 409, JSON.stringify(res.json));
    }
    assert.deepEqual(refunds, [2000], "the second new A has nothing behind it");
    const m = await money(order);
    assert.deepEqual(m, { captured: 4500, refunded: 2000 });
    assert.equal(await violations(order), "");
  });

  test.skip("when B arrives later, its value funds the chain: all the money for goods that came back can go out", async () => {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const { rows: [b] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const first = await createReturn(order, [{ lineItemId: b.id, quantity: 2 }], [{ variantId: w.shop.A.id, quantity: 2 }]);
    await payBalance(order, first, 2000);
    const a = await addedBy(order, first);
    await ship(order, a, 2);
    await receiveAll(first); // B x2 arrives: the exchange now holds 20.00 paid and 20.00 received, both A units are paid for
    const refunds: number[] = [];
    for (let i = 0; i < 2; i++) {
      const back = await createReturn(order, [{ lineItemId: a, quantity: 1 }]);
      await receiveAll(back);
      const res = await w.admin("POST", `/returns/${back.id}/refund`, {});
      assert.equal(res.status, 201, JSON.stringify(res.json));
      refunds.push(res.json.refund.amountMinor);
    }
    assert.deepEqual(refunds, [2000, 2000]);
    const m = await money(order);
    assert.ok(m.refunded <= m.captured, JSON.stringify(m));
    assert.equal(await violations(order), "");
  });

  test.skip("a chain: 2 A swapped for 2 new A, one original back; one new A swapped again, the other returned plainly: 20.00 goes out, not 40.00", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }]);
    const { rows: [orig] } = await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const first = await createReturn(order, [{ lineItemId: orig.id, quantity: 2 }], [{ variantId: w.shop.A.id, quantity: 2 }]);
    // One of the two originals comes back.
    const d = await w.ok("GET", `/returns/${first.id}`, undefined);
    const r = (d.return ?? d) as Json;
    await w.ok("POST", `/returns/${first.id}/receive`, { expectedVersion: r.version, returnLineItems: [{ returnLineItemId: r.returnLineItems[0].id, quantity: 1 }] });
    const fresh = await addedBy(order, first);
    await ship(order, fresh, 2);
    const swapAgain = await createReturn(order, [{ lineItemId: fresh, quantity: 1 }], [{ variantId: w.shop.A.id, quantity: 1 }]);
    const plain = await createReturn(order, [{ lineItemId: fresh, quantity: 1 }]);
    await receiveAll(swapAgain);
    await receiveAll(plain);
    const third = await addedBy(order, swapAgain);
    await ship(order, third, 1);
    const last = await createReturn(order, [{ lineItemId: third, quantity: 1 }]);
    await receiveAll(last);
    const paid: number[] = [];
    for (const ret of [plain, last, swapAgain]) {
      const res = await w.admin("POST", `/returns/${ret.id}/refund`, {});
      if (res.status === 201) paid.push(res.json.refund.amountMinor); else assert.equal(res.status, 409, JSON.stringify(res.json));
    }
    assert.equal(paid.reduce((n, a) => n + a, 0), 2000, `refunds ${JSON.stringify(paid)}`);
    assert.deepEqual(await money(order), { captured: 4500, refunded: 2000 }, "one original (20.00) is still out");
    assert.equal(await violations(order), "");
  });
});
