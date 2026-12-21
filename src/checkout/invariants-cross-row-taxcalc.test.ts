// Cross-row rules for return tax credits and line tax (scripts/check-invariants-taxcalc.sql: db/0725 cm__refunds.return_tax_credits, cm__return_lines.credit_minor
// and credit_tax_minor). On a database without them every test skips itself and says why, so this file is green on m1/v1 and runs for real once taxcalc lands (or when
// copied into a checkout of that lane). The orders, the returns and a return's refund are real; the faulty rows are planted by SQL.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { orderWorld, type Json, type OrderWorld } from "../orders/test-support.ts";
import { namedFor, placeOrder, type Placed } from "./invariants-cross-row-test-support.ts";

const SQL = readFileSync(new URL("../../scripts/check-invariants-taxcalc.sql", import.meta.url), "utf8");
const REFUND_CREDIT = "return_refund_within_return_line_credit";
const LINE_TAX = "return_credit_tax_within_line_tax";
const LEGS_WITHIN = "refund_tax_legs_within_line_value";
const UNSETTLED = "refund_tax_legs_unsettled";

describe("Cross-row invariants for return credits and line tax", () => {
  let w: OrderWorld;
  let ready = false;
  before(async () => {
    w = await orderWorld("inv1t");
    const { rows } = await w.t.pool.query("select (select count(*) from information_schema.columns where table_schema = 'base' and table_name = 'cm__refunds' and column_name = 'return_tax_credits')::int as a, (select count(*) from information_schema.columns where table_schema = 'base' and table_name = 'cm__return_lines' and column_name = 'credit_tax_minor')::int as b");
    ready = rows[0].a === 1 && rows[0].b === 1;
  });
  after(async () => { await w.done(); });

  const named = (rule: string, order: Placed) => namedFor(w, rule, order, SQL);
  const needs = (t: { skip(why?: string): void }) => { if (!ready) t.skip("needs db/0725 (lane taxcalc)"); return ready; };

  /** B twice, taxed 260 (130 a unit) with the tax of the line recorded by the lane's own checkout path (the test world's place, as src/returns/historical-tax.test.ts uses it); shipped. */
  async function shipped() {
    await w.t.pool.query("update base.cm__shops set tax_mode='stripe_tax', flat_shipping_minor=0 where org_id=$1", [w.shop.orgId]);
    const placed = await w.place([{ variant: w.shop.B, quantity: 2 }], { tax: 260 } as never); // m1/v1's place has no tax option; the lane's does, and this file skips without the lane's columns
    await w.t.pool.query("update base.cm__shops set tax_mode='none', flat_shipping_minor=500 where org_id=$1", [w.shop.orgId]);
    const { rows: [line] } = await w.t.pool.query("select id, tax_minor::text as tax from base.cm__order_lines where org_id = $1 and order_id = $2", [w.shop.orgId, placed.id]);
    assert.equal(line.tax, "260");
    const order = { id: placed.id as string, number: placed.number as number } as Placed;
    await w.ok("POST", `/orders/${order.number}/fulfillments`, {}, 201);
    return { order, line: { id: line.id as string } };
  }
  /** One unit of the line returned, received and refunded through the real routes. */
  async function returnedUnit(order: Placed, lineId: string) {
    const asked: Json = (await w.ok("POST", `/orders/${order.number}/returns`, { returnLineItems: [{ lineItemId: lineId, quantity: 1, returnReason: "SIZE_TOO_LARGE" }] }, 201)).return;
    const approved: Json = (await w.ok("POST", `/returns/${asked.id}/approve`, {})).return;
    await w.ok("POST", `/returns/${asked.id}/receive`, { expectedVersion: approved.version, returnLineItems: [{ returnLineItemId: approved.returnLineItems[0].id, quantity: 1 }] });
    await w.ok("POST", `/returns/${asked.id}/refund`, {}, 201);
    return asked.id as string;
  }

  test("clean: a taxed order, two returns of one unit each, each refunded through the real routes", async (t) => {
    if (!needs(t)) return;
    const { order, line } = await shipped();
    assert.deepEqual(await named(REFUND_CREDIT, order), []);
    const first = await returnedUnit(order, line.id);
    const { rows: [credit] } = await w.t.pool.query("select rl.credit_minor::text as gross, rl.credit_tax_minor::text as tax, (select count(*) from base.cm__refunds r where r.return_id = rl.return_id and r.return_tax_credits is not null)::int as refunds from base.cm__return_lines rl where rl.return_id = $1", [first]);
    assert.deepEqual([credit.gross, credit.tax, credit.refunds], ["1130", "130", 1], "a unit of B: 1000 and its 130 tax, paid back by a refund that records it");
    await returnedUnit(order, line.id);
    assert.deepEqual(await named(REFUND_CREDIT, order), []);
    assert.deepEqual(await named(LINE_TAX, order), [], "130 + 130 of the line's 260");
  });

  test("faulty: a second refund of a return line's credit pays it back twice, tax included", async (t) => {
    if (!needs(t)) return;
    const { order, line } = await shipped();
    const returnId = await returnedUnit(order, line.id);
    const { rows: [paid] } = await w.t.pool.query("select r.return_tax_credits, r.amount_minor::text as amount from base.cm__refunds r where r.org_id = $1 and r.return_id = $2 and r.return_tax_credits is not null", [w.shop.orgId, returnId]);
    await w.t.pool.query("insert into base.cm__refunds (org_id, id, order_id, amount_minor, tax_minor, status, return_id, return_tax_credits) values ($1, gen_random_uuid(), $2, $3, 130, 'succeeded', $4, $5)",
      [w.shop.orgId, order.id, paid.amount, returnId, JSON.stringify(paid.return_tax_credits)]);
    const [row] = await named(REFUND_CREDIT, order);
    assert.match(row.detail, /^credit is 1130 with 130 tax but refunds paid back 2260 with 260 tax$/);
  });

  test("faulty: returns that credit more tax than the line was sold with (a unit's credit raised by a cent)", async (t) => {
    if (!needs(t)) return;
    const { order, line } = await shipped();
    await returnedUnit(order, line.id);
    const second = await returnedUnit(order, line.id);
    assert.deepEqual(await named(LINE_TAX, order), []);
    await w.t.pool.query("update base.cm__return_lines set credit_minor = credit_minor + 1, credit_tax_minor = credit_tax_minor + 1 where org_id = $1 and return_id = $2", [w.shop.orgId, second]);
    const [row] = await named(LINE_TAX, order);
    assert.match(row.detail, /^line was taxed 260 \(.*\) but returns credit 261 of tax$/);
  });

  // The refund stores the tax it reverses in cm__refunds.tax_reversal_legs, not in refund lines. The legs a real return refund leaves are the clean shape;
  // faulty legs are planted (no route writes a leg over a line's value: that is the fault).
  /** Plants a refund row with one tax leg of the given lines (reference, net, tax); returns its id. */
  async function plantLegs(order: Placed, lines: [reference: string, net: number, tax: number][], o: { status?: string; reversalId?: string | null; ageHours?: number; amount?: number; needsReconciliation?: boolean } = {}) {
    const leg = { transaction: "tax_tx_planted", amountMinor: String(lines.reduce((n, l) => n + l[1] + l[2], 0)), lines: lines.map(([reference, net, tax]) => ({ reference, amountMinor: String(net), taxMinor: String(tax) })),
      paymentIntent: "pi_planted", ...(o.needsReconciliation ? { needsReconciliation: true } : {}) };
    const { rows: [r] } = await w.t.pool.query(
      "insert into base.cm__refunds (org_id, id, order_id, amount_minor, tax_minor, status, tax_reversal_id, tax_reversal_legs, created_at) values ($1, gen_random_uuid(), $2, $3, 0, $4, $5, $6, now() - make_interval(hours => $7)) returning id",
      [w.shop.orgId, order.id, String(o.amount ?? lines.reduce((n, l) => n + l[1] + l[2], 0)), o.status ?? "succeeded", o.reversalId === undefined ? null : o.reversalId, JSON.stringify([leg]), o.ageHours ?? 0]);
    return r.id as string;
  }
  /** The line's tax_reference. A checkout with Stripe tax sets it to the cart line id; the test world's order has none, so it is set the way an edit-added line has it: the line's own id. */
  const referenceOf = async (lineId: string) => (await w.t.pool.query("update base.cm__order_lines set tax_reference = coalesce(tax_reference, id::text) where org_id = $1 and id = $2 returning tax_reference", [w.shop.orgId, lineId])).rows[0].tax_reference as string;

  test("clean: the leg a real return refund leaves in the test world is not named", async (t) => {
    if (!needs(t)) return;
    const { order, line } = await shipped();
    await returnedUnit(order, line.id);
    const { rows: legs } = await w.t.pool.query("select tax_reversal_legs from base.cm__refunds where org_id = $1 and order_id = $2 and tax_reversal_legs is not null", [w.shop.orgId, order.id]);
    assert.ok(legs.length >= 1, "the lane recorded a tax leg for the return's refund");
    // The test world has no Stripe tax transaction, so the leg names no line and no id yet: the rules have nothing to judge here but must not name it.
    assert.deepEqual(await named(LEGS_WITHIN, order), []);
    assert.deepEqual(await named(UNSETTLED, order), []);
    // Aged three hours, so the hour's grace is not what keeps the rule silent: the order has no Stripe tax transaction, so the lane never reverses it and never gives it an id.
    await w.t.pool.query("update base.cm__refunds set created_at = now() - interval '3 hours' where org_id = $1 and order_id = $2", [w.shop.orgId, order.id]);
    const { rows: [aged] } = await w.t.pool.query("select count(*)::int as n, count(*) filter (where tax_reversal_id is null)::int as no_id from base.cm__refunds where org_id = $1 and order_id = $2 and tax_reversal_legs is not null", [w.shop.orgId, order.id]);
    assert.deepEqual([aged.n, aged.no_id], [1, 0], "the lane settled the refund: it has a leg and an id ('not-recorded', as there is no Stripe transaction to reverse)");
    assert.deepEqual(await named(UNSETTLED, order), []);
  });

  test("faulty: legs that reverse more than the line was sold for with its tax (twins: exactly the line's own 2260, and the same 2260 split by a rate change)", async (t) => {
    if (!needs(t)) return;
    const { order, line } = await shipped();
    const reference = await referenceOf(line.id);
    await plantLegs(order, [[reference, 2000, 260]], { reversalId: "txrev_planted", status: "failed" });
    await plantLegs(order, [[reference, 1000, 210]], { reversalId: "txrev_planted" });
    await plantLegs(order, [[reference, 929, 121]], { reversalId: "txrev_planted" });
    assert.deepEqual(await named(LEGS_WITHIN, order), [], "1929 net and 331 tax is the line's 2260 split at two rates (the lane's T8 shape): not over the line, though the tax is over the line's 260");
    await plantLegs(order, [[reference, 1, 0]], { reversalId: "txrev_planted" });
    const [row] = await named(LEGS_WITHIN, order);
    assert.match(row.detail, /^lines with this reference were sold for 2260 with tax \(2260 after edits\) but refund legs reversed 1930 net and 331 tax, 2261 together$/);
    const second = await shipped();
    await plantLegs(second.order, [[await referenceOf(second.line.id), 1000, 130]], { reversalId: "txrev_planted" });
    await plantLegs(second.order, [[await referenceOf(second.line.id), 1000, 131]], { reversalId: "txrev_planted" });
    assert.equal((await named(LEGS_WITHIN, second.order)).length, 1, "2261 of the line's 2260 by one cent of tax");
  });

  test("clean: legs of a refund that failed, legs for a reference no order line has (the shipping), and legs reversed before an edit cut the line", async (t) => {
    if (!needs(t)) return;
    const { order, line } = await shipped();
    const reference = await referenceOf(line.id);
    await plantLegs(order, [[reference, 2000, 260]], { status: "failed", reversalId: "txrev_planted" });
    await plantLegs(order, [["shipping", 500, 40]], { reversalId: "txrev_planted" });
    await plantLegs(order, [[reference, 1500, 200]], { reversalId: "txrev_planted" });
    assert.deepEqual(await named(LEGS_WITHIN, order), []);
    await w.t.pool.query("update base.cm__order_lines set edited_quantity = 1, edited_tax_minor = 130 where org_id = $1 and id = $2", [w.shop.orgId, line.id]);
    assert.deepEqual(await named(LEGS_WITHIN, order), [], "the line was sold for 2000 and 260; the edit left it 1000 and 130, which is below the 1500 and 200 reversed before the edit");
  });

  test("faulty: a succeeded refund with tax legs and no tax_reversal_id an hour on was never settled (twins: a fresh one, one with an id, a pending one, a failed one, one for nothing)", async (t) => {
    if (!needs(t)) return;
    const { order, line } = await shipped();
    const reference = await referenceOf(line.id);
    const legs: [string, number, number][] = [[reference, 1000, 130]];
    await plantLegs(order, legs, { ageHours: 0 });
    await plantLegs(order, legs, { ageHours: 3, reversalId: "not-recorded" });
    await plantLegs(order, legs, { ageHours: 3, reversalId: "txrev_planted" });
    await plantLegs(order, legs, { ageHours: 3, status: "pending" });
    await plantLegs(order, legs, { ageHours: 3, status: "failed" });
    await plantLegs(order, legs, { ageHours: 3, amount: 0 });
    assert.deepEqual(await named(UNSETTLED, order), []);
    const stale = await plantLegs(order, legs, { ageHours: 3 });
    const [row] = await named(UNSETTLED, order);
    assert.equal(row.ref, `#${order.number} refund ${stale}`);
    assert.match(row.detail, /^refund of 1130 made 1\d\d minutes ago, succeeded, with 1 tax legs and no tax reversal id$/);
    const refused = await plantLegs(order, legs, { ageHours: 3, needsReconciliation: true });
    const rows = await named(UNSETTLED, order);
    assert.equal(rows.length, 2);
    assert.match(rows.find((r) => r.ref.endsWith(refused))!.detail, /\(Stripe refused a leg\)$/);
  });
});
