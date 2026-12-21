// The exact inputs of two refund-tax findings. A refund's cash cells carry the tax of the units this
// refund lowers, each cell's tax stays within its gross, and malformed commands are refusals. Amounts in minor units.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { append, derive, newOrder, plan, type Command, type Entry, type Order } from "./ledger.ts";
import { bookedByLine, permutations, refundCells, refundTaxScenarios } from "./refund-tax-test-support.ts";

type Ask = [string, bigint][];
const reserves = (es: Entry[]) => es.filter((e) => e.kind === "reserve");
// Tax of the reserve cells per target, in the legs' order: "ref:target" -> [gross, tax].
const cells = (es: Entry[]) => Object.fromEntries(reserves(es).map((e) => [`${e.tender_ref}:${e.line_id ?? e.target}`, [e.amount_minor, e.tax_minor + e.included_tax_minor]]));
const taxByLine = (es: Entry[]) => { const out: Record<string, bigint> = {}; for (const e of reserves(es)) out[e.line_id ?? e.target] = (out[e.line_id ?? e.target] ?? 0n) + e.tax_minor + e.included_tax_minor; return out; };

// Places the lines (tax-exclusive), takes one Stripe payment of the total with the order's tax.
function paidOrder(lines: { line: string; qty: bigint; amount: bigint; tax: bigint }[]): Order {
  const o = newOrder("attr");
  assert.equal(append(o, { type: "place", key: "place", lines }).refused, undefined);
  append(o, { type: "pay", key: "pay", ref: "pi_1", amount: lines.reduce((s, l) => s + l.amount, 0n), tax: lines.reduce((s, l) => s + l.tax, 0n) });
  return o;
}
// One refund at goodwill 0 on pi_1, booked before the next starts. Returns the refund's entries.
function refundAndBook(o: Order, n: number, ask: Ask, cash: bigint) {
  const r = append(o, { type: "refund", key: `r${n}`, refundId: `r${n}`, G: 0n, legs: [{ tender: "stripe", ref: "pi_1", amount: cash }], lines: ask.map(([line, qty]) => ({ line, qty })) });
  assert.equal(r.refused, undefined, `refund ${n}: ${r.refused?.code} ${r.refused?.message}`);
  assert.equal(r.issued ?? 0n, 0n, `refund ${n} needs no goodwill`);
  const b = append(o, { type: "book_refund", key: `b${n}`, scope: r.entries![0].group_seq, ref: "pi_1", refundId: `r${n}` });
  assert.equal(b.refused, undefined, `book ${n}`);
  return r.entries!;
}
// Each refund's cells carry exactly the tax its units_refunded entries lower, line by line.
const ownTax = (es: Entry[]) => Object.fromEntries(es.filter((e) => e.kind === "units_refunded").map((e) => [e.line_id, -(e.tax_minor + e.included_tax_minor)]));

