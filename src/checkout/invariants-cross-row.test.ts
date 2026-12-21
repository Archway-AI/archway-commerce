// FENCE1: a test marked skip sets up an exchange, or an item refund or return on an edited order (or an edit after one), which orders/fence.ts now refuses (409).
// They stay for the ledger lanes (B3 edits, B4 exchanges), which lift the fence. The refusals are tested in src/orders/fence.test.ts and fence-sequences.test.ts.
// The three cross-row money rules of scripts/check-invariants.sql (refund_line_within_line_value, tax_reversed_within_tax_collected,
// unit_refunded_or_returned_once). The 8 Dec engine review inserted one order with three such faults by SQL and the script returned no row.
// Each rule gets a faulty order (the rule names it) and a clean order (it does not), both placed through the real checkout, as the review's faults were:
//   - refund_line_within_line_value: a refund line over the line's value (named lines skipped the cap, FABLE-TAXCALC5 / VTAXCALC5), or two parts that only pass it together.
//   - tax_reversed_within_tax_collected: two refunds that each stay under the order's tax but reverse more together (VTAXCALC5: lines capped one by one, never the sum).
//   - unit_refunded_or_returned_once: a returned unit refunded again as a line refund, while a return's own refund is not counted twice.
// The rows are planted by SQL because no write path of m1/v1 fills cm__refund_lines or cm__refunds.tax_minor (the rules are dormant on an m1/v1 database until one does);
// the order, its return and the return's refund are real. Rules are asserted by name: a planted refund also trips older rules (a refund row with no transaction, for one).
import assert from "node:assert/strict";
import { randomUUIDv7 } from "node:crypto";
import { after, before, describe, test } from "node:test";
import { sql } from "drizzle-orm";
import { codeHash, issueGiftCard } from "../giftcards/store.ts";
import { withTx } from "../db/client.ts";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { checkInvariants } from "./invariants.ts";
import { editQuantity, failRefund, ownRefundOf, payEdit, placeOrder, plantRefund, returnOf as returnThroughRoutes, violationsFor, type Placed } from "./invariants-cross-row-test-support.ts";

const RULES = ["refund_line_within_line_value", "tax_reversed_within_tax_collected", "unit_refunded_or_returned_once"] as const;
type Rule = (typeof RULES)[number];

