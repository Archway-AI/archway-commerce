// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// No history of line refunds, edits (cuts and raises), returns and failed Stripe refunds refunds the same goods twice,
// or refunds units nobody paid for. Order A (20.00 x1), B (10.00 x4), 5.00 shipping: paid 65.00. Everything goes through the admin routes and the fake Stripe.
// Each test ends on the invariants first (the order-level rule `order_refunds_within_what_was_paid`, built from totals only), then on the statuses.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

describe("the paid-units model holds across line refunds, cuts, raises and failed refunds", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f10paid", { stockA: 400 }); });
  after(async () => { await w.done(); });

  const lineOf = async (order: Json, variantId: string) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3", [w.shop.orgId, order.id, variantId])).rows[0].id as string;
  const money = async (order: Json) => (await w.t.pool.query("select captured_minor::int as captured, refunded_minor::int as refunded from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id])).rows[0] as { captured: number; refunded: number };
  const violations = async (order: Json) => {
    const { rows } = await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id]);
    const lines = new Set(rows.map((r: { id: string }) => r.id));
    return formatViolations((await checkInvariants(w.t.pool)).filter((v) =>
      v.ref === `#${order.number}` || v.ref.startsWith(`#${order.number} `) || lines.has(v.ref.replace(/^order line /, ""))));
  };
  /** An edit that sets lines' quantities and commits. `pay` pays the refund offer the commit makes (an amount refund), as the admin does. */
  async function edit(order: Json, sets: [string, number][], o: { pay?: boolean } = {}) {
    const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
    for (const [lineId, quantity] of sets) await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${lineId}/quantity`, { quantity });
    const done = await w.ok("POST", `/edit-sessions/${session.id}/commit`, {}, 201);
    const offer = Number(done.refundOffer?.amountMinor ?? 0);
    if (o.pay !== false && offer > 0) assert.equal((await amountRefund(order, offer)).status, 201);
    return { done, offer, balance: done.balance as { kind: string; amountMinor: string } };
  }
  const amountRefund = (order: Json, amountMinor: number) => w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor, reason: "the edit" });
  const lineRefund = (order: Json, lineId: string, quantity: number) => w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: lineId, quantity, restockType: "NO_RESTOCK" }] });
  const ship = (order: Json) => w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
  const refusal = (res: { status: number; json: Json }) => `${res.status} ${JSON.stringify(res.json.error ?? res.json).slice(0, 200)}`;
  async function createReturn(order: Json, lineId: string, quantity: number) {
    return w.admin("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: lineId, quantity, returnReason: "OTHER" }] });
  }
  /** Return the line, receive it and refund the return; the refund's amount, or the status that refused one of the steps. */
  async function returnAndRefund(order: Json, lineId: string, quantity: number): Promise<number | string> {
    const made = await createReturn(order, lineId, quantity);
    if (made.status !== 201) return `return ${refusal(made)}`;
    const ret = made.json.return as Json;
    const d = ((await w.ok("GET", `/returns/${ret.id}`, undefined)).return ?? (await w.ok("GET", `/returns/${ret.id}`, undefined))) as Json;
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: d.version, returnLineItems: d.returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
    const back = await w.admin("POST", `/returns/${ret.id}/refund`, {});
    return back.status === 201 ? Number(back.json.refund.amountMinor) : `refund ${refusal(back)}`;
  }
  /** Stripe fails the last refund the shop asked it for. */
  async function stripeFailsLastRefund() {
    const call = w.stripe.refundCalls.at(-1)!;
    const res = await deliver(w.app, w.shop.orgId, stripeEvent("refund.failed", { id: call.id, object: "refund", amount: Number(call.params.amount), currency: "cad", status: "failed", payment_intent: call.params.payment_intent, metadata: call.params.metadata ?? {} }));
    assert.equal(res.status, 200);
  }
  const placeAB = async (b = 4) => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: b }]);
    return { order, a: await lineOf(order, w.shop.A.id), b: await lineOf(order, w.shop.B.id) };
  };

  describe("Blocker 1: a cut's credit does not pay a raise when that money already left", () => {
    test.skip("step order 1: line refund B x2, cut B 4->2, raise A 1->2 left owed: A x2 is refused by line and by return, and nothing above 40.00 goes back", async () => {
      const { order, a, b } = await placeAB();
      assert.equal((await lineRefund(order, b, 2)).status, 201);
      assert.deepEqual((await edit(order, [[b, 2]])).balance, { kind: "settled", amountMinor: "0" });
      assert.deepEqual((await edit(order, [[a, 2]])).balance, { kind: "owed", amountMinor: "2000" });
      const byLine = await lineRefund(order, a, 2);
      await ship(order);
      const byReturn = await returnAndRefund(order, a, 2);
      const { refunded } = await money(order);
      assert.equal(await violations(order), "");
      assert.equal(byLine.status, 409, refusal(byLine));
      assert.match(JSON.stringify(byLine.json), /outstanding|owed|settle/i);
      assert.match(String(byReturn), /^return 409/);
      assert.ok(refunded <= 4000, `refunded ${refunded}`);
    });

    test.skip("step order 2: raise A first (owed), line refund B x2, cut B 4->2: A x2 is still refused, by line and by return", async () => {
      const { order, a, b } = await placeAB();
      assert.deepEqual((await edit(order, [[a, 2]])).balance, { kind: "owed", amountMinor: "2000" });
      assert.equal((await lineRefund(order, b, 2)).status, 201);
      await edit(order, [[b, 2]]);
      const byLine = await lineRefund(order, a, 2);
      await ship(order);
      const byReturn = await returnAndRefund(order, a, 2);
      const { refunded } = await money(order);
      assert.equal(await violations(order), "");
      assert.equal(byLine.status, 409, refusal(byLine));
      assert.match(String(byReturn), /^return 409/);
      assert.ok(refunded <= 4000, `refunded ${refunded}`);
    });

    test.skip("the raise paid afterwards makes A refundable again: settle first, then A x2 pays 40.00", async () => {
      const { order, a, b } = await placeAB();
      await lineRefund(order, b, 2);
      await edit(order, [[b, 2]]);
      const raised = await edit(order, [[a, 2]]);
      assert.equal((await lineRefund(order, a, 2)).status, 409);
      const paid = await w.admin("POST", `/order-edits/${raised.done.orderEdit.id}/mark-paid`, { by: "owner" });
      assert.equal(paid.status, 200, refusal(paid));
      const res = await lineRefund(order, a, 2);
      assert.equal(res.status, 201, refusal(res));
      assert.equal(Number(res.json.refund.amountMinor), 4000);
      assert.equal(await violations(order), "");
    });

    test.skip("control: a cut whose credit was kept (nothing refunded before it) does pay a later raise", async () => {
      const { order, a, b } = await placeAB();
      assert.deepEqual((await edit(order, [[b, 2]], { pay: false })).balance, { kind: "refundable", amountMinor: "2000" });
      assert.deepEqual((await edit(order, [[a, 2]])).balance, { kind: "settled", amountMinor: "0" });
      const res = await lineRefund(order, a, 2);
      assert.equal(res.status, 201, refusal(res));
      assert.equal(await violations(order), "");
    });
  });

  describe("Blocker 2: a refund that a cut absorbed fails at Stripe", () => {
    test.skip("the line holds 2 B and nothing is refunded: B refunds two units one at a time, the third is refused, and no more than 40.00 goes back", async () => {
      const { order, a, b } = await placeAB();
      assert.equal((await lineRefund(order, b, 2)).status, 201);
      await edit(order, [[b, 2]]);
      await stripeFailsLastRefund();
      assert.deepEqual(await money(order), { captured: 6500, refunded: 0 });
      // What the cut took off was never paid back: the shop pays that credit by amount, as the order offers.
      assert.equal((await amountRefund(order, 2000)).status, 201);
      const statuses: number[] = [];
      for (let i = 0; i < 4; i++) statuses.push((await lineRefund(order, b, 1)).status);
      const { refunded } = await money(order);
      assert.equal(await violations(order), "");
      assert.deepEqual(statuses, [201, 201, 409, 409]);
      assert.equal(refunded, 4000);
      assert.ok(a);
    });

    test.skip("by return: the two B held ship and come back for 20.00, and a line refund after them is refused", async () => {
      const { order, b } = await placeAB();
      await lineRefund(order, b, 2);
      await edit(order, [[b, 2]]);
      await stripeFailsLastRefund();
      assert.equal((await amountRefund(order, 2000)).status, 201);
      await ship(order);
      assert.equal(await returnAndRefund(order, b, 2), 2000);
      const after = await lineRefund(order, b, 1);
      const { refunded } = await money(order);
      assert.equal(await violations(order), "");
      assert.equal(after.status, 409, refusal(after));
      assert.equal(refunded, 4000);
    });

    test("a refund that fails with no cut after it changes nothing: the same two B refund again", async () => {
      const { order, b } = await placeAB();
      assert.equal((await lineRefund(order, b, 2)).status, 201);
      await stripeFailsLastRefund();
      assert.equal((await lineRefund(order, b, 2)).status, 201);
      assert.equal((await lineRefund(order, b, 3)).status, 409);
      assert.equal(await violations(order), "");
    });
  });

  describe("F1: the units a cut left that were paid for are refundable", () => {
    test.skip("cut B 4->2 with the offer paid (nothing refunded before): the two B left refund by line, 20.00", async () => {
      const { order, b } = await placeAB();
      const cut = await edit(order, [[b, 2]]);
      assert.equal(cut.offer, 2000);
      const res = await lineRefund(order, b, 2);
      assert.equal(res.status, 201, refusal(res));
      assert.equal(Number(res.json.refund.amountMinor), 2000);
      assert.equal(await violations(order), "");
    });

    test.skip("cut B 4->2 with the offer paid: the two B left ship and return for 20.00", async () => {
      const { order, b } = await placeAB();
      await edit(order, [[b, 2]]);
      await ship(order);
      assert.equal(await returnAndRefund(order, b, 2), 2000);
      assert.equal(await violations(order), "");
    });

    test.skip("the line refund failed at Stripe before the cut: the cut absorbs nothing and pays its offer 20.00, and the two B left refund by line and by return", async () => {
      for (const how of ["line", "return"] as const) {
        const { order, b } = await placeAB();
        assert.equal((await lineRefund(order, b, 2)).status, 201);
        await stripeFailsLastRefund();
        const cut = await edit(order, [[b, 2]]);
        assert.equal(cut.offer, 2000, how);
        if (how === "line") {
          const res = await lineRefund(order, b, 2);
          assert.equal(res.status, 201, refusal(res));
          assert.equal(Number(res.json.refund.amountMinor), 2000);
        } else {
          await ship(order);
          assert.equal(await returnAndRefund(order, b, 2), 2000);
        }
        assert.equal(await violations(order), "", how);
        assert.equal((await money(order)).refunded, 4000, how);
      }
    });

    test.skip("a cut that absorbed nothing because a raise was owed: the offer is paid and the two B left still refund by line and by return", async () => {
      for (const how of ["line", "return"] as const) {
        const { order, a, b } = await placeAB();
        await edit(order, [[a, 2]]);
        await edit(order, [[b, 2]]);
        if (how === "line") {
          const res = await lineRefund(order, b, 2);
          assert.equal(res.status, 201, refusal(res));
        } else {
          await ship(order);
          assert.equal(typeof await returnAndRefund(order, b, 2), "number");
        }
        assert.equal(await violations(order), "", how);
      }
    });
  });

  describe("F2: the unpaid flag lands on the raise that is unpaid", () => {
    test.skip("an older raise A is owed; a newer edit cuts B 3->1 and adds an item: A is still refused by line, B's one unit is not", async () => {
      const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 3 }]);
      const a = await lineOf(order, w.shop.A.id);
      const b = await lineOf(order, w.shop.B.id);
      assert.deepEqual((await edit(order, [[a, 2]])).balance, { kind: "owed", amountMinor: "2000" });
      const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
      await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${b}/quantity`, { quantity: 1 });
      await w.ok("POST", `/edit-sessions/${session.id}/custom-items`, { title: "Gift wrap", price: { amount: "10.00", currencyCode: "CAD" }, quantity: 1, taxable: false, requiresShipping: false }, 201);
      await w.ok("POST", `/edit-sessions/${session.id}/commit`, {}, 201);
      const refusedA = await lineRefund(order, a, 2);
      const okB = await lineRefund(order, b, 1);
      assert.equal(refusedA.status, 409, refusal(refusedA));
      assert.equal(okB.status, 201, refusal(okB));
      assert.equal(await violations(order), "");
    });

    test.skip("two raises, the older one paid and the newer one owed: only the newer is refused", async () => {
      const { order, a, b } = await placeAB(2);
      const first = await edit(order, [[a, 2]]);
      assert.equal((await w.admin("POST", `/order-edits/${first.done.orderEdit.id}/mark-paid`, { by: "owner" })).status, 200);
      await edit(order, [[b, 3]]);
      assert.equal((await lineRefund(order, b, 1)).status, 409);
      assert.equal((await lineRefund(order, a, 2)).status, 201);
      assert.equal(await violations(order), "");
    });
  });
});
