// FENCE1: item refunds and returns only where their money rules are proven (orders/fence.ts). The rule table, the registry check, and every call site through the admin routes.
// Order: A x2 (20.00), B x4 (10.00), 5.00 shipping unless a test says otherwise.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { ACTIONS } from "../governance/actions.ts";
import { createKey } from "../governance/keys.ts";
import { FENCE_MESSAGES, fenceRule, MONEY_ACTION_FENCE, type FenceFacts } from "./fence.ts";
import { orderWorld, type Json, type OrderWorld } from "./test-support.ts";

const none: FenceFacts = { edited: false, exchanged: false, stripeSales: 1, liveItemRefund: false, liveReturn: false };

describe("the rule (pure)", () => {
  test("item refunds and returns need: no edit, no exchange, at most one Stripe payment", () => {
    for (const act of ["refund_items", "return"] as const) {
      assert.equal(fenceRule(act, none), null);
      assert.equal(fenceRule(act, { ...none, stripeSales: 0 }), null, "a gift card only order");
      for (const bad of [{ edited: true }, { exchanged: true }, { stripeSales: 2 }]) assert.equal(fenceRule(act, { ...none, ...bad }), FENCE_MESSAGES.unitsFenced, `${act} ${JSON.stringify(bad)}`);
      assert.equal(fenceRule(act, { ...none, liveItemRefund: true, liveReturn: true }), null, "a live refund does not fence another one");
    }
  });
  test("an edit needs: no live item refund, no return that was not declined", () => {
    assert.equal(fenceRule("edit", { ...none, edited: true, stripeSales: 3 }), null, "edits stack on edits");
    assert.equal(fenceRule("edit", { ...none, liveItemRefund: true }), FENCE_MESSAGES.editFenced);
    assert.equal(fenceRule("edit", { ...none, liveReturn: true }), FENCE_MESSAGES.editFenced);
  });
  test("an exchange is refused whatever the order has", () => {
    assert.equal(fenceRule("exchange", none), FENCE_MESSAGES.exchangeFenced);
  });
  test("the words say what to do instead", () => {
    assert.match(FENCE_MESSAGES.unitsFenced, /item refunds and returns are not available on edited or exchanged orders yet/i);
    assert.match(FENCE_MESSAGES.unitsFenced, /refund an amount/i);
  });
});

