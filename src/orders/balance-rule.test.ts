// The one balance rule of an order (edit-balance.ts moneyTimeline): edits, payments and refunds in the order they happened; a refund settles the
// credit there is when it is made, and what it takes beyond that is goodwill, never owed. Scenarios on 3 x B (1000) + 500 shipping, through the real routes only: checkout and Stripe webhook, POST /orders/:id/refunds, edit sessions,
// mark-paid and payment links. Positive is owed, negative refundable. outstanding() and a fresh edit session must agree, and the order view's
// amountOwedMinor is the owed part of the same figure.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { orders } from "../db/schema.ts";
import { settleBackgroundEmails } from "../email/deliver.ts";
import { outstanding } from "./edit-balance.ts";
import { FENCE_MESSAGES } from "./fence.ts";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

describe("one balance rule for an order's edits, payments and refunds", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("balrule", { stockA: 500 }); });
  after(async () => { await settleBackgroundEmails(); await w.done(); });

  type Order = { id: string; number: number };
  const lineOf = async (orderId: string, variantId: string) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id=$1 and order_id=$2 and variant_id=$3 order by id limit 1", [w.shop.orgId, orderId, variantId])).rows[0].id as string;

  async function place(): Promise<Order> {
    const order = await w.place([{ variant: w.shop.B, quantity: 3 }]);
    assert.deepEqual([order.totalMinor, order.shippingMinor], [3500n, 500n]);
    return order;
  }
  const refund = async (order: Order, amountMinor: number) => {
    const made = await w.admin("POST", `/orders/${order.id}/refunds`, { amountMinor, reason: "balance rule" });
    assert.equal(made.status, 201, JSON.stringify(made.json));
  };
  /** One edit session, committed. */
  async function edit(order: Order, stage: (session: string) => Promise<unknown>, body: Json = {}) {
    const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "staff" }, 201);
    await stage(`/edit-sessions/${calculatedOrder.id}`);
    const committed = await w.admin("POST", `/edit-sessions/${calculatedOrder.id}/commit`, body);
    assert.equal(committed.status, 201, JSON.stringify(committed.json));
    return committed.json.orderEdit.id as string;
  }
  const setB = (order: Order, quantity: number) => async (s: string) => w.ok("PUT", `${s}/line-items/${await lineOf(order.id, w.shop.B.id)}/quantity`, { quantity });
  const setA = (order: Order, quantity: number) => async (s: string) => w.ok("PUT", `${s}/line-items/${await lineOf(order.id, w.shop.A.id)}/quantity`, { quantity });
  const addA = (quantity: number) => (s: string) => w.ok("POST", `${s}/variants`, { variantId: w.shop.A.id, quantity, allowDuplicates: true }, 201);
  const markPaid = async (editId: string) => assert.equal((await w.admin("POST", `/order-edits/${editId}/mark-paid`, { by: "at the counter" })).status, 200);
  async function payLink(editId: string, intent: string) {
    const [id, link] = [...w.stripe.sessions.entries()].find(([, s]) => (s.params.metadata as Json | undefined)?.order_edit_id === editId && s.status === "open")!;
    const amount = (link.params.line_items as Json[])[0].price_data.unit_amount as number;
    w.stripe.complete(id);
    const paid = stripeEvent("checkout.session.completed", { id, object: "checkout.session", metadata: link.params.metadata, payment_status: "paid", status: "complete",
      amount_total: amount, currency: "cad", payment_intent: intent });
    assert.equal((await deliver(w.app, w.shop.orgId, paid)).status, 200);
  }

  /** The balance by the three readers: the order view, outstanding() (mark-paid and the payment link), and a new edit session (discarded). */
  async function balances(order: Order) {
    const view = (await w.ok("GET", `/orders/${order.number}`, undefined)).order as Json;
    const [row] = await w.t.db.select().from(orders).where(and(eq(orders.orgId, w.shop.orgId), eq(orders.id, order.id)));
    const { calculatedOrder } = await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "staff" }, 201);
    await w.ok("POST", `/edit-sessions/${calculatedOrder.id}/discard`, {});
    return { view: BigInt(view.amountOwedMinor), outstanding: await outstanding(w.db, row), session: BigInt(calculatedOrder.totals.balanceMinor) };
  }
  /** The view's amountOwedMinor is the owed side of the same balance (balanceAtTotal): it shows 0 when the order has money to refund. */
  const expectBalance = async (order: Order, expected: bigint) =>
    assert.deepEqual(await balances(order), { view: expected > 0n ? expected : 0n, outstanding: expected, session: expected });

  test("S1 refund 1000 only: 0", async () => {
    const order = await place();
    await refund(order, 1000);
    await expectBalance(order, 0n);
  });

  /**
   * What the admin order page's balance panel (apps/admin .../orders/[id]/page.tsx + edit-balance.tsx) shows, from the order view alone: it shows
   * "Amount to collect" (with Send payment link and Mark as paid) when amountOwedMinor is above 0, "Amount to refund" when captured - refunded -
   * currentTotal is above 0, and nothing when neither is.
   */
  async function panel(order: Order) {
    const view = (await w.ok("GET", `/orders/${order.number}`, undefined)).order as Json;
    const owed = Number(view.amountOwedMinor);
    const refundable = Math.max(0, Number(view.totals.capturedMinor) - Number(view.totals.refundedMinor) - Number(view.currentTotalMinor));
    return { owed, refundable, shows: owed > 0 ? "collect" : refundable > 0 ? "refund" : "nothing" };
  }

  // The coordinator's demo finding (8 Dec): a plain order with no edit, paid in full, then partly refunded, must not offer "Amount to collect"
  // (a payment link for money just refunded). Owed is total - captured + what refunds settled of an edit's credit: here 0.
  test("S8 no edit: paid 3500, refund 2500 through the admin: owed 0, and the admin panel is hidden", async () => {
    const order = await place();
    await refund(order, 2500);
    await expectBalance(order, 0n);
    assert.deepEqual(await panel(order), { owed: 0, refundable: 0, shows: "nothing" });
    await refund(order, 1000);
    await expectBalance(order, 0n);
    assert.deepEqual(await panel(order), { owed: 0, refundable: 0, shows: "nothing" });
  });

  test("S9 edited up (+2000 unpaid, by link) then partly refunded (500): owed only the edit's 2000, and the panel offers that; paid, it is hidden", async () => {
    const order = await place();
    const editId = await edit(order, addA(1), { collectBalance: "payment_link" });
    await expectBalance(order, 2000n);
    await refund(order, 500);
    await expectBalance(order, 2000n);
    assert.deepEqual(await panel(order), { owed: 2000, refundable: 0, shows: "collect" });
    await markPaid(editId);
    await expectBalance(order, 0n);
    assert.deepEqual(await panel(order), { owed: 0, refundable: 0, shows: "nothing" });
    await refund(order, 700);
    await expectBalance(order, 0n);
    assert.deepEqual(await panel(order), { owed: 0, refundable: 0, shows: "nothing" });
  });

  // A full refund marks the order "refunded", and every money route (refund, return, fulfil) refuses a refunded order. An
  // edit then raised it and was paid, so the order holds more captured money than it has refunded: it must be "partially_refunded" again, with
  // refund, return and fulfil open (before, all three answered 409 and mark-paid was no way out).
  for (const how of ["payment link", "mark paid"] as const) {
    test(`S10 refunded in full, then edited up (+2000) and paid by ${how}: the order is partially refunded and refund, return and fulfil work`, async () => {
      const order = await place();
      await refund(order, 3500);
      const refunded = (await w.ok("GET", `/orders/${order.number}`, undefined)).order as Json;
      assert.equal(refunded.financialStatus, "refunded");
      const editId = await edit(order, addA(1), { collectBalance: "payment_link" });
      if (how === "mark paid") await markPaid(editId); else await payLink(editId, "pi_s10_link");
      const view = (await w.ok("GET", `/orders/${order.number}`, undefined)).order as Json;
      assert.deepEqual([view.financialStatus, view.totals.capturedMinor, view.totals.refundedMinor], ["partially_refunded", "5500", "3500"]);
      await expectBalance(order, 0n);
      const added = await lineOf(order.id, w.shop.A.id);
      const lined = await w.admin("POST", `/orders/${order.id}/refunds`, { amountMinor: 500, reason: "after the edit" });
      // Money taken at the counter has no Stripe charge to give back: that refusal is about the tender, not the order's status.
      if (how === "mark paid") assert.match(JSON.stringify(lined.json), /No Stripe charge is available/);
      else assert.equal(lined.status, 201, JSON.stringify(lined.json));
      assert.doesNotMatch(JSON.stringify(lined.json), /is refunded, not paid/);
      // FENCE1 (orders/fence.ts, owner ruling 8 Dec) refuses a return on an edited order before the status check, so the return stops at the fence;
      // its status gate reads financialStatus, which is "partially_refunded" above. PR #39 expected 201 here. Open question in TAXREC1 REPORT.md.
      const made = await w.admin("POST", `/orders/${order.id}/returns`, { returnLineItems: [{ lineItemId: added, quantity: 1 }] });
      assert.equal(made.status, 409, JSON.stringify(made.json));
      assert.equal(made.json.error, FENCE_MESSAGES.unitsFenced);
      const fulfilled = await w.admin("POST", `/orders/${order.id}/fulfillments`, { lineItems: [{ id: added, quantity: 1 }] });
      assert.ok(fulfilled.status < 300, JSON.stringify(fulfilled.json));
    });
  }

  test("S3b -2000, refund 2500, +1000: 1000", async () => {
    const order = await place();
    await edit(order, setB(order, 1));
    await refund(order, 2500);
    await edit(order, setB(order, 2));
    await expectBalance(order, 1000n);
  });

  test("S4 refund 1000, then -2000: -2000", async () => {
    const order = await place();
    await refund(order, 1000);
    await edit(order, setB(order, 1));
    await expectBalance(order, -2000n);
  });

  test("S4b refund 3000, then -2000: -500", async () => {
    const order = await place();
    await refund(order, 3000);
    await edit(order, setB(order, 1));
    await expectBalance(order, -500n);
  });

  test("S5 -2000, refund 2000, +1000: 1000", async () => {
    const order = await place();
    await edit(order, setB(order, 1));
    await refund(order, 2000);
    await edit(order, setB(order, 2), { collectBalance: "payment_link" });
    await expectBalance(order, 1000n);
  });

  test("S5b -2000, refund 2000, +4000: 4000", async () => {
    const order = await place();
    await edit(order, setB(order, 1));
    await refund(order, 2000);
    await edit(order, addA(2));
    await expectBalance(order, 4000n);
  });

  test("S5c -2000, refund 2000, the units put back (+2000): 2000", async () => {
    const order = await place();
    await edit(order, setB(order, 1));
    await refund(order, 2000);
    await edit(order, setB(order, 3), { collectBalance: "payment_link" });
    await expectBalance(order, 2000n);
  });

  test("S7 +2000 marked paid, refund 1000, -2000: -2000", async () => {
    const order = await place();
    await markPaid(await edit(order, addA(1)));
    await expectBalance(order, 0n);
    await refund(order, 1000);
    await edit(order, setA(order, 0));
    await expectBalance(order, -2000n);
  });

  test("S7b +2000 paid by link, -2000 refunded, +2000: 2000", async () => {
    const order = await place();
    await payLink(await edit(order, addA(1), { collectBalance: "payment_link" }), `pi_balrule_s7b_${Date.now()}`);
    await expectBalance(order, 0n);
    await edit(order, setA(order, 0));
    await refund(order, 2000);
    await expectBalance(order, 0n);
    await edit(order, addA(1), { collectBalance: "payment_link" });
    await expectBalance(order, 2000n);
  });
});
