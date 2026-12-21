// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// A refund or a return pays a line back what the customer paid for it, and refuses no unit the customer paid for.
// A (20.00), B (10.00) and 5.00 shipping. The model is the line's paid units and paid value (orders/paid-units.ts), not its ordered or edited quantity:
// a raise whose balance is still owed is not paid for, a cut that a line refund had already paid back takes nothing a second time, and an edit's
// discount is part of the line's value. Orders are made by the default checkout path and edited, refunded and returned through the admin routes.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { checkInvariants, formatViolations } from "../checkout/invariants.ts";
import { orderStatusLink } from "../customer/crypto.ts";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

describe("a line refund and a return pay what the customer paid for the line", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("f9paid", { stockA: 100 }); });
  after(async () => { await w.done(); });

  const lineOf = async (order: Json, variantId: string) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3", [w.shop.orgId, order.id, variantId])).rows[0].id as string;
  const money = async (order: Json) => (await w.t.pool.query("select captured_minor::int as captured, refunded_minor::int as refunded from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id])).rows[0] as { captured: number; refunded: number };
  // This order's violations: those that name it (#N, "#N line ...") and those that name one of its lines by id ("order line <id>").
  const violations = async (order: Json) => {
    const { rows } = await w.t.pool.query("select id from base.cm__order_lines where order_id = $1", [order.id]);
    const lines = new Set(rows.map((r: { id: string }) => r.id));
    return formatViolations((await checkInvariants(w.t.pool)).filter((v) =>
      v.ref === `#${order.number}` || v.ref.startsWith(`#${order.number} `) || lines.has(v.ref.replace(/^order line /, ""))));
  };
  /** An edit that sets one line's quantity, committed; `link` asks for a payment link for what is owed and pays it (the customer pays the link). */
  async function edit(order: Json, lineId: string, quantity: number, o: { link?: "paid" | "unpaid" } = {}) {
    const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${lineId}/quantity`, { quantity });
    const done = await w.ok("POST", `/edit-sessions/${session.id}/commit`, o.link ? { collectBalance: "payment_link", by: "owner" } : {}, 201);
    if (o.link === "paid") {
      const link = [...w.stripe.sessions.entries()].find(([, x]) => (x as { params: Json }).params.metadata?.order_edit_id === done.orderEdit?.id);
      assert.ok(link, "the commit made a payment link");
      assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
        id: link[0], object: "checkout.session", metadata: (link[1] as { params: Json }).params.metadata, payment_status: "paid", status: "complete",
        amount_total: Number(done.balance.amountMinor), currency: "cad", payment_intent: `pi_f9_${done.orderEdit.id}`,
      }))).status, 200);
    }
    return done;
  }
  const lineRefund = (order: Json, lineId: string, quantity: number, restockType?: string) =>
    w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: lineId, quantity, ...(restockType ? { restockType } : {}) }] });
  const suggest = (order: Json, lineId: string, quantity: number, restockType?: string) =>
    w.admin("POST", `/orders/${order.number}/refunds/suggest`, { refundLineItems: [{ lineItemId: lineId, quantity, ...(restockType ? { restockType } : {}) }] });
  async function createReturn(order: Json, lineId: string, quantity: number) {
    const made = await w.admin("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: lineId, quantity, returnReason: "OTHER" }] });
    if (made.status !== 201) return { made } as { made: { status: number; json: Json }; ret?: Json };
    return { made, ret: made.json.return as Json };
  }
  async function receive(ret: Json) {
    const r = await w.ok("GET", `/returns/${ret.id}`, undefined);
    const d = (r.return ?? r) as Json;
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: d.version, returnLineItems: d.returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
  }
  const ship = (order: Json) => w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
  const refusal = (res: { status: number; json: Json }) => `${res.status} ${JSON.stringify(res.json.error ?? res.json).slice(0, 200)}`;

  // ---- A raise whose balance is owed is not paid for ----------------------------------------------------------------------------------

  describe("B1: units an edit added and the customer has not paid for", () => {
    /** A x1 and B x1 (35.00 with shipping); an edit takes B to 3 and its 20.00 is left owed. */
    async function owedRaise() {
      const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }]);
      const a = await lineOf(order, w.shop.A.id);
      const b = await lineOf(order, w.shop.B.id);
      const done = await edit(order, b, 3);
      assert.deepEqual(done.balance, { kind: "owed", amountMinor: "2000" });
      assert.deepEqual(await money(order), { captured: 3500, refunded: 0 });
      return { order, a, b, editId: done.orderEdit.id as string };
    }

    test.skip("row 1: a CANCEL line refund of the two unpaid B is refused, by the refund and by suggest", async () => {
      const { order, b } = await owedRaise();
      assert.equal((await suggest(order, b, 2, "CANCEL")).status, 409);
      const res = await lineRefund(order, b, 2, "CANCEL");
      assert.equal(res.status, 409, refusal(res));
      assert.match(JSON.stringify(res.json), /outstanding|owed|settle/i);
      assert.deepEqual(await money(order), { captured: 3500, refunded: 0 });
      assert.equal(await violations(order), "");
    });

    test("row 2: a line refund of B x3 is refused, and so is one unit of it, while the 20.00 is owed", async () => {
      const { order, b } = await owedRaise();
      assert.equal((await suggest(order, b, 3)).status, 409);
      assert.equal((await lineRefund(order, b, 3)).status, 409);
      assert.equal((await lineRefund(order, b, 1)).status, 409);
      assert.deepEqual(await money(order), { captured: 3500, refunded: 0 });
      assert.equal(await violations(order), "");
    });

    test("row 3: B alone, raised 1 -> 3 and owed: a line refund of B x3 would pay the 5.00 shipping with it, and is refused", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const b = await lineOf(order, w.shop.B.id);
      assert.deepEqual((await edit(order, b, 3)).balance, { kind: "owed", amountMinor: "2000" });
      assert.deepEqual(await money(order), { captured: 1500, refunded: 0 });
      const res = await lineRefund(order, b, 3);
      assert.equal(res.status, 409, refusal(res));
      assert.deepEqual(await money(order), { captured: 1500, refunded: 0 });
      assert.equal(await violations(order), "");
    });

    test.skip("row 4: B x3 shipped, the return of all three is refused until the 20.00 is paid", async () => {
      const { order, b } = await owedRaise();
      await ship(order);
      const refused = await createReturn(order, b, 3);
      assert.equal(refused.made.status, 409, refusal(refused.made));
      assert.match(JSON.stringify(refused.made.json), /outstanding|owed|settle/i);
      assert.deepEqual(await money(order), { captured: 3500, refunded: 0 });
      assert.equal(await violations(order), "");
    });

    test.skip("the other line is not held back: A x1, which was paid for, refunds 20.00 while B's raise is owed", async () => {
      const { order, a } = await owedRaise();
      const res = await lineRefund(order, a, 1);
      assert.equal(res.status, 201, refusal(res));
      assert.equal(Number(res.json.refund.amountMinor), 2000);
      assert.equal(await violations(order), "");
    });

    test.skip("control: the raise paid by link, B x3 shipped, returned and refunded: 30.00", async () => {
      const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }]);
      const b = await lineOf(order, w.shop.B.id);
      await edit(order, b, 3, { link: "paid" });
      assert.deepEqual(await money(order), { captured: 5500, refunded: 0 });
      await ship(order);
      const { ret } = await createReturn(order, b, 3);
      assert.ok(ret);
      await receive(ret);
      const back = await w.admin("POST", `/returns/${ret.id}/refund`, {});
      assert.equal(back.status, 201, refusal(back));
      assert.equal(Number(back.json.refund.amountMinor), 3000);
      assert.equal(await violations(order), "");
    });

    test.skip("an owed raise that is paid afterwards makes its units refundable again: B x3 by line pays 30.00", async () => {
      const { order, b, editId } = await owedRaise();
      assert.equal((await lineRefund(order, b, 3)).status, 409);
      const paid = await w.admin("POST", `/order-edits/${editId}/mark-paid`, { by: "owner" });
      assert.equal(paid.status, 200, refusal(paid));
      const res = await lineRefund(order, b, 3);
      assert.equal(res.status, 201, refusal(res));
      assert.equal(Number(res.json.refund.amountMinor), 3000);
      assert.equal(await violations(order), "");
    });
  });

  // ---- An edit's discount is part of what the line was paid ----------------------------------------------------------------------------

  describe("B2: a line refund counts the discount an order edit gave the line", () => {
    test.skip("B x2 with an edit's 25% off: the edit pays 5.00 back, and a line refund of both B suggests and pays 15.00", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
      const b = await lineOf(order, w.shop.B.id);
      await ship(order);
      const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
      await w.ok("POST", `/edit-sessions/${session.id}/line-items/${b}/discounts`, { discount: { description: "Sorry", percentValue: 25 } }, 201);
      const done = await w.ok("POST", `/edit-sessions/${session.id}/commit`, {}, 201);
      assert.equal(done.refundOffer.amountMinor, "500", JSON.stringify(done.refundOffer));
      assert.equal((await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 500, reason: "the edit's discount" })).status, 201);
      const suggested = await suggest(order, b, 2);
      assert.equal(suggested.status, 200, refusal(suggested));
      assert.equal(suggested.json.suggestedRefund.amountMinor, "1500", JSON.stringify(suggested.json.suggestedRefund));
      const res = await lineRefund(order, b, 2);
      assert.equal(res.status, 201, refusal(res));
      assert.equal(Number(res.json.refund.amountMinor), 1500);
      assert.deepEqual(await money(order), { captured: 2500, refunded: 2000 }, "the 5.00 shipping is all the customer has left");
      assert.equal(await violations(order), "");
    });

    test.skip("one of the two B refunds 7.50, and the second B 7.50 more", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
      const b = await lineOf(order, w.shop.B.id);
      const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
      await w.ok("POST", `/edit-sessions/${session.id}/line-items/${b}/discounts`, { discount: { description: "Sorry", percentValue: 25 } }, 201);
      await w.ok("POST", `/edit-sessions/${session.id}/commit`, {}, 201);
      const first = await lineRefund(order, b, 1);
      assert.equal(first.status, 201, refusal(first));
      assert.equal(Number(first.json.refund.amountMinor), 750);
      const second = await lineRefund(order, b, 1);
      assert.equal(second.status, 201, refusal(second));
      assert.equal(Number(second.json.refund.amountMinor), 750);
      assert.equal((await lineRefund(order, b, 1)).status, 409);
      assert.equal(await violations(order), "");
    });
  });

  // ---- A cut that a line refund had already paid back --------------------------------------------------------------------------

  describe("Opus 1: an edit takes off units a line refund had already paid back", () => {
    /** B x3, 5.00 shipping: a line refund of two B (NO_RESTOCK), 20.00. */
    async function refundedTwo() {
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }]);
      const b = await lineOf(order, w.shop.B.id);
      const res = await lineRefund(order, b, 2, "NO_RESTOCK");
      assert.equal(res.status, 201, refusal(res));
      assert.equal(Number(res.json.refund.amountMinor), 2000);
      return { order, b };
    }

    test.skip("A: the edit takes B to 1 (settled, nothing owed or offered); once B ships, the last B refunds 10.00 and the invariants hold", async () => {
      const { order, b } = await refundedTwo();
      const done = await edit(order, b, 1);
      assert.deepEqual(done.balance, { kind: "settled", amountMinor: "0" }, JSON.stringify(done));
      await ship(order);
      assert.equal((await suggest(order, b, 1)).status, 200);
      const last = await lineRefund(order, b, 1);
      assert.equal(last.status, 201, refusal(last));
      assert.equal(Number(last.json.refund.amountMinor), 1000);
      assert.equal((await lineRefund(order, b, 1)).status, 409);
      assert.deepEqual(await money(order), { captured: 3500, refunded: 3000 });
      assert.equal(await violations(order), "");
    });

    test.skip("A before the ship: the invariants hold with two refunded B and the line at one", async () => {
      const { order, b } = await refundedTwo();
      await edit(order, b, 1);
      assert.equal(await violations(order), "");
    });

    test.skip("B: the edit takes B to 2 (10.00 owed and paid by link); once both ship, one B refunds 10.00, and the second is refused", async () => {
      const { order, b } = await refundedTwo();
      const done = await edit(order, b, 2, { link: "paid" });
      assert.deepEqual(done.balance, { kind: "owed", amountMinor: "1000" });
      await ship(order);
      assert.equal(await violations(order), "");
      const one = await lineRefund(order, b, 1);
      assert.equal(one.status, 201, refusal(one));
      assert.equal(Number(one.json.refund.amountMinor), 1000);
      assert.equal((await lineRefund(order, b, 1)).status, 409);
      assert.deepEqual(await money(order), { captured: 4500, refunded: 3000 });
      assert.equal(await violations(order), "");
    });

    test.skip("a cut made first and a line refund after it: the unit the line refund took is not taken again", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 3 }]);
      const b = await lineOf(order, w.shop.B.id);
      const done = await edit(order, b, 1);
      assert.equal(done.refundOffer.amountMinor, "2000");
      assert.equal((await w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor: 2000, reason: "the edit" })).status, 201);
      assert.equal((await lineRefund(order, b, 1)).status, 201);
      assert.equal((await lineRefund(order, b, 1)).status, 409, "the one B was refunded once");
      assert.deepEqual(await money(order), { captured: 3500, refunded: 3000 });
      assert.equal(await violations(order), "");
    });

    test.skip("a return of the last paid unit is not refused after A either", async () => {
      const { order, b } = await refundedTwo();
      await edit(order, b, 1);
      await ship(order);
      const { made, ret } = await createReturn(order, b, 1);
      assert.equal(made.status, 201, refusal(made));
      await receive(ret!);
      const back = await w.admin("POST", `/returns/${ret!.id}/refund`, {});
      assert.equal(back.status, 201, refusal(back));
      assert.equal(Number(back.json.refund.amountMinor), 1000);
      assert.equal(await violations(order), "");
    });
  });

  // ---- the refund the customer is shown -----------------------------------------------------------------------------------------------------------

  describe("a refund is shown for the amount that went back", () => {
    test("the status page shows 10.00 for a line refund of one B that went back with 5.00 shipping and no more", async () => {
      const order = await w.place([{ variant: w.shop.B, quantity: 1 }]);
      const b = await lineOf(order, w.shop.B.id);
      const res = await w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: b, quantity: 1 }], shipping: { fullRefund: true } });
      assert.equal(res.status, 201, refusal(res));
      assert.equal(Number(res.json.refund.amountMinor), 1500, "10.00 for B and 5.00 shipping");
      const { rows: [row] } = await w.t.pool.query("select amount_minor::int amount, shipping_minor::int shipping, tax_minor::int tax from base.cm__refunds where order_id = $1 and status = 'succeeded'", [order.id]);
      assert.deepEqual(row, { amount: 1500, shipping: 500, tax: 0 }, "the refund's shipping is a part of its amount");
      const link = orderStatusLink("http://archway.test", w.c.deps.secret as string, order, w.c.deps.now()).replace("http://archway.test", "");
      const page = await (await w.app.request(link)).text();
      const shown = page.match(/data-testid="refunds"><li>([^<]+) on /)?.[1] ?? "";
      assert.match(shown, /15\.00/, shown);
      assert.doesNotMatch(shown, /20\.00/, "shipping is not added to the refund a second time");
    });
  });
});
