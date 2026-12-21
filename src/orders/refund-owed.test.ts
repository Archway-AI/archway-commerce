// A refund never reads as money the customer owes (OWEDFIX1; measured by GOODWILLOWED1, walks W1-W4). The balance an order edit leaves is the
// current total less what the customer paid, and a refund the shop gives without an edit to settle lowers both sides: it is not a debt. A refund
// written after an edit that lowered the total still settles that edit's credit. Real routes, Postgres and fake Stripe. Each refusal is checked
// against the money: no new sale, the same captured amount, no new Stripe session.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { payEdit } from "../checkout/invariants-cross-row-test-support.ts";
import { deliver, stripeEvent } from "../checkout/test-support.ts";
import { ADMIN_TOKEN, orderWorld } from "./test-support.ts";
import type { Json, OrderWorld } from "./test-support.ts";

describe("a refund never reads as money owed", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("owedfix", { stockA: 50 }); });
  after(async () => { await w.done(); });

  type Order = { id: string; number: number };
  /** One A (2000), one B (1000) and shipping (500): 3500, paid in one Stripe sale. */
  const placed = async (): Promise<Order> => w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }]);
  const view = async (o: Order) => (await w.ok("GET", `/orders/${o.number}`, undefined)).order as Json;
  const lineOf = async (o: Order, variantId: string) => (await w.t.pool.query("select id from base.cm__order_lines where order_id = $1 and variant_id = $2 order by id limit 1", [o.id, variantId])).rows[0].id as string;
  const refund = async (o: Order, body: Json) => {
    const res = await w.app.request(`/admin/v1/orgs/${w.shop.orgId}/orders/${o.id}/refunds`, {
      method: "POST", headers: { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json", "idempotency-key": crypto.randomUUID() }, body: JSON.stringify({ reason: "owedfix", ...body }),
    });
    const json = await res.json() as Json;
    assert.equal(res.status, 201, JSON.stringify(json));
    return json;
  };
  /** The money that moved: succeeded sales, what the order captured and refunded, and every Stripe Checkout session made. */
  const money = async (o: Order) => {
    const { rows: [m] } = await w.t.pool.query(
      `select (select count(*)::int from base.cm__payment_transactions where order_id = o.id and kind = 'sale' and status = 'succeeded') as sales, o.captured_minor::text as captured, o.refunded_minor::text as refunded
       from base.cm__orders o where o.id = $1`, [o.id]);
    return { ...m, sessions: w.stripe.sessions.size } as { sales: number; captured: string; refunded: string; sessions: number };
  };
  /** What the order says is owed, and what an edit could refund, from the order read the admin page uses. The total is never negative. */
  const balance = async (o: Order) => {
    const v = await view(o);
    assert.ok(BigInt(v.currentTotalMinor) >= 0n, `current total ${v.currentTotalMinor}`);
    return { owed: v.amountOwedMinor as string, refundable: v.amountRefundableByEditMinor as string };
  };
  /** The edit screen's preview of an empty edit: the balance the order has now. */
  const preview = async (o: Order) => {
    const s = (await w.ok("POST", `/orders/${o.number}/edit-sessions`, { by: "ann" }, 201)).calculatedOrder as Json;
    await w.ok("POST", `/edit-sessions/${s.id}/discard`, {});
    return s.balance as Json;
  };
  const commit = async (o: Order, stage: (sessionId: string) => Promise<unknown>) => {
    const s = (await w.ok("POST", `/orders/${o.number}/edit-sessions`, { by: "ann" }, 201)).calculatedOrder as Json;
    await stage(s.id);
    const done = await w.ok("POST", `/edit-sessions/${s.id}/commit`, {}, 201);
    return { editId: done.orderEdit.id as string, balance: done.balance as Json };
  };
  const freeLine = (sessionId: string) => w.ok("POST", `/edit-sessions/${sessionId}/custom-items`, { title: "Gift note", price: { amount: "0.00", currencyCode: "CAD" }, quantity: 1, requiresShipping: false }, 201);
  /**
   * Every way to collect from the order is refused, and no money moves: mark the order paid, and (with an edit) its payment link and mark-paid. With no edit the edit
   * routes are tried with the order's id, as GOODWILLOWED1 did.
   */
  const collectionRefused = async (o: Order, editId?: string) => {
    const before = await money(o);
    const target = editId ?? o.id;
    const tries = [
      await w.admin("POST", `/orders/${o.number}/mark-as-paid`, { id: o.id }),
      await w.admin("POST", `/order-edits/${target}/payment-link`, {}),
      await w.admin("POST", `/order-edits/${target}/mark-paid`, { by: "ann" }),
    ];
    for (const t of tries) assert.ok(t.status === 404 || t.status === 409, `${t.status} ${JSON.stringify(t.json)}`);
    if (editId) for (const t of tries.slice(1)) assert.equal(t.status, 409, JSON.stringify(t.json));
    assert.deepEqual(await money(o), before);
  };

  test("W1: a refund of 201 by amount on a paid order, no edit: nothing is owed and nothing can be collected", async () => {
    const o = await placed();
    await refund(o, { amountMinor: 201 });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    assert.deepEqual(await preview(o), { kind: "settled", amountMinor: "0" });
    await collectionRefused(o);
    const m = await money(o);
    assert.deepEqual([m.sales, m.captured, m.refunded], [1, "3500", "201"]);
    assert.deepEqual(await w.violations(), []);
  });

  test("W2: the same refund, then an order note saved and a staff-note-only commit refused: still nothing owed", async () => {
    const o = await placed();
    await refund(o, { amountMinor: 201 });
    await w.ok("PATCH", `/orders/${o.number}`, { note: "called the customer" });
    const s = (await w.ok("POST", `/orders/${o.number}/edit-sessions`, { by: "ann" }, 201)).calculatedOrder as Json;
    const before = await money(o);
    assert.equal((await w.admin("POST", `/edit-sessions/${s.id}/commit`, { staffNote: "only a note" })).status, 400);
    assert.deepEqual(await money(o), before);
    await w.ok("POST", `/edit-sessions/${s.id}/discard`, {});
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    await collectionRefused(o);
    assert.deepEqual(await w.violations(), []);
  });

  test("W3: the same refund, then a free line committed: the edit is priced at 0 owed and its link and mark-paid are refused", async () => {
    const o = await placed();
    await refund(o, { amountMinor: 201 });
    const { editId, balance: left } = await commit(o, freeLine);
    assert.deepEqual(left, { kind: "settled", amountMinor: "0" });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    assert.deepEqual(await preview(o), { kind: "settled", amountMinor: "0" });
    await collectionRefused(o, editId);
    const m = await money(o);
    assert.deepEqual([m.sales, m.captured, m.refunded], [1, "3500", "201"]);
    assert.deepEqual(await w.violations(), []);
  });

  test("W4: one unit of a line refunded by item, no edit: nothing owed, the fence still refuses an edit, nothing can be collected", async () => {
    const o = await placed();
    await refund(o, { refundLineItems: [{ lineItemId: await lineOf(o, w.shop.B.id), quantity: 1, restockType: "NO_RESTOCK" }] });
    const m = await money(o);
    assert.deepEqual([m.sales, m.captured, m.refunded], [1, "3500", "1000"]);
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    const fenced = await w.admin("POST", `/orders/${o.number}/edit-sessions`, { by: "ann" });
    assert.equal(fenced.status, 409, JSON.stringify(fenced.json));
    assert.deepEqual(await money(o), m);
    await collectionRefused(o);
    assert.deepEqual(await w.violations(), []);
  });

  test("an edit that lowers the total leaves it refundable, and its refund settles it to 0", async () => {
    const o = await placed();
    const { editId, balance: left } = await commit(o, async (s) => w.ok("PUT", `/edit-sessions/${s}/line-items/${await lineOf(o, w.shop.B.id)}/quantity`, { quantity: 0, restock: true }));
    assert.deepEqual(left, { kind: "refundable", amountMinor: "1000" });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "1000" });
    await refund(o, { amountMinor: 1000 });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    assert.deepEqual(await preview(o), { kind: "settled", amountMinor: "0" });
    await collectionRefused(o, editId);
    const m = await money(o);
    assert.deepEqual([m.sales, m.captured, m.refunded], [1, "3500", "1000"]);
    assert.deepEqual(await w.violations(), []);
  });

  test("an edit cuts a 1000 line, then a 500 shipping-only refund: 1000 is still refundable (current total 2000 against 3000 net paid)", async () => {
    const o = await placed();
    const { balance: left } = await commit(o, async (s) => w.ok("PUT", `/edit-sessions/${s}/line-items/${await lineOf(o, w.shop.B.id)}/quantity`, { quantity: 0, restock: true }));
    assert.deepEqual(left, { kind: "refundable", amountMinor: "1000" });
    await refund(o, { shipping: { fullRefund: true } });
    const v = await view(o);
    assert.equal(v.currentTotalMinor, "2000");
    assert.deepEqual(await balance(o), { owed: "0", refundable: "1000" });
    assert.deepEqual(await preview(o), { kind: "refundable", amountMinor: "1000" });
    await refund(o, { amountMinor: 1000 });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    const m = await money(o);
    assert.deepEqual([m.sales, m.captured, m.refunded], [1, "3500", "1500"]);
    assert.deepEqual(await w.violations(), []);
  });

  test("an edit that raises the total after a goodwill refund owes exactly the raise; paying it settles the order", async () => {
    const o = await placed();
    await refund(o, { amountMinor: 300 });
    const { editId, balance: left } = await commit(o, (s) => w.ok("POST", `/edit-sessions/${s}/variants`, { variantId: w.shop.A.id, quantity: 1, allowDuplicates: true }, 201));
    assert.deepEqual(left, { kind: "owed", amountMinor: "2000" });
    assert.deepEqual(await balance(o), { owed: "2000", refundable: "0" });
    await payEdit(w, editId);
    const m = await money(o);
    assert.deepEqual([m.sales, m.captured, m.refunded], [2, "5500", "300"]);
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    await collectionRefused(o, editId);
    assert.deepEqual(await w.violations(), []);
  });

  test("a partial refund then a full refund: nothing owed after either, nothing can be collected", async () => {
    const o = await placed();
    await refund(o, { amountMinor: 700 });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    await collectionRefused(o);
    await refund(o, { amountMinor: 2800 });
    const v = await view(o);
    assert.equal(v.financialStatus, "refunded");
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    await collectionRefused(o);
    const m = await money(o);
    assert.deepEqual([m.sales, m.captured, m.refunded], [1, "3500", "3500"]);
    assert.deepEqual(await w.violations(), []);
  });

  test("a cancelled order owes nothing and nothing can be collected", async () => {
    const o = await placed();
    await w.ok("POST", `/orders/${o.id}/cancel`, { reason: "customer", restock: true, by: "ann" });
    const v = await view(o);
    assert.equal(v.status, "cancelled");
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    await collectionRefused(o);
    assert.deepEqual(await w.violations(), []);
  });

  test("a goodwill refund then an edit that cuts a line: the shop may refund the cut, never more than the customer has net paid", async () => {
    const o = await placed();
    await refund(o, { amountMinor: 2500 });
    const { balance: left } = await commit(o, async (s) => w.ok("PUT", `/edit-sessions/${s}/line-items/${await lineOf(o, w.shop.A.id)}/quantity`, { quantity: 0, restock: true }));
    // Net paid is 1000 (3500 less 2500). The cut is worth 2000, so all 1000 may go back and no more.
    assert.deepEqual(left, { kind: "refundable", amountMinor: "1000" });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "1000" });
    await refund(o, { amountMinor: 1000 });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    const m = await money(o);
    assert.deepEqual([m.sales, m.captured, m.refunded], [1, "3500", "3500"]);
    assert.deepEqual(await w.violations(), []);
  });

  test("refunded in full by amount, all merchandise cut, a new item added: the new item is owed, priced on its link and settled by mark-as-paid (OWEDFIX2 P1)", async () => {
    const o = await w.place([{ variant: w.shop.B, quantity: 1 }]);
    await refund(o, { amountMinor: 1500 });
    // The refund settled nothing, so the customer has net paid 0: cutting B leaves no credit, and none is carried into the next edit.
    const cut = await commit(o, async (s) => w.ok("PUT", `/edit-sessions/${s}/line-items/${await lineOf(o, w.shop.B.id)}/quantity`, { quantity: 0, restock: true }));
    assert.deepEqual(cut.balance, { kind: "settled", amountMinor: "0" });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    const s = (await w.ok("POST", `/orders/${o.number}/edit-sessions`, { by: "ann" }, 201)).calculatedOrder as Json;
    const staged = (await w.ok("POST", `/edit-sessions/${s.id}/variants`, { variantId: w.shop.A.id, quantity: 1 }, 201)).calculatedOrder as Json;
    assert.deepEqual(staged.balance, { kind: "owed", amountMinor: "2000" }, "the quote");
    const done = await w.ok("POST", `/edit-sessions/${s.id}/commit`, {}, 201);
    assert.deepEqual(done.balance, { kind: "owed", amountMinor: "2000" }, "the committed shape");
    assert.deepEqual(await balance(o), { owed: "2000", refundable: "0" });
    const editId = done.orderEdit.id as string;
    assert.equal((await w.admin("POST", `/order-edits/${editId}/payment-link`, {})).status, 201);
    const [, session] = [...w.stripe.sessions.entries()].find(([, x]) => (x as unknown as { params: { metadata?: Record<string, string> } }).params.metadata?.order_edit_id === editId)!;
    assert.equal((session as unknown as { params: { line_items: { price_data: { unit_amount: number } }[] } }).params.line_items[0].price_data.unit_amount, 2000, "the link's price");
    await w.ok("POST", `/order-edits/${editId}/mark-paid`, { by: "ann at the counter" });
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    const m = await money(o);
    assert.deepEqual([m.sales, m.captured, m.refunded], [2, "3500", "1500"]);
    await collectionRefused(o, editId);
    assert.deepEqual(await w.violations(), []);
  });

  test("a cut written before the fence, that took units a refund by item had paid back: settled while the refund stands, refundable once it fails", async () => {
    const o = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 4 }]);
    const b = await lineOf(o, w.shop.B.id);
    await refund(o, { refundLineItems: [{ lineItemId: b, quantity: 2, restockType: "NO_RESTOCK" }] });
    // The fence now refuses an edit here, so the cut is written as the edit paths wrote it before (paid-units.ts absorbCuts): it names the refund it stood on.
    const { rows: [r] } = await w.t.pool.query("select id from base.cm__refunds where order_id = $1", [o.id]);
    const changes = [{ op: "set_quantity", lineId: b, variantId: w.shop.B.id, title: "Large", fromQuantity: 4, toQuantity: 2, unitPriceMinor: "1000", absorbed: [{ refundId: r.id, units: 2, unitMinor: "1000" }] }];
    await w.t.pool.query("insert into base.cm__order_edits (org_id, id, order_id, actor, changes, price_difference_minor) values ($1, gen_random_uuid(), $2, 'legacy', $3, -2000)", [w.shop.orgId, o.id, JSON.stringify(changes)]);
    await w.t.pool.query("update base.cm__order_lines set edited_quantity = 2 where id = $1", [b]);
    assert.deepEqual(await balance(o), { owed: "0", refundable: "0" });
    // Stripe fails the refund: the customer got nothing back, so the cut's 2000 is the shop's to refund.
    const call = w.stripe.refundCalls.at(-1)!;
    const failed = stripeEvent("refund.failed", { id: call.id, object: "refund", amount: Number(call.params.amount), currency: "cad", status: "failed", payment_intent: call.params.payment_intent, metadata: call.params.metadata ?? {} });
    assert.equal((await deliver(w.app, w.shop.orgId, failed)).status, 200);
    assert.deepEqual(await balance(o), { owed: "0", refundable: "2000" });
    const m = await money(o);
    assert.deepEqual([m.sales, m.captured, m.refunded], [1, "6500", "0"]);
  });
});