describe("a refund's cells carry the tax of the units it lowers (P2-A)", () => {
  test("Codex 1: A 3 for 33 with 5 tax, B 3 for 36 with 6 tax; the second refund of one of each books A 1 and B 2", () => {
    const o = paidOrder([{ line: "A", qty: 3n, amount: 33n, tax: 5n }, { line: "B", qty: 3n, amount: 36n, tax: 6n }]);
    refundAndBook(o, 1, [["A", 1n], ["B", 1n]], 23n);
    const second = refundAndBook(o, 2, [["A", 1n], ["B", 1n]], 23n);
    assert.deepEqual(ownTax(second), { A: 1n, B: 2n }, "units_refunded");
    assert.deepEqual(taxByLine(second), { A: 1n, B: 2n }, "reserve cells");
    const booked = o.entries.filter((e) => e.kind === "refund" && e.group_key === "b2");
    assert.deepEqual(Object.fromEntries(booked.map((e) => [e.line_id, -e.tax_minor])), { A: 1n, B: 2n }, "booked refund cells");
  });

  test("Codex 2: A 5 for 54 with 4 tax, B 3 for 36 with 6 tax; refunds of 23, 23, 22, then 11 and the last A for 11 are all accepted", () => {
    const o = paidOrder([{ line: "A", qty: 5n, amount: 54n, tax: 4n }, { line: "B", qty: 3n, amount: 36n, tax: 6n }]);
    const steps: [Ask, bigint][] = [[[["A", 1n], ["B", 1n]], 23n], [[["A", 1n], ["B", 1n]], 23n], [[["A", 1n], ["B", 1n]], 22n], [[["A", 1n]], 11n], [[["A", 1n]], 11n]];
    steps.forEach(([ask, cash], i) => { const es = refundAndBook(o, i + 1, ask, cash); assert.deepEqual(taxByLine(es), ownTax(es), `refund ${i + 1} tax by line`); });
    const d = derive(o.header, o.entries);
    assert.deepEqual([d.lines.A.out, d.lines.A.outTax, d.lines.B.out, d.lines.B.outTax, d.refundable], [54n, 4n, 36n, 6n, 0n]);
  });

  test("8.25% exclusive, A 3 x 10.99 and B 4 x 4.99; refund 2 carries A 90 and B 42, refund 3 of one A for 1190 is accepted", () => {
    const o = paidOrder([{ line: "A", qty: 3n, amount: 3569n, tax: 272n }, { line: "B", qty: 4n, amount: 2161n, tax: 165n }]);
    refundAndBook(o, 1, [["A", 1n], ["B", 1n]], 1730n);
    const second = refundAndBook(o, 2, [["A", 1n], ["B", 1n]], 1730n);
    assert.deepEqual(taxByLine(second), { A: 90n, B: 42n });
    const third = refundAndBook(o, 3, [["A", 1n]], 1190n);
    assert.deepEqual(cells(third), { "pi_1:A": [1190n, 91n] });
  });
});

describe("a cell's tax stays within its gross (P2-B)", () => {
  test("Codex a: untaxed B on a Stripe-kept charge, A added by edit on an engine-tax link; the link leg listed first refunds A with its 20 tax", () => {
    const o = newOrder("kept-link");
    append(o, { type: "place", key: "place", lines: [{ line: "B", qty: 1n, amount: 1080n, tax: 0n }] });
    append(o, { type: "pay", key: "pay", ref: "pi_orig", amount: 1080n, tax: 0n, taxOwner: "stripe_kept" });
    assert.equal(append(o, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "A", qty: 1n, amount: 120n, tax: 20n }] }).refused, undefined);
    append(o, { type: "pay", key: "pay:link", ref: "pi_link", amount: 120n, tax: 20n, taxOwner: "engine", taxTxn: "tx_edit" });
    append(o, { type: "tax", key: "tax:edit", facts: [{ owner: "engine", txn: "tx_edit", ref: "A", amount: 120n, tax: 20n, id: "tx_edit" }] });
    const r = append(o, { type: "refund", key: "r1", refundId: "r1", G: 0n, lines: [{ line: "A", qty: 1n }, { line: "B", qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_link", amount: 120n }, { tender: "stripe", ref: "pi_orig", amount: 1080n }] });
    assert.equal(r.refused, undefined, `${r.refused?.code} ${r.refused?.message}`);
    for (const e of reserves(r.entries!)) assert.ok(e.tax_minor + e.included_tax_minor <= e.amount_minor, `cell ${e.tender_ref}:${e.line_id}: tax within gross`);
    assert.deepEqual(cells(r.entries!), { "pi_link:A": [120n, 20n], "pi_orig:B": [1080n, 0n] });
  });

  test("Codex b: A removed by edit leaves 120 credit with 20 tax; refunding untaxed B and 1 of the credit keeps the order cell's tax within its 1", () => {
    const o = paidOrder([{ line: "A", qty: 1n, amount: 120n, tax: 20n }, { line: "B", qty: 1n, amount: 100n, tax: 0n }]);
    assert.equal(append(o, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "A", qty: -1n, amount: -120n, tax: -20n }] }).refused, undefined);
    const r = append(o, { type: "refund", key: "r1", refundId: "r1", G: 0n, lines: [{ line: "B", qty: 1n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 101n }] });
    assert.equal(r.refused, undefined, `${r.refused?.code} ${r.refused?.message}`);
    const c = cells(r.entries!);
    assert.deepEqual(c["pi_1:B"], [100n, 0n], "B stays untaxed");
    assert.equal(c["pi_1:order"][0], 1n);
    assert.ok(c["pi_1:order"][1] <= 1n, "order cell tax within its 1 gross");
    const d = derive(o.header, o.entries);
    assert.equal(d.taxOnCredit + d.reservedTax, 20n, "the edit credit's tax not on the cell stays on the credit");
  });
});

