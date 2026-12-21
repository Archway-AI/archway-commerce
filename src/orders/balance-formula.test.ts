// Rule 3 of TAXREC1: the order's balance has one definition (docs/order-edit-and-risk-contracts.md, "The order's balance: one formula").
// Each case is one order history, written once as steps. The steps drive both the money ledger's planner (src/money/ledger.ts, through the
// case harness of src/money/ledger-cases.ts; the ledger has no writer and this test adds none) and the edit balance's arithmetic
// (timelineMoney and owedAtTotal in src/orders/edit-balance.ts, the code balanceAtTotal runs). The test asserts the two balances are equal after
// every step: the edit balance's owed against the ledger's position (owed plus what pending refunds hold).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { OrderEditChange } from "../db/schema.ts";
import { makeCtx, refused, run } from "../money/ledger-cases.ts";
import { derive } from "../money/ledger.ts";
import { owedAtTotal, timelineMoney } from "./edit-balance.ts";
import type { TimelineInput } from "./edit-balance.ts";

type Step =
  /** The order as placed: its lines (value tax included) and shipping. */
  | { do: "place"; lines: { line: string; qty: bigint; amount: bigint; tax?: bigint }[]; shipping?: bigint }
  /** Money in. `listed`: a sale, capture or manual payment transaction (moneyTimeline reads those); a payment that is not (store credit on a
   *  renewal's invoice) is only in captured_minor, which counts it from the start. */
  | { do: "pay"; amount: bigint; tender?: string; listed?: boolean }
  /** An edit: each change is one line's signed money, tax included. */
  | { do: "edit"; changes: { line: string; qty: bigint; amount: bigint; tax?: bigint }[] }
  /** A refund by amount (goodwill, or the credit an edit left), paid back on the payment it names. */
  | { do: "refund"; amount: bigint; tender?: string }
  /** A Stripe refund that is still pending: the ledger reserves it, the edit balance counts it as a refund not yet booked. */
  | { do: "pending"; amount: bigint }
  /** The pending refund above, booked. */
  | { do: "book" }
  /** A refund of units of one line, at what they are worth. */
  | { do: "refundLines"; line: string; qty: bigint; amount: bigint }
  /** A return receives units of one line, worth `credit`. */
  | { do: "receive"; returnId: string; line: string; qty: bigint; credit: bigint }
  /** The return's refund: its units, at what they are worth, named by the return. */
  | { do: "refundReturn"; returnId: string; line: string; qty: bigint; amount: bigint };

const PLACE_TAX_OWNER: Record<string, string | null> = {};

/**
 * Runs `steps` both ways and returns the two balances after every step. An edit's time is the database clock's (money-clock.ts); a payment's and
 * a refund's are the application's, `appSkewMs` away from it. The order lock numbers each edit and refund (write_seq) in the order of the steps.
 */
