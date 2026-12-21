// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// Regression tests for split refunds and disputed payment intents. Every case goes through the admin routes or a delivered Stripe
// webhook; the one wrapper is FakeStripe.createRefund, scripted per call so a leg can be pending, succeeded, or rejected.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

type Step = { status?: string; reject?: boolean; before?: () => Promise<void> };

describe("split refunds with a failing leg, and a disputed payment intent", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("vout1s1", { stockA: 50 }); });
  after(async () => { await w.done(); });

  let queue: Step[] = [];
  let outcomes: { id: string; amount: number; pi: string; status: string }[] = [];
  function script(steps: Step[]) {
    queue = steps;
    outcomes = [];
  }
  before(() => {
    const orig = w.stripe.createRefund.bind(w.stripe);
    w.stripe.createRefund = (async (params: any, key: string, ...rest: any[]) => {
      const step = queue.shift() ?? {};
      if (step.before) await step.before();
      if (step.reject) throw Object.assign(new Error("This charge is disputed and cannot be refunded"), { type: "StripeInvalidRequestError", statusCode: 400, code: "charge_disputed" });
      const r = await (orig as any)(params, key, ...rest);
      const out = step.status ? { ...r, status: step.status } : r;
      outcomes.push({ id: out.id, amount: Number(params.amount), pi: String(params.payment_intent), status: out.status });
      return out;
    }) as any;
  });

  const lineOf = async (order: Json, variantId: string) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3 and added_by_edit_id is null", [w.shop.orgId, order.id, variantId])).rows[0].id as string;
  const money = async (order: Json) => (await w.t.pool.query("select captured_minor::int as captured, refunded_minor::int as refunded, financial_status, attention_reason from base.cm__orders where id = $1", [order.id])).rows[0];
  const refundRows = async (order: Json) => (await w.t.pool.query("select id, amount_minor::int as amount, status, stripe_refund_id, payment_intent from base.cm__refunds where order_id = $1 order by created_at, id", [order.id])).rows;
  const refundLineRows = async (order: Json) => (await w.t.pool.query("select l.refund_id, l.quantity, l.amount_minor::int as amount, l.restock_type, r.status from base.cm__refund_lines l left join base.cm__refunds r on r.id = l.refund_id where l.order_id = $1 order by r.created_at, l.refund_id", [order.id])).rows;
  const plans = async (order: Json) => (await w.t.pool.query("select request_id, committed_minor::int as committed, stripe_minor::int as stripe, restocked from base.cm__refund_plans where order_id = $1 order by created_at", [order.id])).rows;
  const stockB = async () => (await w.t.pool.query("select on_hand, committed from base.cm__inventory_levels where org_id = $1 and variant_id = $2", [w.shop.orgId, w.shop.B.id])).rows[0];
  const lineRefund = (order: Json, lineId: string, quantity: number, restockType = "CANCEL") =>
    w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: lineId, quantity, restockType }] });
  const amountRefund = (order: Json, amountMinor: number) => w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor, reason: "probe" });
  const brief = (r: { status: number; json: Json }) => ({ status: r.status, amount: r.json.refund?.amountMinor, error: r.json.error ? String(r.json.error).slice(0, 220) : undefined });
  /** Stripe's final word on refund `call`: refund.failed or refund.updated (succeeded), delivered as a webhook. */
  async function stripeSays(call: { id: string; amount: number; pi: string }, status: "failed" | "succeeded", metadata: Json) {
    const res = await deliver(w.app, w.shop.orgId, stripeEvent(status === "failed" ? "refund.failed" : "refund.updated", { id: call.id, object: "refund", amount: call.amount, currency: "cad", status, payment_intent: call.pi, metadata }));
    assert.equal(res.status, 200);
  }
  const metaOf = (refundId: string): Json => (w.stripe.refundCalls.find((c) => c.id === refundId)!.params.metadata ?? {}) as Json;

  let n = 0;
  /** B x2 placed, raised to 4 by an edit whose payment link collects 20.00 on a second payment intent. */
  async function twoPaymentOrder() {
    const order = await w.place([{ variant: w.shop.B, quantity: 2 }]);
    const b = await lineOf(order, w.shop.B.id);
    const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${b}/quantity`, { quantity: 4 });
    const committed = await w.ok("POST", `/edit-sessions/${session.id}/commit`, { collectBalance: "payment_link", by: "owner" }, 201);
    const link = [...w.stripe.sessions.entries()].find(([, s]) => (s.params.metadata as Json | undefined)?.order_edit_id === committed.orderEdit.id)!;
    assert.ok(link, "payment link session");
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("checkout.session.completed", {
      id: link[0], object: "checkout.session", metadata: link[1].params.metadata, payment_status: "paid", status: "complete", amount_total: 2000, currency: "cad", payment_intent: `pi_vout1_edit_${++n}`,
    }))).status, 200);
    return { order, b };
  }

  const stripeOut = () => outcomes.reduce((s, o) => s + o.amount, 0);

  test.skip("2a S1A: leg 0 (PI_2) fails after leg 1 (PI_1) paid; the lines keep their units and the 1000 that left, so B x3 is not paid again", async () => {
    const { order, b } = await twoPaymentOrder();
    script([{ status: "pending" }, { status: "succeeded" }]);
    assert.equal((await lineRefund(order, b, 3)).status, 201);
    const legs = [...outcomes];
    assert.deepEqual(legs.map((l) => l.amount), [2000, 1000]);
    await stripeSays(legs[0], "failed", metaOf(legs[0].id));
    assert.equal((await money(order)).refunded, 1000, "only leg 1 left");
    script([]);
    const again = await lineRefund(order, b, 3);
    assert.equal(again.status, 409, `a second B x3 must be refused, got ${JSON.stringify(brief(again))}`);
    assert.equal(outcomes.length, 0, "nothing more is sent to Stripe");
    // What the three units are still owed is refundable by amount: 2000, never more.
    assert.equal((await amountRefund(order, 2000)).status, 201);
    assert.equal(outcomes.reduce((s, o) => s + o.amount, 0), 2000);
    assert.equal((await money(order)).refunded, 3000, "B x3 is worth 3000, paid once");
  });

  test.skip("2a S1A by return: the same failure, then the one unit left is returned and refunded for its own 1000", async () => {
    const { order, b } = await twoPaymentOrder();
    script([{ status: "pending" }, { status: "succeeded" }]);
    assert.equal((await lineRefund(order, b, 3, "NO_RESTOCK")).status, 201);
    const legs = [...outcomes];
    await stripeSays(legs[0], "failed", metaOf(legs[0].id));
    script([]);
    assert.equal((await w.admin("POST", `/orders/${order.number}/fulfillments`, {})).status, 201);
    const made = await w.admin("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: b, quantity: 3, returnReason: "OTHER" }] });
    assert.equal(made.status, 409, "three of the four units were refunded (1000 paid): only one can come back");
    const one = await w.admin("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: b, quantity: 1, returnReason: "OTHER" }] });
    assert.equal(one.status, 201, JSON.stringify(one.json));
    const ret = one.json.return as Json;
    const got = await w.ok("GET", `/returns/${ret.id}`, undefined);
    const d = (got.return ?? got) as Json;
    await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: d.version, returnLineItems: d.returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
    const back = await w.admin("POST", `/returns/${ret.id}/refund`, {});
    assert.equal(back.status, 201, JSON.stringify(brief(back)));
    assert.equal(back.json.refund.amountMinor, 1000, "the returned unit's own value; the 1000 already paid belongs to the other three");
    assert.equal((await money(order)).refunded, 2000);
  });

  // The fence refuses item refunds on a two-payment order, so S1B' is reached by a refund of an amount, which the fence allows on every order.
  test("2b S1B': leg 0 rejected by Stripe leaves no pending row for leg 1, and the same refund can be asked again", async () => {
    const { order } = await twoPaymentOrder();
    script([{ reject: true }]);
    assert.equal((await amountRefund(order, 3000)).status, 409);
    const rows = await refundRows(order);
    assert.deepEqual(rows.filter((r: Json) => r.status === "pending"), [], `no refund row may stay pending: ${JSON.stringify(rows)}`);
    script([]);
    const again = await amountRefund(order, 3000);
    assert.equal(again.status, 201, JSON.stringify(brief(again)));
    assert.equal(again.json.refund.amountMinor, 3000);
    assert.equal(stripeOut(), 3000);
    assert.equal((await money(order)).refunded, 3000);
  });

  test("2b: the rejection settles the unsent legs under the order lock (it waits for a holder of the order's row)", async () => {
    const { order } = await twoPaymentOrder();
    let rowsWhileHeld = -1;
    const holder = await w.t.pool.connect();
    script([{ reject: true, before: async () => {
      await holder.query("begin");
      await holder.query("select id from base.cm__orders where id = $1 for update", [order.id]);
      setTimeout(async () => {
        rowsWhileHeld = (await w.t.pool.query("select count(*)::int as n from base.cm__refunds where order_id = $1", [order.id])).rows[0].n;
        await holder.query("commit");
      }, 600);
    } }]);
    try {
      assert.equal((await amountRefund(order, 3000)).status, 409);
    } finally { holder.release(); }
    assert.equal(rowsWhileHeld, 2, "both unsent legs were still there while another writer held the order");
    assert.deepEqual(await refundRows(order), []);
  });

  test("2c S4: a dispute lost on the edit link's payment intent (leg 0) is skipped; the refund goes to the other payment, and none is left pending", async () => {
    const { order, b } = await twoPaymentOrder();
    const pi2 = (await w.t.pool.query("select stripe_object_id as pi from base.cm__payment_transactions where order_id = $1 and kind = 'sale' and stripe_object_id like 'pi_vout1_edit_%'", [order.id])).rows[0].pi as string;
    const obj = (status: string) => ({ id: `dp_mq7f11_${n}`, object: "dispute", amount: 2000, currency: "cad", reason: "fraudulent", status, payment_intent: pi2, charge: `ch_${pi2}`, created: 1765000000, evidence_details: { due_by: 1767000000, submission_count: 0 } });
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("charge.dispute.created", obj("needs_response")))).status, 200);
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("charge.dispute.closed", obj("lost")))).status, 200);
    script([]);
    const over = await amountRefund(order, 3000);
    assert.equal(over.status, 409, `3000 cannot all go back: 2000 of it is the disputed payment. ${JSON.stringify(brief(over))}`);
    assert.deepEqual(await refundRows(order), [], "a refused refund leaves no row");
    assert.equal(outcomes.length, 0);
    const ok = await amountRefund(order, 2500);
    assert.equal(ok.status, 201, JSON.stringify(brief(ok)));
    assert.deepEqual(outcomes.map((o) => [o.amount, o.pi]), [[2500, order.stripePaymentIntentId]], "only the undisputed payment is asked");
    assert.equal((await money(order)).refunded, 2500);
  });

  test("2c: a dispute still open on the edit link's payment intent is skipped too", async () => {
    const { order } = await twoPaymentOrder();
    const pi2 = (await w.t.pool.query("select stripe_object_id as pi from base.cm__payment_transactions where order_id = $1 and kind = 'sale' and stripe_object_id like 'pi_vout1_edit_%'", [order.id])).rows[0].pi as string;
    assert.equal((await deliver(w.app, w.shop.orgId, stripeEvent("charge.dispute.created", { id: `dp_mq7f11_open_${n}`, object: "dispute", amount: 2000, currency: "cad", reason: "fraudulent", status: "needs_response", payment_intent: pi2, charge: `ch_${pi2}`, created: 1765000000, evidence_details: { due_by: 1767000000, submission_count: 0 } }))).status, 200);
    script([]);
    assert.equal((await amountRefund(order, 2500)).status, 201);
    assert.deepEqual(outcomes.map((o) => o.pi), [order.stripePaymentIntentId]);
  });
});
