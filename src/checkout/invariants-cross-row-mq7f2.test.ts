// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// Cross-row rules for per-line tax and return credits (scripts/check-invariants-mq7f2.sql: db/0710 cm__refund_lines.tax_minor, db/0713
// cm__gov_requests.return_line_amounts). On a database without them every test skips itself and says why, so this file is green on m1/v1 and runs for
// real once mq7f2 lands (or when copied into a checkout of that lane). The orders and the return are real; the faulty refund rows are planted by SQL.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { editByRoute, editQuantity, failRefund, namedFor, ownRefundOf, payEdit, placeOrder, plantRefund, refundByAmount, refundByLines, returnOf, type Placed } from "./invariants-cross-row-test-support.ts";

const SQL = readFileSync(new URL("../../scripts/check-invariants-mq7f2.sql", import.meta.url), "utf8");
const PER_LINE_TAX = "refund_line_tax_within_line_tax";
const CREDITS = "line_money_incl_return_credits_within_line_value";
const GOODS_TAX = "refund_line_tax_within_order_goods_tax";
const AFTER_EDIT = "unit_refunded_after_an_edit_removed_it";

describe("Cross-row invariants for per-line tax and return credits", () => {
  let w: OrderWorld;
  let ready = false;
  before(async () => {
    w = await orderWorld("inv1l", { stockA: 100 });
    const { rows } = await w.t.pool.query("select (select count(*) from information_schema.columns where table_schema = 'base' and table_name = 'cm__refund_lines' and column_name = 'tax_minor')::int as a, (select count(*) from information_schema.columns where table_schema = 'base' and table_name = 'cm__gov_requests' and column_name = 'return_line_amounts')::int as b");
    ready = rows[0].a === 1 && rows[0].b === 1;
  });
  after(async () => { await w.done(); });

  const named = (rule: string, order: Placed) => namedFor(w, rule, order, SQL);
  const needs = (t: { skip(why?: string): void }) => { if (!ready) t.skip("needs db/0710 and db/0713 (lane mq7f2)"); return ready; };

  /** A and B taxed 260 and 130 in all 390, as Stripe's session lists them per line. */
  const taxed = async () => {
    const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], { tax: 390, lineTax: { [w.shop.A.id]: 260, [w.shop.B.id]: 130 } });
    assert.deepEqual(order.lines.map((l) => l.tax), [260n, 130n], "the default checkout path stores each line's tax");
    return order;
  };

  test("the new SQL runs on this schema and names nothing on a fresh taxed order", async (t) => {
    if (!needs(t)) return;
    const order = await taxed();
    assert.deepEqual(await named(PER_LINE_TAX, order), []);
    assert.deepEqual(await named(CREDITS, order), []);
  });

  test("faulty: tax reversed on a line above the line's own tax, though the order's tax is not passed", async (t) => {
    if (!needs(t)) return;
    const order = await taxed();
    const [a] = order.lines;
    await plantRefund(w, order, { tax: 261n, lines: [[a.id, 1, 100n, 261n]] });
    const [row] = await named(PER_LINE_TAX, order);
    assert.equal(row.detail, "line was taxed 260 (and 0 of the order's tax is on no line) but refund lines reversed 261 of it");
    assert.deepEqual(await namedFor(w, "tax_reversed_within_tax_collected", order), [], "the per-order rule cannot see it: 261 of 390");
  });

  test("faulty: two refunds that each stay within the line's tax and pass it together", async (t) => {
    if (!needs(t)) return;
    const order = await taxed();
    const [a] = order.lines;
    await plantRefund(w, order, { tax: 130n, lines: [[a.id, 1, 100n, 130n]] });
    assert.deepEqual(await named(PER_LINE_TAX, order), []);
    await plantRefund(w, order, { status: "pending", tax: 131n, lines: [[a.id, 1, 100n, 131n]] });
    assert.equal((await named(PER_LINE_TAX, order)).length, 1);
  });

  test("clean: each line's tax reversed exactly, and a failed refund that reversed it all", async (t) => {
    if (!needs(t)) return;
    const order = await taxed();
    const [a, b] = order.lines;
    await plantRefund(w, order, { tax: 130n, lines: [[a.id, 1, 100n, 130n]] });
    await plantRefund(w, order, { status: "pending", tax: 130n + 130n, lines: [[a.id, 1, 100n, 130n], [b.id, 1, 100n, 130n]] });
    await plantRefund(w, order, { status: "failed", tax: 260n, lines: [[a.id, 1, 100n, 260n]] });
    assert.deepEqual(await named(PER_LINE_TAX, order), []);
  });

  test("an order that carries its tax only at order level: a line with no tax may reverse the order's goods tax, and the order as a whole may not pass it", async (t) => {
    if (!needs(t)) return;
    // The shape src/orders/refund-lines.test.ts builds with `taxMinor` and no `itemTaxes`: 3 units of B, SAVE10, tax 100 of which 16 is on shipping. Its line has tax 0.
    // Stripe's session carries the 16 of tax on the shipping (shipping_cost.amount_tax), and the checkout stores it on the order: it is not written here.
    // Since PR #39 a sole line gets the order's goods tax at checkout (checkout/orders.ts singleLineTax); an order written before tax snapshots kept it at
    // order level with the line at 0, awaiting recovery (db/0727). That older line is recreated here.
    const order = await placeOrder(w, [{ variant: w.shop.B, quantity: 3 }], { codes: ["SAVE10"], tax: 100, shippingTax: 16 });
    const [line] = order.lines;
    // tax_minor is immutable once written (refuse_column_change), so the old row is recreated on one session with its triggers off.
    const planter = await w.t.pool.connect();
    try {
      await planter.query("set session_replication_role = replica");
      await planter.query("update base.cm__order_lines set tax_minor = 0, tax_recovery_state = 'pending' where org_id = $1 and id = $2", [w.shop.orgId, line.id]);
    } finally {
      await planter.query("set session_replication_role = origin");
      planter.release();
    }
    const { rows: [lineRow] } = await w.t.pool.query("select tax_minor from base.cm__order_lines where org_id = $1 and id = $2", [w.shop.orgId, line.id]);
    assert.equal(lineRow.tax_minor, "0", "no line carries the tax");
    const { rows: [stored] } = await w.t.pool.query("select tax_minor, shipping_minor, shipping_tax_minor from base.cm__orders where org_id = $1 and id = $2", [w.shop.orgId, order.id]);
    assert.deepEqual([stored.tax_minor, stored.shipping_minor, stored.shipping_tax_minor], ["100", "500", "16"], "the order has its tax, its shipping and the shipping's tax from the checkout");
    await plantRefund(w, order, { tax: 84n, lines: [[line.id, 3, 2700n, 84n]] });
    assert.deepEqual(await named(PER_LINE_TAX, order), [], "84 is the goods tax the order has and no line has");
    assert.deepEqual(await named(CREDITS, order), [], "2700 and its 84 of tax are the order's own, though the line's own worth is 2700");
    assert.deepEqual(await named(GOODS_TAX, order), []);
    await plantRefund(w, order, { status: "pending", tax: 1n, lines: [[line.id, 1, 1n, 1n]] });
    const [row] = await named(GOODS_TAX, order);
    assert.equal(row.detail, "order charged 84 tax on goods but refund lines reversed 85 and return refunds credited at least 0 of it");
  });

  test.skip("a unit that was exchanged is not also refunded: an exchange return pays by the exchange, so its received units count", async (t) => {
    if (!needs(t)) return;
    const EXCHANGED = "unit_exchanged_or_refunded_once";
    // 2 units of B; one unit comes back as an exchange for A and is received, the other is refunded straight from the order: 2 of 2 units, clean.
    const order = await placeOrder(w, [{ variant: w.shop.B, quantity: 2 }]);
    const [line] = order.lines;
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const asked: Json = (await w.ok("POST", `/orders/${order.number}/returns`, {
      returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "SIZE_TOO_SMALL" }], exchangeLineItems: [{ variantId: w.shop.A.gid, quantity: 1 }],
    }, 201)).return;
    assert.equal(asked.isExchange, true);
    const approved: Json = (await w.ok("POST", `/returns/${asked.id}/approve`, {})).return;
    await w.ok("POST", `/returns/${asked.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: approved.returnLineItems[0].id, quantity: 1 }] });
    assert.deepEqual(await named(EXCHANGED, order), []);
    await plantRefund(w, order, { lines: [[line.id, 1, 1000n]] });
    assert.deepEqual(await named(EXCHANGED, order), [], "one unit exchanged and one refunded");
    assert.deepEqual(await namedFor(w, "unit_refunded_or_returned_once", order), [], "the main rule counts only returns that were refunded");
    await plantRefund(w, order, { lines: [[line.id, 1, 1000n]] });
    const [row] = await named(EXCHANGED, order);
    assert.equal(row.detail, "2 sold (2 after edits), 1 received on exchange returns and 2 on refunds that are not a return's own");
  });

  test.skip("a unit that was exchanged and units added by an edit that raised the quantity: 1 exchanged and 2 refunded are the 3 paid for (twin: one more)", async (t) => {
    if (!needs(t)) return;
    const EXCHANGED = "unit_exchanged_or_refunded_once";
    const order = await placeOrder(w, [{ variant: w.shop.B, quantity: 1 }]);
    const [line] = order.lines;
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const asked: Json = (await w.ok("POST", `/orders/${order.number}/returns`, {
      returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "SIZE_TOO_SMALL" }], exchangeLineItems: [{ variantId: w.shop.A.gid, quantity: 1 }],
    }, 201)).return;
    const approved: Json = (await w.ok("POST", `/returns/${asked.id}/approve`, {})).return;
    await w.ok("POST", `/returns/${asked.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: approved.returnLineItems[0].id, quantity: 1 }] });
    await payEdit(w, (await editQuantity(w, order, line.id, 3)).orderEdit.id);
    await plantRefund(w, order, { lines: [[line.id, 2, 2000n]] });
    assert.deepEqual(await named(EXCHANGED, order), [], "1 exchanged and 2 refunded of the 3 the edit left");
    await plantRefund(w, order, { lines: [[line.id, 1, 1000n]] });
    const [row] = await named(EXCHANGED, order);
    assert.equal(row.detail, "1 sold (3 after edits), 1 received on exchange returns and 3 on refunds that are not a return's own");
  });

  /** A paid and shipped order of two units of B, taxed 260 (130 a unit), one unit returned and refunded through the real return routes. */
  async function returnedAndRefunded() {
    const order = await placeOrder(w, [{ variant: w.shop.B, quantity: 2 }], { tax: 260, lineTax: { [w.shop.B.id]: 260 } });
    const [line] = order.lines;
    assert.equal(line.tax, 260n);
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const asked: Json = (await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 1, returnReason: "SIZE_TOO_LARGE" }] }, 201)).return;
    const approved: Json = (await w.ok("POST", `/returns/${asked.id}/approve`, {})).return;
    await w.ok("POST", `/returns/${asked.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: approved.returnLineItems[0].id, quantity: 1 }] });
    await w.ok("POST", `/returns/${asked.id}/refund`, {}, 201);
    return { order, line, returnId: asked.id as string };
  }

  test("a return's refund assigns the credit it paid to its line (return_line_amounts) and the rule counts it once", async (t) => {
    if (!needs(t)) return;
    const { order, line, returnId } = await returnedAndRefunded();
    const { rows: [req] } = await w.t.pool.query("select status, return_line_amounts from base.cm__gov_requests where org_id = $1 and action = 'cm.payment.refund' and params ->> 'returnId' = $2", [w.shop.orgId, returnId]);
    assert.equal(req.status, "executed");
    assert.deepEqual(Object.keys(req.return_line_amounts), [line.id]);
    assert.equal(req.return_line_amounts[line.id], "1130", "a unit of B: 1000 and its 130 tax");
    assert.deepEqual(await named(CREDITS, order), [], "1130 of 2260");
    // The other unit paid back as a line refund, to the cent: 1130 + 1130 is exactly the line's 2260.
    await plantRefund(w, order, { tax: 130n, lines: [[line.id, 1, 1000n, 130n]] });
    assert.deepEqual(await named(CREDITS, order), []);
  });

  test("faulty: a line refund on top of a return's credit takes the line past its value", async (t) => {
    if (!needs(t)) return;
    const { order, line } = await returnedAndRefunded();
    await plantRefund(w, order, { tax: 130n, lines: [[line.id, 1, 1001n, 130n]] });
    const [row] = await named(CREDITS, order);
    assert.equal(row.detail, "line is worth 2260 with its tax (and 0 of the order's tax is on no line), line refunds took 1131 and return refunds credited 1130");
    // The same 1131 on a line nobody returned is within it: the credit is what makes it too much.
  });

  // A return's credit counts for what its refund rows paid.
  test("a return whose refund failed credited its line nothing, so the unit can be refunded straight from the order (twin: the same refund, not failed)", async (t) => {
    if (!needs(t)) return;
    const { order, line, returnId } = await returnedAndRefunded();
    const own = await ownRefundOf(w, returnId);
    // One unit of the line is 1130 with its tax: this refund takes the other unit, to the cent. 1130 credited + 1130 + 1 is over the line's 2260.
    await plantRefund(w, order, { tax: 130n, lines: [[line.id, 1, 1001n, 130n]] });
    assert.equal((await named(CREDITS, order)).length, 1, "the return's refund went through: 1130 + 1131 is over 2260");
    await failRefund(w, own.refundId);
    assert.deepEqual(await named(CREDITS, order), [], "the refund failed and gave its money back: the line has only its own refund lines");
  });

  test("a return refund that was paid in part credits the line what was paid (a credit of 1130 of which 565 was paid, with a line refund of 1695, fills the line's 2260 exactly)", async (t) => {
    if (!needs(t)) return;
    const { order, line, returnId } = await returnedAndRefunded();
    const own = await ownRefundOf(w, returnId);
    await w.t.pool.query("update base.cm__refunds set amount_minor = 565 where org_id = $1 and id = $2", [w.shop.orgId, own.refundId]);
    await plantRefund(w, order, { tax: 130n, lines: [[line.id, 1, 1565n, 130n]] });
    assert.deepEqual(await named(CREDITS, order), [], "565 + 1695 = 2260");
    await plantRefund(w, order, { tax: 0n, lines: [[line.id, 1, 1n, 0n]] });
    assert.equal((await named(CREDITS, order)).length, 1, "one cent more");
  });

  test("a return of 2 refunded through the route for one unit's amount, and the other unit refunded by lines: every rule is silent", async (t) => {
    if (!needs(t)) return;
    const order = await placeOrder(w, [{ variant: w.shop.B, quantity: 2 }], { tax: 260, lineTax: { [w.shop.B.id]: 260 } });
    const [line] = order.lines;
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    await returnOf(w, order, line.id, 2, { receive: 2, refund: 1130 });
    const { rows: [req] } = await w.t.pool.query("select params ->> 'amountMinor' as asked, return_line_amounts from base.cm__gov_requests where org_id = $1 and action = 'cm.payment.refund' and params ? 'returnId'", [w.shop.orgId]);
    assert.deepEqual([req.asked, Object.values(req.return_line_amounts)], ["1130", ["1130"]], "asked and credited are the one unit's 1130: the route's request is paid whole, so the credit counts whole");
    assert.equal((await refundByLines(w, order, [[line.id, 1]])).status, 201);
    for (const rule of [CREDITS, GOODS_TAX, PER_LINE_TAX, AFTER_EDIT]) assert.deepEqual(await named(rule, order), [], rule);
    assert.deepEqual(await namedFor(w, "unit_refunded_or_returned_once", order), []);
  });

  test("a return refunded through the route, then failed by Stripe, then the line refunded by lines through the route: every rule is silent", async (t) => {
    if (!needs(t)) return;
    const order = await placeOrder(w, [{ variant: w.shop.B, quantity: 2 }], { tax: 260, lineTax: { [w.shop.B.id]: 260 } });
    const [line] = order.lines;
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    const ret = await returnOf(w, order, line.id, 2, { receive: 2, refund: true });
    const own = await ownRefundOf(w, ret.id);
    await failRefund(w, own.refundId);
    assert.equal((await refundByLines(w, order, [[line.id, 2]])).status, 201, "the failed refund gave its money back, so the units can be refunded by lines");
    for (const rule of [CREDITS, GOODS_TAX, PER_LINE_TAX, AFTER_EDIT]) assert.deepEqual(await named(rule, order), [], rule);
    assert.deepEqual(await namedFor(w, "unit_refunded_or_returned_once", order), []);
  });

  // The order's goods tax is a bound on refund-line tax and return credits together.
  test("tax reversed on refund lines and tax credited to returned lines, together, stay within the order's goods tax", async (t) => {
    if (!needs(t)) return;
    const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], { tax: 390, lineTax: { [w.shop.A.id]: 260, [w.shop.B.id]: 130 } });
    const [a, b] = order.lines;
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    await returnOf(w, order, b.id, 1, { receive: 1, refund: true });
    assert.deepEqual(await named(GOODS_TAX, order), [], "B's 130 of tax was credited: 130 of 390");
    // 260 reversed on A's own line is within A's tax, and the return's 130 is within B's: each line is under its own tax, and together they are exactly the order's 390.
    await plantRefund(w, order, { tax: 260n, lines: [[a.id, 1, 1n, 260n]] });
    assert.deepEqual(await named(GOODS_TAX, order), []);
    assert.deepEqual(await named(PER_LINE_TAX, order), []);
    // One cent of tax more on B's line (130 credited and 1 reversed is under B's 130 + ... no: B's per-line rule does not count credits) puts the order over its 390.
    await plantRefund(w, order, { status: "pending", tax: 1n, lines: [[b.id, 1, 1n, 1n]] });
    assert.deepEqual(await named(PER_LINE_TAX, order), [], "the per-line rule sees 1 of B's 130");
    const [row] = await named(GOODS_TAX, order);
    assert.equal(row.detail, "order charged 390 tax on goods but refund lines reversed 261 and return refunds credited at least 130 of it");
  });

  // The bound of a line is the greatest of the units sold and the units an edit left it with, in every rule that has one. An edit that raised B 1 -> 3 and was paid
  // for makes three units returnable and refundable by line, and the money rules must read the line as worth them.
  describe("a line raised by an order edit is worth its new units (B1)", () => {
    const MONEY = [CREDITS, GOODS_TAX, PER_LINE_TAX, AFTER_EDIT, "unit_exchanged_or_refunded_once"];
    const silent = async (order: Placed) => {
      for (const rule of MONEY) assert.deepEqual(await named(rule, order), [], rule);
      for (const rule of ["refund_line_within_line_value", "unit_refunded_or_returned_once", "tax_reversed_within_tax_collected"]) assert.deepEqual(await namedFor(w, rule, order), [], rule);
    };

    test.skip("clean: raised B 1 -> 3, all three returned and refunded 3000 through the return's own refund (twin: a planted cent over)", async (t) => {
      if (!needs(t)) return;
      const order = await placeOrder(w, [{ variant: w.shop.B, quantity: 1 }]);
      const [line] = order.lines;
      await payEdit(w, (await editQuantity(w, order, line.id, 3)).orderEdit.id);
      await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
      await returnOf(w, order, line.id, 3, { receive: 3, refund: true });
      const { rows: [req] } = await w.t.pool.query("select params ->> 'amountMinor' as asked from base.cm__gov_requests where org_id = $1 and action = 'cm.payment.refund' and params ? 'returnId' order by created_at desc limit 1", [w.shop.orgId]);
      assert.equal(req.asked, "3000", "the route credited all three units");
      await silent(order);
      await plantRefund(w, order, { lines: [[line.id, 1, 1n, 0n]] });
      const [row] = await named(CREDITS, order);
      assert.equal(row.detail, "line is worth 3000 with its tax (and 0 of the order's tax is on no line), line refunds took 1 and return refunds credited 3000");
    });

    test.skip("clean: raised B 1 -> 3 and all three refunded by lines through the route (twin: a planted cent over)", async (t) => {
      if (!needs(t)) return;
      const order = await placeOrder(w, [{ variant: w.shop.B, quantity: 1 }]);
      const [line] = order.lines;
      await payEdit(w, (await editQuantity(w, order, line.id, 3)).orderEdit.id);
      assert.equal((await refundByLines(w, order, [[line.id, 3]])).status, 201);
      await silent(order);
      await plantRefund(w, order, { status: "pending", lines: [[line.id, 1, 1n, 0n]] });
      const [row] = await named(CREDITS, order);
      assert.match(row.detail, /line is worth 3000 with its tax .* line refunds took 3001 and return refunds credited 0/);
      assert.equal((await namedFor(w, "refund_line_within_line_value", order)).length, 1, "the main rule names the same cent");
    });

    test.skip("clean: a discounted line raised 2 -> 3 (SAVE10), all three returned and refunded, then the three refunded by lines of a second order", async (t) => {
      if (!needs(t)) return;
      const order = await placeOrder(w, [{ variant: w.shop.B, quantity: 2 }], { codes: ["SAVE10"] });
      const [line] = order.lines;
      await payEdit(w, (await editQuantity(w, order, line.id, 3)).orderEdit.id);
      await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
      await returnOf(w, order, line.id, 3, { receive: 3, refund: true });
      await silent(order);
      const second = await placeOrder(w, [{ variant: w.shop.B, quantity: 2 }], { codes: ["SAVE10"] });
      await payEdit(w, (await editQuantity(w, second, second.lines[0].id, 3)).orderEdit.id);
      assert.equal((await refundByLines(w, second, [[second.lines[0].id, 3]])).status, 201);
      await silent(second);
    });

    test.skip("clean: a taxed line raised 1 -> 3 by the older edit route (it keeps the tax as sold), returned and refunded", async (t) => {
      if (!needs(t)) return;
      const order = await placeOrder(w, [{ variant: w.shop.B, quantity: 1 }], { tax: 130, lineTax: { [w.shop.B.id]: 130 } });
      const [line] = order.lines;
      await payEdit(w, (await editByRoute(w, order, line.id, 3)).edit.id);
      await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
      await returnOf(w, order, line.id, 3, { receive: 3, refund: true });
      await silent(order);
    });
  });

  // A line refund of units an order edit had already taken off, after the edit's money went out.
  describe("unit_refunded_after_an_edit_removed_it", () => {
    /** A x1 (2000) and B x3 (1000) with the order's shipping of 500: 5500. An edit cuts B to 1 and offers 2000 back. */
    const cutB = async () => {
      const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 3 }]);
      const b = order.lines.find((l) => l.variantId === w.shop.B.id)!;
      const done = await editQuantity(w, order, b.id, 1);
      assert.deepEqual([done.balance.kind, done.balance.amountMinor], ["refundable", "2000"]);
      return { order, b };
    };

    test("faulty: the edit's 2000 refunded by amount, then a line refund of all 3 units (the review's A x1, B x3 order: 3000 paid for units that are 1)", async (t) => {
      if (!needs(t)) return;
      const { order, b } = await cutB();
      assert.equal((await refundByAmount(w, order, 2000)).status, 201);
      assert.deepEqual(await named(AFTER_EDIT, order), []);
      const lines = await refundByLines(w, order, [[b.id, 3]]);
      // A lane that counts the edited quantity refuses the refund by lines, so nothing but a row planted by SQL can show the fault there: the same refund as a writer without that check leaves it.
      if (lines.status !== 201) {
        assert.equal(lines.status, 409, JSON.stringify(lines.json));
        await plantRefund(w, order, { lines: [[b.id, 3, 3000n, 0n]] });
      }
      const [row] = await named(AFTER_EDIT, order);
      assert.match(row.detail, /an order edit gave back 2000, refunds written after it that name no line took 2000 of it, and refund lines written after it took \d+ more than the units left on the cut lines are worth/);
    });

    // A refund written before the edit that cut the line is not a refund of cut units. Goodwill-before-edit orders, through the routes, and the planted fault as their twin.
    test.skip("clean: two units refunded by lines and a goodwill 1500 by amount, and the edit cuts B 3 -> 1 after (every refund is before the cut)", async (t) => {
      if (!needs(t)) return;
      const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 3 }]);
      const b = order.lines.find((l) => l.variantId === w.shop.B.id)!;
      assert.equal((await refundByLines(w, order, [[b.id, 2]])).status, 201);
      assert.equal((await refundByAmount(w, order, 1500)).status, 201);
      await editQuantity(w, order, b.id, 1);
      assert.deepEqual(await named(AFTER_EDIT, order), []);
    });

    test.skip("clean: a goodwill 500 first, the edit cuts B 3 -> 1, the 2000 balance by amount, then the last B by lines", async (t) => {
      if (!needs(t)) return;
      const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 3 }]);
      const b = order.lines.find((l) => l.variantId === w.shop.B.id)!;
      assert.equal((await refundByAmount(w, order, 500)).status, 201);
      await editQuantity(w, order, b.id, 1);
      assert.equal((await refundByAmount(w, order, 1500)).status, 201);
      assert.equal((await refundByLines(w, order, [[b.id, 1]])).status, 201);
      assert.deepEqual(await named(AFTER_EDIT, order), []);
    });

    test("twin of both: the same refunds written after the edit are named (a goodwill 500 before it does not hide them)", async (t) => {
      if (!needs(t)) return;
      const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 3 }]);
      const b = order.lines.find((l) => l.variantId === w.shop.B.id)!;
      assert.equal((await refundByAmount(w, order, 500)).status, 201);
      await editQuantity(w, order, b.id, 1);
      assert.deepEqual(await named(AFTER_EDIT, order), []);
      assert.equal((await refundByAmount(w, order, 1500)).status, 201);
      await plantRefund(w, order, { lines: [[b.id, 3, 3000n, 0n]] });
      assert.equal((await named(AFTER_EDIT, order)).length, 1, "lines of all three units written after the cut, on top of the 1500 by amount");
    });

    // INV4 (VINV3 finding 3): the window opens at the first cut. An order cut twice gave back what both cuts were worth, so the refunds to set against that are all that came after the first.
    test("faulty (M1): B cut 3 -> 1 and 2000 refunded by amount, A cut 2 -> 1 and 2000 refunded by amount, then a line refund of all 3 B (the last cut alone would leave the gap)", async (t) => {
      if (!needs(t)) return;
      const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 3 }]);
      const a = order.lines.find((l) => l.variantId === w.shop.A.id)!;
      const b = order.lines.find((l) => l.variantId === w.shop.B.id)!;
      assert.equal((await editQuantity(w, order, b.id, 1)).balance.amountMinor, "2000");
      assert.equal((await refundByAmount(w, order, 2000)).status, 201);
      assert.equal((await editQuantity(w, order, a.id, 1)).balance.amountMinor, "2000");
      assert.equal((await refundByAmount(w, order, 2000)).status, 201);
      assert.deepEqual(await named(AFTER_EDIT, order), [], "both cuts refunded by amount: nothing is paid twice");
      const lines = await refundByLines(w, order, [[b.id, 3]]);
      if (lines.status !== 201) {
        assert.equal(lines.status, 409, JSON.stringify(lines.json));
        await plantRefund(w, order, { lines: [[b.id, 3, 3000n, 0n]] });
      }
      const [row] = await named(AFTER_EDIT, order);
      assert.equal(row.detail, "an order edit gave back 4000, refunds written after it that name no line took 4000 of it, and refund lines written after it took 2000 more than the units left on the cut lines are worth");
    });

    test.skip("clean (twin of M1): the same two cuts and two refunds by amount, then the line refund of the one B unit that is left", async (t) => {
      if (!needs(t)) return;
      const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 3 }]);
      const a = order.lines.find((l) => l.variantId === w.shop.A.id)!;
      const b = order.lines.find((l) => l.variantId === w.shop.B.id)!;
      await editQuantity(w, order, b.id, 1);
      assert.equal((await refundByAmount(w, order, 2000)).status, 201);
      await editQuantity(w, order, a.id, 1);
      assert.equal((await refundByAmount(w, order, 2000)).status, 201);
      assert.equal((await refundByLines(w, order, [[b.id, 1]])).status, 201);
      assert.deepEqual(await named(AFTER_EDIT, order), []);
    });

    test("clean (twin of M1): both cuts first, and their 4000 refunded in one refund by amount", async (t) => {
      if (!needs(t)) return;
      const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 3 }]);
      const a = order.lines.find((l) => l.variantId === w.shop.A.id)!;
      const b = order.lines.find((l) => l.variantId === w.shop.B.id)!;
      await editQuantity(w, order, b.id, 1);
      await editQuantity(w, order, a.id, 1);
      assert.equal((await refundByAmount(w, order, 4000)).status, 201);
      assert.deepEqual(await named(AFTER_EDIT, order), []);
    });

    test("clean (twin of M1): a goodwill 500 between the two cuts, and the rest of both balances (3500) refunded after the second cut", async (t) => {
      if (!needs(t)) return;
      const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 2 }, { variant: w.shop.B, quantity: 3 }]);
      const a = order.lines.find((l) => l.variantId === w.shop.A.id)!;
      const b = order.lines.find((l) => l.variantId === w.shop.B.id)!;
      await editQuantity(w, order, b.id, 1);
      assert.equal((await refundByAmount(w, order, 500)).status, 201);
      await editQuantity(w, order, a.id, 1);
      assert.equal((await refundByAmount(w, order, 3500)).status, 201);
      assert.deepEqual(await named(AFTER_EDIT, order), []);
    });

    test("the order is the order of the writes, not of the clocks: refunds that created_at makes a day older than the edit are still after it", async (t) => {
      if (!needs(t)) return;
      const { order, b } = await cutB();
      assert.equal((await refundByAmount(w, order, 2000)).status, 201);
      await plantRefund(w, order, { lines: [[b.id, 3, 3000n, 0n]] });
      assert.equal((await named(AFTER_EDIT, order)).length, 1);
      await w.t.pool.query("update base.cm__refunds set created_at = created_at - interval '1 day' where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
      assert.equal((await named(AFTER_EDIT, order)).length, 1, "created_at is not read");
    });

    test("clean: the edit's balance refunded by lines naming the two cut units (the edit and the refund pay them once)", async (t) => {
      if (!needs(t)) return;
      const { order, b } = await cutB();
      // A line refund of units an edit took off is refused (409): there is nothing to pay twice and nothing to name. A lane that lets it through (pays the units once) is named by no row.
      const lines = await refundByLines(w, order, [[b.id, 2]]);
      assert.ok([201, 409].includes(lines.status), JSON.stringify(lines.json));
      assert.deepEqual(await named(AFTER_EDIT, order), []);
    });

    test.skip("clean: units refunded by lines first, and the edit after (the edit then finds the balance settled)", async (t) => {
      if (!needs(t)) return;
      const order = await placeOrder(w, [{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 3 }]);
      const b = order.lines.find((l) => l.variantId === w.shop.B.id)!;
      assert.equal((await refundByLines(w, order, [[b.id, 2]])).status, 201);
      const done = await editQuantity(w, order, b.id, 1);
      assert.equal(done.balance.kind, "settled");
      assert.deepEqual(await named(AFTER_EDIT, order), []);
    });

    test.skip("clean: a goodwill refund by amount inside the edit's balance, and the line refund of the one unit that is left", async (t) => {
      if (!needs(t)) return;
      const { order, b } = await cutB();
      assert.equal((await refundByAmount(w, order, 500)).status, 201);
      assert.equal((await refundByLines(w, order, [[b.id, 1]])).status, 201);
      assert.deepEqual(await named(AFTER_EDIT, order), []);
    });

    test.skip("clean: an edit that raised the quantity (the customer paid for the extra units) is not a cut", async (t) => {
      if (!needs(t)) return;
      const order = await placeOrder(w, [{ variant: w.shop.B, quantity: 1 }]);
      const [line] = order.lines;
      await payEdit(w, (await editQuantity(w, order, line.id, 3)).orderEdit.id);
      await returnOf(w, order, line.id, 3, { receive: 3, refund: true });
      assert.deepEqual(await named(AFTER_EDIT, order), []);
      assert.deepEqual(await namedFor(w, "unit_refunded_or_returned_once", order), [], "the main rule: 3 units of the 3 paid for");
    });
  });
});