export function bothWays(name: string, steps: Step[], appSkewMs = 0): { step: string; ledger: bigint; edit: bigint; receivedUnrefunded: bigint; room: bigint; netPaid: bigint }[] {
  const c = makeCtx(name);
  const input: TimelineInput = { order: { totalMinor: 0n, capturedMinor: 0n, status: "open" }, edits: [], payments: [], refunds: [], returnedAdded: new Map() };
  let refundedSucceeded = 0n;
  let editTotal = 0n;
  let pending: { key: string; scope: number; amount: bigint } | null = null;
  let clock = Date.UTC(2026, 11, 1);
  const at = () => new Date((clock += 1000));
  const appAt = () => new Date((clock += 1000) + appSkewMs);
  let writeSeq = 0n;
  const seq = () => ++writeSeq;
  let n = 0;
  const out: { step: string; ledger: bigint; edit: bigint; receivedUnrefunded: bigint; room: bigint; netPaid: bigint }[] = [];
  // Condition 10 of docs/money-ledger-step1.md: the credit of received units no refund has paid yet. The ledger books it when the return is
  // received (return_credit); the edit balance reserves it apart (protectReturnCredits) and counts it only when the return's refund is made.
  const received = new Map<string, bigint>();
  for (const s of steps) {
    const key = `${s.do}${++n}`;
    switch (s.do) {
      case "place":
        run(c, { type: "place", key, lines: s.lines.map((l) => ({ line: l.line, qty: l.qty, amount: l.amount, tax: l.tax ?? 0n })), ...(s.shipping ? { shipping: { amount: s.shipping } } : {}) });
        input.order.totalMinor = s.lines.reduce((a, l) => a + l.amount, s.shipping ?? 0n);
        break;
      case "pay": {
        const tender = s.tender ?? "manual";
        run(c, { type: "pay", key, ref: `pay_${tender}`, tender, amount: s.amount, ...(PLACE_TAX_OWNER[name] ? { taxOwner: PLACE_TAX_OWNER[name] } : {}) });
        input.order.capturedMinor += s.amount;
        if (s.listed ?? true) input.payments.push({ id: key, seq: seq(), at: appAt(), amount: s.amount, placement: false });
        break;
      }
      case "edit": {
        run(c, { type: "edit", key, editId: key, changes: s.changes.map((x) => ({ line: x.line, qty: x.qty, amount: x.amount, tax: x.tax ?? 0n })) });
        const amount = s.changes.reduce((a, x) => a + x.amount, 0n);
        editTotal += amount;
        const changes = s.changes.map((x) => ({ op: x.qty < 0n ? "set_quantity" : "add", lineId: x.line, variantId: null, title: x.line, fromQuantity: 0, toQuantity: 0,
          unitPriceMinor: "0", grossMinor: String(x.amount), taxChangeMinor: String(x.tax ?? 0n) }) as OrderEditChange);
        input.edits.push({ id: key, seq: seq(), at: at(), amount, changes, absorbed: 0n });
        break;
      }
      case "refund": {
        const tender = s.tender ?? "manual";
        run(c, { type: "refund", key, refundId: key, legs: [{ tender, ref: `pay_${tender}`, amount: s.amount }], G: s.amount });
        input.refunds.push({ id: key, seq: seq(), at: appAt(), base: false, askedSeq: null, returnId: null, amount: s.amount });
        refundedSucceeded += s.amount;
        break;
      }
      case "pending": {
        const p = run(c, { type: "refund", key, refundId: key, legs: [{ tender: "stripe", ref: "pay_stripe", amount: s.amount }], G: s.amount });
        pending = { key, scope: p.entries[0].group_seq, amount: s.amount };
        input.refunds.push({ id: key, seq: seq(), at: appAt(), base: false, askedSeq: null, returnId: null, amount: s.amount });
        break;
      }
      case "book": {
        assert.ok(pending, "a booking needs a pending refund");
        run(c, { type: "book_refund", key, scope: pending.scope, ref: "pay_stripe", refundId: pending.key });
        refundedSucceeded += pending.amount;
        pending = null;
        break;
      }
      case "refundLines":
        run(c, { type: "refund", key, refundId: key, lines: [{ line: s.line, qty: s.qty }], legs: [{ tender: "manual", ref: "pay_manual", amount: s.amount }], G: 0n });
        input.refunds.push({ id: key, seq: seq(), at: appAt(), base: false, askedSeq: null, returnId: null, amount: s.amount, priced: s.amount, lines: [{ lineId: s.line, gross: s.amount }] });
        refundedSucceeded += s.amount;
        break;
      case "receive":
        run(c, { type: "return_receive", key, returnId: s.returnId, gen: 0, lines: [{ line: s.line, qty: s.qty }] });
        received.set(s.returnId, s.credit);
        break;
      case "refundReturn":
        run(c, { type: "refund", key, refundId: key, returnId: s.returnId, gen: 0, lines: [{ line: s.line, qty: s.qty }], legs: [{ tender: "manual", ref: "pay_manual", amount: s.amount }], G: 0n });
        input.refunds.push({ id: key, seq: seq(), at: appAt(), base: false, askedSeq: null, returnId: s.returnId, amount: s.amount });
        refundedSucceeded += s.amount;
        received.delete(s.returnId);
        break;
    }
    const { applied, refundable } = timelineMoney(input);
    const edit = owedAtTotal(input.order.totalMinor + editTotal, { capturedMinor: input.order.capturedMinor, refundedMinor: refundedSucceeded }, applied, pending?.amount ?? 0n);
    const ledgerState = derive(c.o.header, c.o.entries);
    out.push({ step: key, ledger: ledgerState.position, edit, receivedUnrefunded: [...received.values()].reduce((a, x) => a + x, 0n), room: refundable, netPaid: ledgerState.netPaid });
  }
  return out;
}