describe("a refund in two legs counts the earlier leg against each target", () => {
  test("two Stripe charges of 121 and 5609, every unit of two lines refunded over both: each line gives back its tax exactly once", () => {
    const o = newOrder("two-legs");
    append(o, { type: "place", key: "place", lines: [{ line: "A", qty: 3n, amount: 3569n, tax: 272n }, { line: "B", qty: 4n, amount: 2161n, tax: 165n }] });
    append(o, { type: "pay", key: "pay1", ref: "pi_1", amount: 121n, tax: 9n });
    append(o, { type: "pay", key: "pay2", ref: "pi_2", amount: 5609n, tax: 428n });
    const r = append(o, { type: "refund", key: "r1", refundId: "r1", G: 0n, lines: [{ line: "A", qty: 3n }, { line: "B", qty: 4n }],
      legs: [{ tender: "stripe", ref: "pi_1", amount: 121n }, { tender: "stripe", ref: "pi_2", amount: 5609n }] });
    assert.equal(r.refused, undefined, `${r.refused?.code} ${r.refused?.message}`);
    assert.deepEqual(taxByLine(r.entries!), { A: 272n, B: 165n });
    for (const e of reserves(r.entries!)) assert.ok(e.tax_minor <= e.amount_minor);
  });
});

describe("refund leg permutations preserve line amounts and tax", () => {
  test("a taxable Stripe-kept edit gets its tax when the original engine charge is untaxed", () => {
    const o = newOrder("engine-kept");
    append(o, { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 108000n }] });
    append(o, { type: "pay", key: "pay", ref: "pi_1", amount: 108000n, taxOwner: "engine", taxTxn: "tx_1" });
    append(o, { type: "tax", key: "t1", facts: [{ owner: "engine", txn: "tx_1", ref: "A", amount: 108000n, tax: 0n, id: "f1" }] });
    append(o, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "E", qty: 1n, amount: 12000n, tax: 2000n }] });
    append(o, { type: "pay", key: "pay2", ref: "pi_2", amount: 12000n, tax: 2000n, taxOwner: "stripe_kept" });
    const legs = [{ tender: "stripe", ref: "pi_2", amount: 12000n }, { tender: "stripe", ref: "pi_1", amount: 108000n }];
    for (const order of [legs, legs.toReversed()]) {
      const r = plan({ type: "refund", key: "r0", refundId: "r0", G: 0n,
        lines: [{ line: "A", qty: 1n }, { line: "E", qty: 1n }], legs: order }, o.header, o.entries, o.flags);
      assert.equal(r.refused, undefined, r.refused?.message);
      assert.deepEqual(cells(r.entries!), { "pi_2:E": [12000n, 2000n], "pi_1:A": [108000n, 0n] });
    }
  });

  for (const withOwners of [true, false]) {
    test(`all six permutations with ${withOwners ? "engine and Stripe-kept" : "plain"} tenders`, () => {
      const o = newOrder("permuted");
      const sales = withOwners
        ? [{ line: "A", qty: 1n, amount: 120n, tax: 20n }, { line: "E", qty: 1n, amount: 1080n, tax: 0n }, { line: "F", qty: 1n, amount: 100n, tax: 0n }]
        : [{ line: "A", qty: 1n, amount: 1n, tax: 0n }, { line: "E", qty: 1n, amount: 3n, tax: 0n }];
      assert.equal(append(o, { type: "place", key: "place", lines: sales }).refused, undefined);
      const legs = (withOwners ? [120n, 1080n, 100n] : [1n, 1n, 1n]).map((amount, i) => ({ tender: "stripe", ref: `pi_${i}`, amount }));
      for (const [i, leg] of legs.entries()) {
        const owner = withOwners ? i === 2 ? "stripe_kept" : "engine" : undefined;
        const tax = withOwners ? sales[i].tax : 0n;
        const txn = `tx_${i}`;
        assert.equal(append(o, { ...leg, type: "pay", key: `pay${i}`, amount: leg.amount + (!withOwners && i === 0 ? 1n : 0n), tax, taxOwner: owner, taxTxn: txn }).refused, undefined);
        if (owner === "engine") assert.equal(append(o, { type: "tax", key: txn,
          facts: [{ owner, txn, ref: sales[i].line, amount: leg.amount, tax, id: txn }] }).refused, undefined);
      }
      const planCells = (order: typeof legs) => {
        const r = plan({ type: "refund", key: "r1", refundId: "r1", G: 0n, lines: sales, legs: order }, o.header, o.entries, o.flags);
        assert.equal(r.refused, undefined, r.refused?.message);
        return cells(r.entries!);
      };
      const original = planCells(legs);
      for (const [i, first] of legs.entries()) {
        const [second, third] = legs.filter((_, j) => i !== j);
        assert.deepEqual(planCells([first, second, third]), original);
        assert.deepEqual(planCells([first, third, second]), original);
      }
      if (withOwners) assert.deepEqual(original["pi_0:A"], [120n, 20n]);
    });
  }
});