describe("the registry: a money action is fenced or exempt by name", () => {
  const money = Object.entries(ACTIONS).filter(([, a]) => a.movesMoney).map(([name]) => name);
  test("every governed action that moves money is in MONEY_ACTION_FENCE", () => {
    assert.ok(money.length >= 8, `the registry names ${money.length} money actions`);
    const missing = money.filter((name) => !(name in MONEY_ACTION_FENCE));
    assert.deepEqual(missing, [], `these money actions are neither fenced nor exempt: add each to MONEY_ACTION_FENCE in src/orders/fence.ts, fenced (and call fenceRefusal) or exempt (with a reason): ${missing.join(", ")}`);
  });
  test("no entry names an action that is not a money action", () => {
    const stale = Object.keys(MONEY_ACTION_FENCE).filter((name) => !money.includes(name));
    assert.deepEqual(stale, []);
  });
  test("a fenced action's file asks fenceRefusal; an exemption gives a reason", () => {
    for (const [name, entry] of Object.entries(MONEY_ACTION_FENCE)) {
      if ("fenced" in entry) {
        const source = readFileSync(new URL(`../../${entry.fenced}`, import.meta.url), "utf8");
        assert.match(source, /\bfenceRefusal\(/, `${name}: ${entry.fenced} does not call fenceRefusal`);
      } else {
        assert.ok(entry.exempt.trim().length >= 20, `${name}: say why it is exempt`);
      }
    }
  });
  test("a money action the table does not name is caught (the check itself fails)", () => {
    const withNew = [...money, "cm.new.pay_out"];
    assert.deepEqual(withNew.filter((name) => !(name in MONEY_ACTION_FENCE)), ["cm.new.pay_out"]);
  });
});

describe("the call sites, through the admin routes", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("fence1", { stockA: 100 }); });
  after(async () => { if (w) await w.done(); });

  const lineOf = async (order: Json, variantId: string) =>
    (await w.t.pool.query("select id from base.cm__order_lines where org_id = $1 and order_id = $2 and variant_id = $3 and added_by_edit_id is null", [w.shop.orgId, order.id, variantId])).rows[0].id as string;
  const money = async (order: Json) => (await w.t.pool.query("select captured_minor::int as captured, refunded_minor::int as refunded from base.cm__orders where id = $1", [order.id])).rows[0];
  const lineRefund = (order: Json, lineId: string, quantity: number) =>
    w.admin("POST", `/orders/${order.number}/refunds`, { refundLineItems: [{ lineItemId: lineId, quantity, restockType: "NO_RESTOCK" }] });
  const amountRefund = (order: Json, amountMinor: number) => w.admin("POST", `/orders/${order.number}/refunds`, { amountMinor, reason: "goodwill" });
  const returnOf = (order: Json, lineId: string, quantity: number) =>
    w.admin("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: lineId, quantity, returnReason: "OTHER" }] });
  const directEdit = (order: Json, lineId: string, quantity: number) =>
    w.admin("POST", `/orders/${order.number}/edits`, { by: "mike", changes: [{ op: "set_quantity", lineId, quantity }] });
  const begin = (order: Json) => w.admin("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" });
  const refusedAs = (r: { status: number; json: Json }, message: string) => {
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.equal(String(r.json.error ?? r.json.errors?.[0]?.message ?? JSON.stringify(r.json)).includes(message), true, `expected "${message}", got ${JSON.stringify(r.json)}`);
  };
  /** An order with one committed direct edit (B 4 -> 3). */
  async function editedOrder() {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 4 }]);
    const b = await lineOf(order, w.shop.B.id);
    assert.equal((await directEdit(order, b, 3)).status, 201);
    return { order, a: await lineOf(order, w.shop.A.id), b };
  }

  test("an edited order: item refund and return are refused with the plain message; a refund by amount is not; nothing is sent to Stripe for the refused ones", async () => {
    const { order, a, b } = await editedOrder();
    const before = w.stripe.refundCalls.length;
    refusedAs(await lineRefund(order, b, 1), FENCE_MESSAGES.unitsFenced);
    refusedAs(await returnOf(order, a, 1), FENCE_MESSAGES.unitsFenced);
    assert.equal(w.stripe.refundCalls.length, before);
    const suggest = await w.admin("POST", `/orders/${order.number}/refunds/suggest`, { refundLineItems: [{ lineItemId: b, quantity: 1, restockType: "NO_RESTOCK" }] });
    assert.equal(suggest.status, 409, "the preview says the same");
    assert.equal((await amountRefund(order, 700)).status, 201);
    assert.equal((await money(order)).refunded, 700);
  });

  test("an order with a return: direct and staged edits are refused at begin; a declined return frees the order", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 4 }]);
    const [a, b] = [await lineOf(order, w.shop.A.id), await lineOf(order, w.shop.B.id)];
    const made = await w.admin("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: a, quantity: 1, returnReason: "OTHER" }] });
    assert.equal(made.status, 201, JSON.stringify(made.json));
    refusedAs(await directEdit(order, b, 3), FENCE_MESSAGES.editFenced);
    refusedAs(await begin(order), FENCE_MESSAGES.editFenced);
    const declined = await w.admin("POST", `/returns/${made.json.return.id}/decline`, { declineReason: "OTHER" });
    assert.equal(declined.status, 200, JSON.stringify(declined.json));
    assert.equal((await directEdit(order, b, 3)).status, 201, "a declined return does not fence");
  });

  test("an order with an item refund: edits are refused; an amount refund does not fence", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 4 }]);
    const b = await lineOf(order, w.shop.B.id);
    assert.equal((await amountRefund(order, 500)).status, 201);
    assert.equal((await begin(order)).status, 201, "a goodwill refund leaves the order editable");
    assert.equal((await lineRefund(order, b, 1)).status, 201);
    refusedAs(await directEdit(order, b, 2), FENCE_MESSAGES.editFenced);
  });

  test("an open edit session whose order then gets an item refund cannot commit (checked again at commit)", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 4 }]);
    const [a, b] = [await lineOf(order, w.shop.A.id), await lineOf(order, w.shop.B.id)];
    const session = (await w.ok("POST", `/orders/${order.number}/edit-sessions`, { by: "owner" }, 201)).calculatedOrder as Json;
    await w.ok("PUT", `/edit-sessions/${session.id}/line-items/${b}/quantity`, { quantity: 3 });
    assert.equal((await lineRefund(order, a, 1)).status, 201, "no edit was committed: the refund is allowed");
    refusedAs(await w.admin("POST", `/edit-sessions/${session.id}/commit`, { by: "owner" }), FENCE_MESSAGES.editFenced);
    const rows = (await w.t.pool.query("select count(*)::int as n from base.cm__order_edits where order_id = $1", [order.id])).rows[0];
    assert.equal(rows.n, 0, "nothing was committed");
  });

  test("an exchange is refused when the return is asked", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 4 }]);
    const a = await lineOf(order, w.shop.A.id);
    const r = await w.admin("POST", `/orders/${order.number}/returns/create`, { returnLineItems: [{ lineItemId: a, quantity: 1, returnReason: "OTHER" }], exchangeLineItems: [{ variantId: w.shop.B.id, quantity: 1 }] });
    refusedAs(r, FENCE_MESSAGES.exchangeFenced);
  });

  test("a held item refund is checked again when it runs: an edit that came between stops it, and nothing reaches Stripe", async () => {
    const staff = await createKey(w.db, { orgId: w.shop.orgId, kind: "person", role: "staff", display: "Refunds" });
    const agent = await createKey(w.db, { orgId: w.shop.orgId, kind: "agent", display: "Assistant", onBehalfOf: staff.id });
    const order = await w.place([{ variant: w.shop.B, quantity: 6 }]);
    const b = await lineOf(order, w.shop.B.id);
    const path = `/orders/${order.number}/refunds`;
    const pending = await w.admin("POST", path, { refundLineItems: [{ lineItemId: b, quantity: 5, restockType: "NO_RESTOCK" }] }, agent.key);
    assert.equal(pending.status, 202, JSON.stringify(pending.json));
    assert.equal((await directEdit(order, b, 5)).status, 201, "no refund is live yet, so the edit goes through");
    const calls = w.stripe.refundCalls.length;
    const approved = await w.admin("POST", `/approvals/${pending.json.requestId}/approve`, {});
    assert.equal(approved.status, 200);
    assert.equal(approved.json.approval.status, "failed");
    assert.equal(approved.json.approval.outcome.code, "order_fenced");
    assert.equal(w.stripe.refundCalls.length, calls, "no tender was asked");
  });

  test("a refund by amount and then a return on an unedited order: the return still pays the unit's value, capped by what is left", async () => {
    const order = await w.place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 2 }]);
    const b = await lineOf(order, w.shop.B.id);
    assert.equal((await w.admin("POST", `/orders/${order.number}/fulfillments`, {})).status, 201);
    assert.equal((await amountRefund(order, 1000)).status, 201, "goodwill: B is kept");
    const made = await returnOf(order, b, 2);
    assert.equal(made.status, 201, JSON.stringify(made.json));
    const got = await w.ok("GET", `/returns/${made.json.return.id}`, undefined);
    const d = (got.return ?? got) as Json;
    await w.ok("POST", `/returns/${d.id}/receive`, { expectedVersion: d.version, returnLineItems: d.returnLineItems.map((l: Json) => ({ returnLineItemId: l.id, quantity: l.quantity })) });
    const back = await w.admin("POST", `/returns/${d.id}/refund`, {});
    assert.equal(back.status, 201, JSON.stringify(back.json));
    assert.equal(back.json.refund.amountMinor, 2000, "two B at 10.00: the goodwill 10.00 consumed no unit");
    const m = await money(order);
    assert.ok(m.refunded <= m.captured, `refunded ${m.refunded} is within captured ${m.captured}`);
    assert.deepEqual(await w.violations(), []);
  });

  test("a goodwill refund on an edited order passes the invariants (the rule says what went back by unit, not by amount)", async () => {
    const { order } = await editedOrder();
    assert.equal((await amountRefund(order, 2500)).status, 201);
    assert.deepEqual(await w.violations(), []);
  });
});