const B = (qty: bigint, unit = 1000n, tax = 0n) => ({ line: "B", qty, amount: qty * unit, tax: qty * tax });
const placed = (total = 2000n): Step[] => [{ do: "place", lines: [B(total / 1000n)] }, { do: "pay", amount: total }];

export const CASES: Record<string, Step[]> = {
  "placed and paid": placed(),
  "placed, not paid": [{ do: "place", lines: [B(2n)] }],
  "part paid": [{ do: "place", lines: [B(2n)] }, { do: "pay", amount: 1200n }],
  "with shipping": [{ do: "place", lines: [B(1n)], shipping: 500n }, { do: "pay", amount: 1500n }],
  "goodwill refund": [...placed(), { do: "refund", amount: 300n }],
  "partly refunded twice": [...placed(), { do: "refund", amount: 300n }, { do: "refund", amount: 200n }],
  "fully refunded by amount": [...placed(), { do: "refund", amount: 2000n }],
  "item refund": [...placed(), { do: "refundLines", line: "B", qty: 1n, amount: 1000n }],
  "item refund of both units": [...placed(), { do: "refundLines", line: "B", qty: 2n, amount: 2000n }],
  "edit cuts a unit: credit": [...placed(), { do: "edit", changes: [B(-1n)] }],
  "edit cut, credit refunded": [...placed(), { do: "edit", changes: [B(-1n)] }, { do: "refund", amount: 1000n }],
  "edit cut, part of the credit refunded": [...placed(), { do: "edit", changes: [B(-1n)] }, { do: "refund", amount: 400n }],
  "edit cut, refund beyond the credit": [...placed(), { do: "edit", changes: [B(-1n)] }, { do: "refund", amount: 1300n }],
  "edit raises: owed": [...placed(), { do: "edit", changes: [{ line: "A", qty: 1n, amount: 700n }] }],
  "edit raises, paid by link": [...placed(), { do: "edit", changes: [{ line: "A", qty: 1n, amount: 700n }] }, { do: "pay", amount: 700n }],
  "edit raises, part paid": [...placed(), { do: "edit", changes: [{ line: "A", qty: 1n, amount: 700n }] }, { do: "pay", amount: 300n }],
  "partly refunded order that an edit raises": [...placed(), { do: "refund", amount: 500n }, { do: "edit", changes: [{ line: "A", qty: 1n, amount: 700n }] }],
  "partly refunded order, raised, then paid": [...placed(), { do: "refund", amount: 500n }, { do: "edit", changes: [{ line: "A", qty: 1n, amount: 700n }] }, { do: "pay", amount: 700n }],
  "refunded order that an edit raises, then paid": [...placed(), { do: "refund", amount: 2000n }, { do: "edit", changes: [{ line: "A", qty: 1n, amount: 700n }] }, { do: "pay", amount: 700n }],
  "swap: cut then add in one edit, paid": [...placed(), { do: "edit", changes: [B(-1n), { line: "A", qty: 1n, amount: 1500n }] }, { do: "pay", amount: 500n }],
  "swap that leaves credit": [...placed(), { do: "edit", changes: [B(-1n), { line: "A", qty: 1n, amount: 600n }] }],
  "swap that leaves credit, refunded": [...placed(), { do: "edit", changes: [B(-1n), { line: "A", qty: 1n, amount: 600n }] }, { do: "refund", amount: 400n }],
  "two edits: cut then add (the credit is spent)": [...placed(), { do: "edit", changes: [B(-1n)] }, { do: "edit", changes: [{ line: "A", qty: 1n, amount: 600n }] }],
  "two edits, the rest refunded": [...placed(), { do: "edit", changes: [B(-1n)] }, { do: "edit", changes: [{ line: "A", qty: 1n, amount: 600n }] }, { do: "refund", amount: 400n }],
  "pending Stripe refund of the credit": [{ do: "place", lines: [B(2n)] }, { do: "pay", amount: 2000n, tender: "stripe" }, { do: "edit", changes: [B(-1n)] }, { do: "pending", amount: 1000n }],
  "pending Stripe refund, booked": [{ do: "place", lines: [B(2n)] }, { do: "pay", amount: 2000n, tender: "stripe" }, { do: "edit", changes: [B(-1n)] }, { do: "pending", amount: 1000n }, { do: "book" }],
  "pending goodwill refund": [{ do: "place", lines: [B(2n)] }, { do: "pay", amount: 2000n, tender: "stripe" }, { do: "pending", amount: 250n }, { do: "book" }],
  "credit-paid renewal": [{ do: "place", lines: [B(1n, 900n)] }, { do: "pay", amount: 500n, tender: "store_credit", listed: false }, { do: "pay", amount: 400n, tender: "stripe" }],
  "credit-paid renewal, edited down": [{ do: "place", lines: [B(1n, 900n)] }, { do: "pay", amount: 500n, tender: "store_credit", listed: false }, { do: "pay", amount: 400n, tender: "stripe" }, { do: "edit", changes: [{ line: "B", qty: 0n, amount: -200n }] }],
  "credit-paid renewal, edited up and paid": [{ do: "place", lines: [B(1n, 900n)] }, { do: "pay", amount: 500n, tender: "store_credit", listed: false }, { do: "pay", amount: 400n, tender: "stripe" }, { do: "edit", changes: [{ line: "A", qty: 1n, amount: 300n }] }, { do: "pay", amount: 300n }],
  "placed before Stripe Tax (tax on the lines, no Stripe Tax owner)": [{ do: "place", lines: [B(2n, 1130n, 130n)] }, { do: "pay", amount: 2260n }],
  "placed before Stripe Tax, edited down": [{ do: "place", lines: [B(2n, 1130n, 130n)] }, { do: "pay", amount: 2260n }, { do: "edit", changes: [{ line: "B", qty: -1n, amount: -1130n, tax: -130n }] }],
  "placed before Stripe Tax, edited down, credit refunded": [{ do: "place", lines: [B(2n, 1130n, 130n)] }, { do: "pay", amount: 2260n }, { do: "edit", changes: [{ line: "B", qty: -1n, amount: -1130n, tax: -130n }] }, { do: "refund", amount: 1130n }],
  "taxed order, edit adds a taxed line": [{ do: "place", lines: [B(1n, 1130n, 130n)] }, { do: "pay", amount: 1130n }, { do: "edit", changes: [{ line: "A", qty: 1n, amount: 2260n, tax: 260n }] }, { do: "pay", amount: 2260n }],
  "overpaid edit link": [...placed(), { do: "edit", changes: [{ line: "A", qty: 1n, amount: 300n }] }, { do: "pay", amount: 500n }],
  "credit beyond net paid": [...placed(), { do: "refund", amount: 1500n }, { do: "edit", changes: [B(-2n)] }],
  "return-linked refund": [...placed(), { do: "receive", returnId: "ret1", line: "B", qty: 1n, credit: 1000n }, { do: "refundReturn", returnId: "ret1", line: "B", qty: 1n, amount: 1000n }],
  "return of both units, refunded": [...placed(), { do: "receive", returnId: "ret1", line: "B", qty: 2n, credit: 2000n }, { do: "refundReturn", returnId: "ret1", line: "B", qty: 2n, amount: 2000n }],
  "return-linked refund after an edit raised the order and was paid": [...placed(), { do: "edit", changes: [{ line: "A", qty: 1n, amount: 700n }] }, { do: "pay", amount: 700n },
    { do: "receive", returnId: "ret1", line: "B", qty: 1n, credit: 1000n }, { do: "refundReturn", returnId: "ret1", line: "B", qty: 1n, amount: 1000n }],
  "unpaid order edited down": [{ do: "place", lines: [B(2n)] }, { do: "edit", changes: [B(-1n)] }],
  // Ruling 2 (Mike): refunding a line an edit added gives back the credit it spent, once; the refund settles no other credit.
  "edit adds a line, paid, the added line refunded by item": [...placed(), { do: "edit", changes: [{ line: "A", qty: 1n, amount: 700n }] }, { do: "pay", amount: 700n },
    { do: "refundLines", line: "A", qty: 1n, amount: 700n }],
  "swap that leaves credit, the added line refunded by item": [...placed(), { do: "edit", changes: [B(-1n), { line: "A", qty: 1n, amount: 600n }] },
    { do: "refundLines", line: "A", qty: 1n, amount: 600n }],
  "swap paid, the added line refunded one unit at a time": [...placed(), { do: "edit", changes: [B(-1n), { line: "A", qty: 2n, amount: 3000n }] }, { do: "pay", amount: 2000n },
    { do: "refundLines", line: "A", qty: 1n, amount: 1500n }, { do: "refundLines", line: "A", qty: 1n, amount: 1500n }],
};