test("seeded refund histories preserve tax under leg permutation, declared cash, and return payout order", () => {
  for (const [i, scenario] of refundTaxScenarios(20261212, 120).entries()) {
    const { lines, taxesIncluded, total, unitPayouts, returnPayouts, funded } = scenario;
    for (const returning of [false, true]) for (const declared of [false, true]) {
      const context = `order ${i}; returning ${returning}; declared ${declared}`;
      const o = newOrder(`seeded${i}`, { taxesIncluded });
      const run = (cmd: Command) => {
        const r = append(o, cmd);
        assert.equal(r.refused, undefined, `${context}; ${cmd.key}; ${r.refused?.message}`);
        return r.entries!;
      };
      run({ type: "place", key: "place", lines });
      const payouts = returning ? returnPayouts : unitPayouts;
      funded(payouts).forEach(run);
      if (returning) run({ type: "return_receive", key: "receive", returnId: "ret", gen: 0, lines });
      for (const { expected, refund, targets } of returning && declared ? payouts.toReversed() : payouts) {
        const input = { ...refund, ...(declared ? { targets, ...(returning ? { lines: undefined } : {}) } : {}) };
        const prior = o.entries.slice();
        const actual = run(input);
        for (const legs of permutations(refund.legs)) {
          const planned = plan({ ...input, legs }, o.header, prior, []);
          assert.equal(planned.refused, undefined, `${context}; ${planned.refused?.message}`);
          assert.deepEqual(refundCells(planned.entries!), refundCells(actual), context);
        }
        const booked = [...actual];
        for (const leg of refund.legs) if (leg.tender === "stripe") booked.push(...run({ type: "book_refund", key: `${refund.key}:${leg.ref}`,
          scope: actual[0].group_seq, ref: leg.ref, refundId: refund.refundId }));
        assert.deepEqual(bookedByLine(booked), expected, context);
      }
      assert.deepEqual(bookedByLine(o.entries), total, context);
      const d = derive(o.header, o.entries);
      assert.deepEqual([d.credit, d.cashTax, d.taxOnCredit], [0n, 0n, 0n], context);
    }
  }
});

test("tax on a prior edit credit fills unused tax room on a refund target", () => {
  const o = paidOrder([{ line: "A", qty: 2n, amount: 200n, tax: 10n }, { line: "B", qty: 1n, amount: 100n, tax: 10n }]);
  assert.equal(append(o, { type: "edit", key: "edit", editId: "edit", changes: [{ line: "B", qty: -1n, amount: -100n, tax: -10n }] }).refused, undefined);
  const r = append(o, { type: "refund", key: "refund", refundId: "refund", G: 0n, lines: [{ line: "A", qty: 1n }],
    targets: [{ target: "line", line: "A", amount: 150n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 150n }] });
  assert.equal(r.refused, undefined, r.refused?.message);
  assert.deepEqual(cells(r.entries!), { "pi_1:A": [150n, 10n] });
});