describe("Cross-row money invariants", () => {
  let w: OrderWorld;
  before(async () => { w = await orderWorld("inv1"); });
  after(async () => { await w.done(); });

  const place = (lines: Parameters<typeof placeOrder>[1], o: Parameters<typeof placeOrder>[2] = {}) => placeOrder(w, lines, o);
  const refund = (order: Placed, o: Parameters<typeof plantRefund>[2]) => plantRefund(w, order, o);
  const check = () => w.db.transaction(async (tx) => {
    await tx.execute(sql`set local jit = off`);
    return checkInvariants({ query: (text) => tx.execute(sql.raw(text)) });
  }, { accessMode: "read only" });
  const found = async (rule: Rule, order: Placed) => violationsFor(await check(), rule, order);
  const clean = async (rule: Rule, order: Placed) => assert.deepEqual(await found(rule, order), [], `${rule} must not name #${order.number}`);
  const flagged = async (rule: Rule, order: Placed) => {
    const rows = await found(rule, order);
    assert.ok(rows.length > 0, `${rule} must name #${order.number}`);
    return rows;
  };

  test("a freshly placed order, taxed and discounted, breaks none of the three rules", async () => {
    const order = await place([{ variant: w.shop.B, quantity: 3 }], { codes: ["SAVE10"], tax: 390 });
    assert.equal(order.taxMinor, 390n);
    for (const rule of RULES) await clean(rule, order);
    const all = (await check()).filter((v) => RULES.includes(v.invariant as Rule));
    assert.deepEqual(all, [], "no rule names any order of the world");
  });

  describe("refund_line_within_line_value", () => {
    // B x 3 at 10.00 with SAVE10: the line is sold for 3000 less a 300 discount, so it is worth 2700.
    const discounted = async () => {
      const order = await place([{ variant: w.shop.B, quantity: 3 }], { codes: ["SAVE10"] });
      const [line] = order.lines;
      assert.deepEqual([line.quantity, line.unit, line.discount], [3, 1000n, 300n]);
      return { order, line };
    };

    test("faulty: one refund line a cent over the line's value net of its discount", async () => {
      const { order, line } = await discounted();
      await refund(order, { lines: [[line.id, 3, 2701n]] });
      const [row] = await flagged("refund_line_within_line_value", order);
      assert.equal(row.ref, `#${order.number} line ${line.id}`);
      assert.match(row.detail, /line is worth 2700 \(3 x 1000 less discount 300\) but refunds assigned it 2701/);
    });

    test("faulty: two refunds that are each within the line and pass it together (a pending one counts)", async () => {
      const { order, line } = await discounted();
      await refund(order, { status: "succeeded", lines: [[line.id, 2, 1500n]] });
      await clean("refund_line_within_line_value", order);
      await refund(order, { status: "pending", lines: [[line.id, 1, 1201n]] });
      const [row] = await flagged("refund_line_within_line_value", order);
      assert.match(row.detail, /refunds assigned it 2701/);
    });

    test("clean: refunds that add up to the line's net value exactly, and a failed refund that gave its money back", async () => {
      const { order, line } = await discounted();
      await refund(order, { status: "succeeded", lines: [[line.id, 1, 900n]] });
      await refund(order, { status: "pending", lines: [[line.id, 2, 1800n]] });
      await refund(order, { status: "failed", lines: [[line.id, 3, 2700n]] });
      await clean("refund_line_within_line_value", order);
    });

    test("faulty: refunds of the undiscounted gross value (the net one is the limit)", async () => {
      const { order, line } = await discounted();
      await refund(order, { lines: [[line.id, 3, 3000n]] });
      await flagged("refund_line_within_line_value", order);
    });

    // INV3 (FABLE-INV2 B1, lesson 43): an edit that raised the quantity and was paid for makes the line worth its new units, as the unit rule already reads it.
    test("clean: an edit raised B 1 -> 3, and all 3 units refunded by lines (twin: a cent over the three units)", async () => {
      const order = await place([{ variant: w.shop.B, quantity: 1 }]);
      const [line] = order.lines;
      await payEdit(w, (await editQuantity(w, order, line.id, 3)).orderEdit.id);
      await refund(order, { lines: [[line.id, 3, 3000n]] });
      await clean("refund_line_within_line_value", order);
      await refund(order, { status: "pending", lines: [[line.id, 1, 1n]] });
      const [row] = await flagged("refund_line_within_line_value", order);
      assert.match(row.detail, /line is worth 3000 \(3 x 1000 less discount 0\) but refunds assigned it 3001/);
    });

    test("clean: a discounted line raised 2 -> 3 is worth its three units at the scaled discount, and not a cent more (twin: a cent over)", async () => {
      const order = await place([{ variant: w.shop.B, quantity: 2 }], { codes: ["SAVE10"] });
      const [line] = order.lines;
      assert.deepEqual([line.quantity, line.discount], [2, 200n]);
      await editQuantity(w, order, line.id, 3);
      await refund(order, { lines: [[line.id, 3, 2700n]] });
      await clean("refund_line_within_line_value", order);
      await refund(order, { status: "pending", lines: [[line.id, 1, 1n]] });
      const [row] = await flagged("refund_line_within_line_value", order);
      assert.match(row.detail, /line is worth 2700 \(3 x 1000 less discount 300\) but refunds assigned it 2701/);
    });

    test.skip("clean: refunds made before an edit cut the line stay within what it was sold for (a cut does not lower the bound)", async () => {
      const order = await place([{ variant: w.shop.B, quantity: 3 }]);
      const [line] = order.lines;
      await refund(order, { lines: [[line.id, 3, 3000n]] });
      await editQuantity(w, order, line.id, 1);
      await clean("refund_line_within_line_value", order);
    });
  });

  describe("tax_reversed_within_tax_collected", () => {
    // Two lines taxed 390 in all, as VTAXCALC5's order (two lines at 390 against an order tax of 390).
    const taxed = async () => {
      const order = await place([{ variant: w.shop.A, quantity: 1 }, { variant: w.shop.B, quantity: 1 }], { tax: 390 });
      assert.equal(order.taxMinor, 390n);
      return order;
    };

    test("faulty: reversals that are each under the order's tax and pass it together", async () => {
      const order = await taxed();
      await refund(order, { amount: 1000n, tax: 200n });
      await clean("tax_reversed_within_tax_collected", order);
      await refund(order, { status: "pending", amount: 1000n, tax: 191n });
      const [row] = await flagged("tax_reversed_within_tax_collected", order);
      assert.equal(row.ref, `#${order.number}`);
      assert.equal(row.detail, "refunds reversed 391 of tax but the order collected 390");
    });

    test("faulty: one reversal over the order's tax", async () => {
      const order = await taxed();
      await refund(order, { amount: 3000n, tax: 1390n });
      await flagged("tax_reversed_within_tax_collected", order);
    });

    test("clean: reversals that add up to the tax collected exactly, and a failed refund that reversed it all", async () => {
      const order = await taxed();
      await refund(order, { amount: 1000n, tax: 200n });
      await refund(order, { status: "pending", amount: 1000n, tax: 190n });
      await refund(order, { status: "failed", amount: 1000n, tax: 390n });
      await clean("tax_reversed_within_tax_collected", order);
    });

    test("clean: an untaxed order with refunds that reverse no tax", async () => {
      const order = await place([{ variant: w.shop.B, quantity: 1 }]);
      await refund(order, { amount: 500n });
      await clean("tax_reversed_within_tax_collected", order);
    });
  });

  describe("unit_refunded_or_returned_once", () => {
    /** A return of `units` of the line through the real routes; received (all of them, or the number given), and refunded through the return's own refund when asked (all of it, or an amount). */
    const returnOf = (order: Placed, lineId: string, units: number, o: { receive?: number; refund?: boolean | number; decline?: boolean } = {}) => returnThroughRoutes(w, order, lineId, units, o);
    const twoUnits = async () => {
      const order = await place([{ variant: w.shop.B, quantity: 2 }]);
      const [line] = order.lines;
      assert.equal(line.quantity, 2);
      return { order, line };
    };
    const ownRefund = (returnId: string) => ownRefundOf(w, returnId);

    test("faulty: a unit that came back on a refunded return and is refunded again as a line refund", async () => {
      const { order, line } = await twoUnits();
      await returnOf(order, line.id, 1, { receive: 1, refund: true });
      await clean("unit_refunded_or_returned_once", order);
      await refund(order, { lines: [[line.id, 2, 2000n]] });
      const [row] = await flagged("unit_refunded_or_returned_once", order);
      assert.equal(row.ref, `#${order.number} line ${line.id}`);
      assert.equal(row.detail, "2 sold (2 after edits), 1 received on returns that were paid back and 2 on refunds that are not a return's own");
    });

    test("faulty: a line refund of a unit first, then a return of both units and the return's refund (m1/v1's routes let the return through; a lane that checks refund lines refuses the return and this test then ends at that refusal)", async () => {
      const { order, line } = await twoUnits();
      await refund(order, { status: "pending", lines: [[line.id, 1, 500n]] });
      const asked = await w.admin("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: line.id, quantity: 2, returnReason: "SIZE_TOO_LARGE" }] });
      if (asked.status === 409) { assert.match(JSON.stringify(asked.json), /can still be returned after refunds/); return; }
      assert.equal(asked.status, 201, JSON.stringify(asked.json));
      const ret: Json = asked.json.return;
      const approved: Json = (await w.ok("POST", `/returns/${ret.id}/approve`, {})).return;
      await w.ok("POST", `/returns/${ret.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: approved.returnLineItems[0].id, quantity: 2 }] });
      await w.ok("POST", `/returns/${ret.id}/refund`, {}, 201);
      const [row] = await flagged("unit_refunded_or_returned_once", order);
      assert.equal(row.detail, "2 sold (2 after edits), 2 received on returns that were paid back and 1 on refunds that are not a return's own");
    });

    test("clean: a return's own refund names its unit and is not counted a second time (the naive count of 3 units is over the 2 sold)", async () => {
      const { order, line } = await twoUnits();
      const ret = await returnOf(order, line.id, 1, { receive: 1, refund: true });
      const own = await ownRefund(ret.id);
      // A writer of line refunds that also named the return's unit on the return's own refund, and a direct refund of the other unit.
      await w.t.pool.query("insert into base.cm__refund_lines (org_id, refund_id, order_id, order_line_id, quantity, amount_minor) values ($1, $2, $3, $4, 1, 1000)", [w.shop.orgId, own.refundId, order.id, line.id]);
      await refund(order, { lines: [[line.id, 1, 1000n]] });
      const { rows: [naive] } = await w.t.pool.query("select sum(quantity)::int as n from base.cm__refund_lines where org_id = $1 and order_line_id = $2", [w.shop.orgId, line.id]);
      assert.equal(naive.n + 1, 3, "counting the return and every refund line would say 3 of 2 units");
      await clean("unit_refunded_or_returned_once", order);
      await refund(order, { lines: [[line.id, 1, 1000n]] });
      await flagged("unit_refunded_or_returned_once", order);
    });

    test("clean: a return nothing has refunded takes no unit, so a unit it received can be refunded straight from the order", async () => {
      const { order, line } = await twoUnits();
      await returnOf(order, line.id, 2, { receive: 1 });
      await refund(order, { lines: [[line.id, 2, 2000n]] });
      await clean("unit_refunded_or_returned_once", order);
    });

    test("clean: only the units that arrived count (a return of 2 with 1 received and refunded, and a line refund of the other unit)", async () => {
      const { order, line } = await twoUnits();
      await returnOf(order, line.id, 2, { receive: 1, refund: true });
      await refund(order, { lines: [[line.id, 1, 1000n]] });
      await clean("unit_refunded_or_returned_once", order);
      await refund(order, { lines: [[line.id, 1, 1000n]] });
      await flagged("unit_refunded_or_returned_once", order);
    });

    test("clean: a later Stripe leg and a gift card row of a return's request are the return's own too", async () => {
      const { order, line } = await twoUnits();
      const ret = await returnOf(order, line.id, 1, { receive: 1 });
      const request = randomUUIDv7();
      const params = { idOrNumber: String(order.number), returnId: ret.id, amountMinor: 1000, reason: "return" };
      await w.t.pool.query(
        `insert into base.cm__gov_requests (org_id, id, action, params, params_sha256, moves_money, level, requester, requester_id, idempotency_key, status, executor, reason, expires_at)
         values ($1, $2, 'cm.payment.refund', $3, 'x', true, 1, '{}', 'test', $4, 'executed', 'commerce', 'return', now() + interval '1 day')`, [w.shop.orgId, request, JSON.stringify(params), `inv1-${request}`]);
      // The request's refund row has the request's id; a later Stripe leg is named only in the plan's answer. Each names 2 units against the 1 received of the 2 sold,
      // so it is over the line unless the rule knows it is the return's own.
      await w.t.pool.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, status) values ($1, $2, $3, 1000, 'pending')", [w.shop.orgId, request, order.id]);
      const leg = await refund(order, { status: "pending", lines: [[line.id, 2, 2000n]] });
      await w.t.pool.query("insert into base.cm__refund_plans (org_id, request_id, order_id, committed_minor, stripe_minor, result) values ($1, $2, $3, 0, 1000, $4)",
        [w.shop.orgId, request, order.id, JSON.stringify({ allocation: [{ tender: "stripe", amountMinor: "1000" }, { tender: "stripe", amountMinor: "1000", refundId: leg }] })]);
      await clean("unit_refunded_or_returned_once", order);

      // A gift card credit of the same request: its transaction's provider_event_id is the request's id.
      const { card } = await withTx(w.db, (tx) => issueGiftCard(tx, w.shop.orgId, { initialMinor: 5000, currency: "CAD", codeSha256: codeHash("INV1GIFTCARD0001"), lastCharacters: "0001", expiresAt: null, note: null }, "test", randomUUIDv7()));
      const tx = randomUUIDv7();
      await w.t.pool.query(
        `insert into base.cm__payment_transactions (org_id, id, order_id, kind, status, provider, gift_card_id, amount_minor, currency, stripe_object_id, provider_event_id)
         values ($1, $2, $3, 'refund', 'succeeded', 'gift_card', $4, 1000, 'CAD', $5, $6)`, [w.shop.orgId, tx, order.id, card.id, randomUUIDv7(), request]);
      const gift = randomUUIDv7();
      await w.t.pool.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, status, gift_transaction_id) values ($1, $2, $3, 1000, 'succeeded', $4)", [w.shop.orgId, gift, order.id, tx]);
      await w.t.pool.query("insert into base.cm__refund_lines (org_id, refund_id, order_id, order_line_id, quantity, amount_minor) values ($1, $2, $3, $4, 2, 2000)", [w.shop.orgId, gift, order.id, line.id]);
      await clean("unit_refunded_or_returned_once", order);

      // The same rows with a request that names no return are direct refunds: 4 units refunded of 2 sold.
      await w.t.pool.query("update base.cm__gov_requests set params = params - 'returnId' where org_id = $1 and id = $2", [w.shop.orgId, request]);
      await flagged("unit_refunded_or_returned_once", order);
    });

    test("clean: a declined return takes no unit, so the line can be refunded in full", async () => {
      const { order, line } = await twoUnits();
      await returnOf(order, line.id, 2, { decline: true });
      await refund(order, { lines: [[line.id, 2, 2000n]] });
      await clean("unit_refunded_or_returned_once", order);
    });

    // The test above passes without the rule's `declined` clause: a return that was declined has no received units and no refund, so it counts nothing either way.
    // The clause matters for a declined return that holds received units and a live refund. No route reaches that (a return is declined before it is approved, and nothing is
    // received or refunded after), so the state is planted: a refunded return, and its status set to declined as a writer that declines a received return would leave it.
    test("clean: a declined return that holds received units and a live refund takes no unit (twin: the same return not declined)", async () => {
      const { order, line } = await twoUnits();
      const ret = await returnOf(order, line.id, 2, { receive: 2, refund: true });
      const { rows: [was] } = await w.t.pool.query("select status, approved_at, closed_at from base.cm__returns where org_id = $1 and id = $2", [w.shop.orgId, ret.id]);
      await w.t.pool.query("update base.cm__returns set status = 'declined', decline_reason = 'other', declined_at = now(), approved_at = null, closed_at = null where org_id = $1 and id = $2", [w.shop.orgId, ret.id]);
      await refund(order, { lines: [[line.id, 2, 2000n]] });
      await clean("unit_refunded_or_returned_once", order);
      await w.t.pool.query("update base.cm__returns set status = $3, decline_reason = null, declined_at = null, approved_at = $4, closed_at = $5 where org_id = $1 and id = $2", [w.shop.orgId, ret.id, was.status, was.approved_at, was.closed_at]);
      const [row] = await flagged("unit_refunded_or_returned_once", order);
      assert.match(row.detail, /2 received on returns that were paid back and 2 on refunds/);
    });

    test("clean: a refunded return and a line refund that use exactly the units sold, and a failed refund that gave its units back", async () => {
      const { order, line } = await twoUnits();
      await returnOf(order, line.id, 1, { receive: 1, refund: true });
      await refund(order, { lines: [[line.id, 1, 1000n]] });
      await refund(order, { status: "failed", lines: [[line.id, 2, 2000n]] });
      await clean("unit_refunded_or_returned_once", order);
    });

    // The three shapes of the 8 Dec review that the rule named though nobody was paid twice, each with the twin that is paid twice.
    test("clean: a return whose refund failed gave its money back, so its unit can be refunded straight from the order (twin: the same refund, not failed)", async () => {
      const { order, line } = await twoUnits();
      const ret = await returnOf(order, line.id, 2, { receive: 2, refund: true });
      const own = await ownRefund(ret.id);
      await refund(order, { lines: [[line.id, 1, 1000n]] });
      const [row] = await flagged("unit_refunded_or_returned_once", order);
      assert.match(row.detail, /2 received on returns that were paid back and 1 on refunds/, "a return that was paid back and a line refund of one of its units: three units of two sold");
      await failRefund(w, own.refundId);
      await clean("unit_refunded_or_returned_once", order);
    });

    test("clean: a return of 2 refunded for one unit, and the other unit refunded straight from the order (twin: the return refunded for both)", async () => {
      const part = await twoUnits();
      await returnOf(part.order, part.line.id, 2, { receive: 2, refund: 1000 });
      await refund(part.order, { lines: [[part.line.id, 1, 1000n]] });
      await clean("unit_refunded_or_returned_once", part.order);
      // The twin: the return refunded for both units, so the line refund pays one of them again.
      const both = await twoUnits();
      await returnOf(both.order, both.line.id, 2, { receive: 2, refund: true });
      await refund(both.order, { lines: [[both.line.id, 1, 1000n]] });
      const [row] = await flagged("unit_refunded_or_returned_once", both.order);
      assert.match(row.detail, /2 received on returns that were paid back and 1 on refunds/);
    });

    test.skip("clean: an edit that raised the quantity (3 units paid for), one returned and refunded, and two refunded from the order (twin: one more unit than the three)", async () => {
      const order = await place([{ variant: w.shop.B, quantity: 1 }]);
      const [line] = order.lines;
      // The unit is returned first and the edit comes after: a lane that settles edits (taxcalc) refuses a return while an edit's balance is unpaid.
      await returnOf(order, line.id, 1, { receive: 1, refund: true });
      await payEdit(w, (await editQuantity(w, order, line.id, 3)).orderEdit.id);
      await refund(order, { lines: [[line.id, 2, 2000n]] });
      await clean("unit_refunded_or_returned_once", order);
      await refund(order, { lines: [[line.id, 1, 1000n]] });
      const [row] = await flagged("unit_refunded_or_returned_once", order);
      assert.match(row.detail, /1 sold \(3 after edits\), 1 received on returns that were paid back and 3 on refunds/);
    });

    test.skip("clean: units refunded from the order and later taken off it by an edit (the edit's cut is not subtracted from what a refund before it was right to refund)", async () => {
      const order = await place([{ variant: w.shop.B, quantity: 3 }]);
      const [line] = order.lines;
      await refund(order, { lines: [[line.id, 2, 2000n]] });
      await editQuantity(w, order, line.id, 1);
      await clean("unit_refunded_or_returned_once", order);
    });
  });
});