describe("one balance formula: the edit balance and the money ledger agree (TAXREC1 rule 3)", () => {
  test("there are at least 30 shared cases", () => assert.ok(Object.keys(CASES).length >= 30, `${Object.keys(CASES).length} cases`));
  for (const [name, steps] of Object.entries(CASES)) {
    test(name, () => {
      for (const { step, ledger, edit, receivedUnrefunded } of bothWays(name, steps)) {
        // Equal, except for the credit of a received return not yet refunded (condition 10): pinned, so a change to either side shows here.
        assert.equal(edit - receivedUnrefunded, ledger, `after ${step}: edit balance ${edit}, ledger position ${ledger}, received and not refunded ${receivedUnrefunded}`);
      }
    });
  }
});

describe("ruling 2: refunding a line an edit added releases the credit it spent, once", () => {
  const last = (name: string) => bothWays(name, CASES[name]).at(-1)!;
  test("swap that leaves 400 credit, the added line (600) refunded: 400 stays refundable and nothing stays locked", () => {
    const end = last("swap that leaves credit, the added line refunded by item");
    // Current total 2000 - 1000 + 600 - 600 = 1000 against 1400 net paid.
    assert.deepEqual({ owed: end.edit, ledger: end.ledger, room: end.room, netPaid: end.netPaid }, { owed: -400n, ledger: -400n, room: 1400n, netPaid: 1400n });
  });
  test("swap paid by link, the added line refunded one unit then the other: the room is the whole net paid after each", () => {
    const steps = bothWays("ruling2-units", CASES["swap paid, the added line refunded one unit at a time"]);
    // Placed 2000, swap B (1000) for 2 x A (3000) spends the 1000 credit, the link pays 2000; each A unit refunded at 1500.
    assert.deepEqual(steps.slice(-2).map((s) => ({ owed: s.edit, room: s.room, netPaid: s.netPaid })), [
      { owed: 0n, room: 2500n, netPaid: 2500n },
      { owed: 0n, room: 1000n, netPaid: 1000n },
    ]);
  });
  test("a second refund of the same units is refused, so the credit comes back once", () => {
    const c = makeCtx("ruling2-twice");
    run(c, { type: "place", key: "place", lines: [{ line: "B", qty: 2n, amount: 2000n }] });
    run(c, { type: "pay", key: "pay", ref: "pay_manual", tender: "manual", amount: 2000n });
    run(c, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: -1n, amount: -1000n }, { line: "A", qty: 1n, amount: 1500n }] });
    run(c, { type: "pay", key: "pay2", ref: "pay_link", tender: "manual", amount: 500n });
    run(c, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "A", qty: 1n }], legs: [{ tender: "manual", ref: "pay_manual", amount: 1500n }], G: 0n });
    assert.equal(refused(c, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "A", qty: 1n }], legs: [{ tender: "manual", ref: "pay_manual", amount: 1500n }], G: 0n }), "P4_line");
    assert.deepEqual([derive(c.o.header, c.o.entries).owed, derive(c.o.header, c.o.entries).netPaid], [0n, 1000n]);
  });
});

describe("the edit balance does not depend on the application clock agreeing with the database clock", () => {
  for (const skewMs of [3000, -3000]) {
    for (const [name, steps] of Object.entries(CASES)) {
      test(`${name}, application clock ${skewMs / 1000}s`, () => {
        const unskewed = bothWays(name, steps).map(({ step, edit }) => ({ step, edit }));
        assert.deepEqual(bothWays(name, steps, skewMs).map(({ step, edit }) => ({ step, edit })), unskewed);
      });
    }
  }
});