test("credit tax beyond what the target's line still holds stays on the credit", () => {
  // A declared target of 150 for one A worth 100: the other 50 is B's removal credit at 50% tax. A's line holds 2 tax, so A books 2 and
  // the rest of the credit's tax waits with the 50 still owed (a line never pays out more tax than it collected, P4_line_cap).
  const o = paidOrder([{ line: "A", qty: 2n, amount: 200n, tax: 2n }, { line: "B", qty: 1n, amount: 100n, tax: 50n }]);
  assert.equal(append(o, { type: "edit", key: "edit", editId: "edit", changes: [{ line: "B", qty: -1n, amount: -100n, tax: -50n }] }).refused, undefined);
  const r = append(o, { type: "refund", key: "refund", refundId: "refund", G: 0n, lines: [{ line: "A", qty: 1n }],
    targets: [{ target: "line", line: "A", amount: 150n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 150n }] });
  assert.equal(r.refused, undefined, r.refused?.message);
  assert.deepEqual(cells(r.entries!), { "pi_1:A": [150n, 2n] });
  const d = derive(o.header, o.entries);
  assert.deepEqual([d.credit, d.taxOnCredit], [50n, 49n]);
});

test("shipping uses its own tax when the order has an untaxed return credit", () => {
  const o = newOrder("shipping-return");
  for (const cmd of [
    { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 100n }], shipping: { amount: 120n, tax: 20n } },
    { type: "pay", key: "pay", ref: "pi_1", amount: 220n, tax: 20n },
    { type: "return_receive", key: "receive", returnId: "ret", gen: 0, lines: [{ line: "A", qty: 1n }] },
  ]) assert.equal(append(o, cmd).refused, undefined);
  const r = append(o, { type: "refund", key: "ship", refundId: "ship", G: 0n, shippingRefund: { amount: 120n }, legs: [{ tender: "stripe", ref: "pi_1", amount: 120n }] });
  assert.equal(r.refused, undefined, r.refused?.message);
  assert.deepEqual(cells(r.entries!), { "pi_1:shipping": [120n, 20n] });
});

test("one declared line amount covers each return whose units it pays for", () => {
  const o = paidOrder([{ line: "A", qty: 2n, amount: 240n, tax: 40n }]);
  const lines = [{ line: "A", qty: 1n }];
  for (const returnId of ["ra", "rb"]) assert.equal(append(o, { type: "return_receive", key: returnId, returnId, gen: 0, lines }).refused, undefined);
  const r = append(o, { type: "refund", key: "refund", refundId: "refund", G: 0n, lines: [{ line: "A", qty: 2n }],
    targets: [{ target: "line", line: "A", amount: 240n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 240n }] });
  assert.equal(r.refused, undefined, r.refused?.message);
  assert.deepEqual(refundCells(r.entries!).map(({ returnId, amount, tax }) => [returnId, amount, tax]), [["ra", 120n, 20n], ["rb", 120n, 20n]]);
});

test("a named return target uses the unit's share on that return", () => {
  const o = paidOrder([{ line: "A", qty: 4n, amount: 7n, tax: 5n }]);
  for (const [returnId, qty] of [["ra", 1n], ["rb", 3n]] as const) {
    assert.equal(append(o, { type: "return_receive", key: returnId, returnId, gen: 0, lines: [{ line: "A", qty }] }).refused, undefined);
  }
  const r = append(o, { type: "refund", key: "refund", refundId: "refund", G: 0n, lines: [{ line: "A", qty: 1n }],
    targets: [{ target: "line", line: "A", returnId: "rb", amount: 2n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 2n }] });
  assert.equal(r.refused, undefined, r.refused?.message);
  assert.deepEqual(refundCells(r.entries!).map(({ returnId, amount, tax }) => [returnId, amount, tax]), [["rb", 2n, 1n]]);
});

test("changing a declared cash split preserves the units' tax when both units are paid in full", () => {
  const o = paidOrder([{ line: "A", qty: 1n, amount: 100n, tax: 20n }, { line: "B", qty: 2n, amount: 200n, tax: 20n }]);
  const r = append(o, { type: "refund", key: "refund", refundId: "refund", G: 0n, lines: [{ line: "A", qty: 1n }, { line: "B", qty: 1n }],
    targets: [{ target: "line", line: "A", amount: 80n }, { target: "line", line: "B", amount: 120n }], legs: [{ tender: "stripe", ref: "pi_1", amount: 200n }] });
  assert.equal(r.refused, undefined, r.refused?.message);
  assert.deepEqual(cells(r.entries!), { "pi_1:A": [80n, 20n], "pi_1:B": [120n, 10n] });
});

test("an engine leg can carry shipping tax when the refund also includes a line", () => {
  const o = newOrder("engine-shipping");
  const lines = [{ line: "L", qty: 1n, amount: 100n }];
  const legs = [{ tender: "stripe", ref: "pi_shipping", amount: 120n }, { tender: "stripe", ref: "pi_line", amount: 100n }];
  assert.equal(append(o, { type: "place", key: "place", lines, shipping: { amount: 120n, tax: 20n } }).refused, undefined);
  for (const [i, leg] of legs.entries()) {
    const txn = `tx_${i}`, tax = i === 0 ? 20n : 0n;
    assert.equal(append(o, { ...leg, type: "pay", key: `pay${i}`, tax, taxOwner: "engine", taxTxn: txn }).refused, undefined);
    assert.equal(append(o, { type: "tax", key: txn, facts: [{ owner: "engine", txn, ref: i === 0 ? "shipping" : "L", amount: leg.amount, tax, id: txn }] }).refused, undefined);
  }
  for (const order of permutations(legs)) {
    const r = plan({ type: "refund", key: "refund", refundId: "refund", G: 0n, lines, shippingRefund: { amount: 120n }, legs: order }, o.header, o.entries, o.flags);
    assert.equal(r.refused, undefined, r.refused?.message);
    assert.deepEqual(cells(r.entries!), { "pi_shipping:shipping": [120n, 20n], "pi_line:L": [100n, 0n] });
  }
});

test("an engine leg uses the selected lines' tax when the other leg has too little gross to carry it", () => {
  const o = newOrder("engine-capacity");
  for (const cmd of [
    { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 100n, tax: 20n }, { line: "B", qty: 2n, amount: 200n }] },
    { type: "pay", key: "pay", ref: "pi_1", amount: 300n, tax: 20n, taxOwner: "engine", taxTxn: "tx_1" },
    { type: "tax", key: "fact", facts: [{ owner: "engine", txn: "tx_1", ref: "A", amount: 100n, tax: 20n, id: "fA" },
      { owner: "engine", txn: "tx_1", ref: "B", amount: 200n, tax: 0n, id: "fB" }] },
    { type: "edit", key: "edit", editId: "edit", changes: [{ line: "E", qty: 1n, amount: 1n }] },
    { type: "pay", key: "editpay", ref: "pi_2", amount: 1n, taxOwner: "stripe_kept" },
  ]) assert.equal(append(o, cmd).refused, undefined);
  const legs = [{ tender: "stripe", ref: "pi_2", amount: 1n }, { tender: "stripe", ref: "pi_1", amount: 199n }];
  for (const order of permutations(legs)) {
    const r = plan({ type: "refund", key: "refund", refundId: "refund", G: 0n, lines: [{ line: "A", qty: 1n }, { line: "B", qty: 1n }], legs: order }, o.header, o.entries, o.flags);
    assert.equal(r.refused, undefined, r.refused?.message);
    assert.deepEqual(taxByLine(r.entries!), { A: 20n, B: 0n });
  }
});

test("an engine leg carries the selected units' tax, not its charge's average rate, so the other engine leg fits its bucket", () => {
  // LEDGER2A3 property test, seed 3: each target's cash goes back to the charge that paid it, as today's writer does. pi_1's average
  // rate (416 tax on 824) gave its 325 leg 164 tax; the selected unit and shipping hold 99 + 21. pi_2 lost the 44 and was refused.
  const o = newOrder("engine-average");
  for (const cmd of [
    { type: "place", key: "place", lines: [{ line: "L0", qty: 4n, amount: 666n, tax: 395n }], shipping: { amount: 158n, tax: 21n } },
    { type: "pay", key: "pay1", ref: "pi_1", amount: 824n, tax: 416n, taxOwner: "engine", taxTxn: "tx_1" },
    { type: "tax", key: "f1", facts: [{ owner: "engine", txn: "tx_1", ref: "L0", amount: 666n, tax: 395n, id: "fL0" },
      { owner: "engine", txn: "tx_1", ref: "shipping", amount: 158n, tax: 21n, id: "fS" }] },
    { type: "edit", key: "edit", editId: "edit", changes: [{ line: "E", qty: 2n, amount: 271166n, tax: 50310n }] },
    { type: "pay", key: "pay2", ref: "pi_2", amount: 271166n, tax: 50310n, taxOwner: "engine", taxTxn: "tx_2" },
    { type: "tax", key: "f2", facts: [{ owner: "engine", txn: "tx_2", ref: "E", amount: 271166n, tax: 50310n, id: "fE" }] },
  ]) assert.equal(append(o, cmd).refused, undefined, cmd.key);
  const legs = [{ tender: "stripe", ref: "pi_1", amount: 325n }, { tender: "stripe", ref: "pi_2", amount: 271166n }];
  for (const order of permutations(legs)) {
    const r = plan({ type: "refund", key: "refund", refundId: "refund", G: 0n, lines: [{ line: "L0", qty: 1n }, { line: "E", qty: 2n }],
      shippingRefund: { amount: 158n }, legs: order }, o.header, o.entries, o.flags);
    assert.equal(r.refused, undefined, r.refused?.message);
    assert.deepEqual(cells(r.entries!), { "pi_1:L0": [167n, 99n], "pi_1:shipping": [158n, 21n], "pi_2:E": [271166n, 50310n] });
  }
});

test("a split refund is refused when its selected charges cannot carry the tax", () => {
  const o = newOrder("engine-insufficient");
  for (const cmd of [
    { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 100n, tax: 20n }] },
    { type: "pay", key: "pay", ref: "pi_1", amount: 100n, tax: 20n, taxOwner: "stripe_kept" },
    { type: "edit", key: "edit", editId: "edit", changes: [{ line: "E", qty: 1n, amount: 90n, tax: 15n }] },
    { type: "pay", key: "link", ref: "pi_2", amount: 90n, tax: 15n, taxOwner: "engine", taxTxn: "tx_2" },
    { type: "tax", key: "fact", facts: [{ owner: "engine", txn: "tx_2", ref: "E", amount: 90n, tax: 15n, id: "fE" }] },
  ]) assert.equal(append(o, cmd).refused, undefined);
  const legs = [{ tender: "stripe", ref: "pi_1", amount: 10n }, { tender: "stripe", ref: "pi_2", amount: 90n }];
  for (const order of permutations(legs)) {
    const r = plan({ type: "refund", key: "refund", refundId: "refund", G: 0n, lines: [{ line: "A", qty: 1n }], legs: order }, o.header, o.entries, o.flags);
    assert.equal(r.refused?.code, "stripe_tax_split");
  }
});

describe("malformed commands are refusals (P3)", () => {
  const h = newOrder("bad").header;
  test("plan(null) and a non-object are bad_command", () => {
    for (const cmd of [null, undefined, 7, "refund"]) assert.equal(plan(cmd as unknown as Command, h, [], []).refused?.code, "bad_command", String(cmd));
  });
  test("an inherited property name as the type is bad_command", () => {
    for (const type of ["constructor", "toString", "__proto__", "hasOwnProperty"]) assert.equal(plan({ type, key: "k" }, h, [], []).refused?.code, "bad_command", type);
  });
  test("dispute_close with an unknown or pending outcome is refused and keeps the reserve; a later lost close records the loss", () => {
    const o = newOrder("dispute");
    append(o, { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 100n }] });
    append(o, { type: "pay", key: "pay", ref: "pi_1", amount: 100n });
    append(o, { type: "dispute_open", key: "dopen", ref: "pi_1", amount: 100n, disputeId: "dp_1" });
    for (const outcome of ["pending", "warning_closed", ""]) {
      const r = append(o, { type: "dispute_close", key: `dclose:${outcome}`, disputeId: "dp_1", outcome });
      assert.equal(r.refused?.code, "bad_command", outcome);
    }
    assert.equal(derive(o.header, o.entries).reserved, 100n, "the reserve stays");
    assert.equal(append(o, { type: "dispute_close", key: "dclose", disputeId: "dp_1", outcome: "lost" }).refused, undefined);
    const d = derive(o.header, o.entries);
    assert.deepEqual([d.disputed, d.refundable], [100n, 0n]);
  });
});
