// The paid-units function on its own, with no database: facts in, paid units, paid value and what is left out. B is 10.00; every case is one line of it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { absorbCuts, absorbedByRefund, absorbedOf, absorbRoomMinor, derivePaidLine, liveEdits, owedUnitsOf } from "./paid-units.ts";
import type { CutAbsorption, EditFact, LineMoneyFacts } from "./paid-units.ts";

const sale = { units: 3, unitPriceMinor: 1000n, discountMinor: 0n, taxMinor: 0n };
const facts = (o: Partial<LineMoneyFacts> = {}): LineMoneyFacts => ({
  sale, editChanges: { unitsNow: null, editDiscountMinor: 0n, absorbedUnits: 0 }, owedUnits: 0, unitsRefunded: 0, unitsClaimed: 0, cashRefundedMinor: 0n, ...o,
});
const edit = (id: string, at: number, diff: bigint, paid: bigint, from: number, to: number, absorbed?: CutAbsorption[], lineId = "b"): EditFact => ({
  id, createdAt: new Date(at), priceDifferenceMinor: diff, paidMinor: paid, changes: [{ lineId, fromQuantity: from, toQuantity: to, unitPriceMinor: "1000", ...(absorbed ? { absorbed } : {}) }],
});
const took = (refundId: string, units: number): CutAbsorption => ({ refundId, units, unitMinor: "1000" });

test("a line as sold: three paid units worth 30.00, all refundable", () => {
  const l = derivePaidLine(facts());
  assert.deepEqual([l.paidUnits, l.refundableUnits, l.paidValueMinor, l.refundableValueMinor], [3, 3, 3000n, 3000n]);
});

test("a raise that is owed: the line is not refundable and its paid units are the ones it had", () => {
  const l = derivePaidLine(facts({ editChanges: { unitsNow: 5, editDiscountMinor: 0n, absorbedUnits: 0 }, owedUnits: 2 }));
  assert.deepEqual([l.owed, l.paidUnits, l.refundableUnits, l.paidValueMinor], [true, 3, 0, 3000n]);
});

test("a raise that was paid: five paid units, five refundable", () => {
  const l = derivePaidLine(facts({ editChanges: { unitsNow: 5, editDiscountMinor: 0n, absorbedUnits: 0 } }));
  assert.deepEqual([l.owed, l.paidUnits, l.refundableUnits, l.paidValueMinor], [false, 5, 5, 5000n]);
});

test("Opus A and B: a cut that took off units a line refund had paid back leaves the last paid units", () => {
  // Refunded 2 of 3 (20.00), the cut to 1 absorbed both.
  const a = derivePaidLine(facts({ editChanges: { unitsNow: 1, editDiscountMinor: 0n, absorbedUnits: 2 }, unitsRefunded: 2, cashRefundedMinor: 2000n }));
  assert.deepEqual([a.paidUnits, a.refundableUnits, a.refundableValueMinor], [3, 1, 1000n]);
  // The cut to 2 absorbed one.
  const b = derivePaidLine(facts({ editChanges: { unitsNow: 2, editDiscountMinor: 0n, absorbedUnits: 1 }, unitsRefunded: 2, cashRefundedMinor: 2000n }));
  assert.deepEqual([b.paidUnits, b.refundableUnits, b.refundableValueMinor], [3, 1, 1000n]);
});

test("a cut that absorbed nothing: units refunded still use up the line", () => {
  const l = derivePaidLine(facts({ editChanges: { unitsNow: 1, editDiscountMinor: 0n, absorbedUnits: 0 }, unitsRefunded: 1, cashRefundedMinor: 1000n }));
  assert.deepEqual([l.refundableUnits, l.refundableValueMinor], [0, 0n]);
});

test("an edit's discount is part of the value (2 units, 5.00 off: 15.00, 7.50 a unit)", () => {
  const l = derivePaidLine(facts({ sale: { ...sale, units: 2 }, editChanges: { unitsNow: null, editDiscountMinor: 500n, absorbedUnits: 0 } }));
  assert.equal(l.paidValueMinor, 1500n);
  assert.equal(derivePaidLine(facts({ sale: { ...sale, units: 2 }, editChanges: { unitsNow: null, editDiscountMinor: 500n, absorbedUnits: 0 }, unitsRefunded: 1, cashRefundedMinor: 750n })).refundableValueMinor, 750n);
});

test("a line cut to 0 after its units were refunded is still worth what was paid for the units the cut took", () => {
  const l = derivePaidLine(facts({ sale: { ...sale, units: 2 }, editChanges: { unitsNow: 0, editDiscountMinor: 0n, absorbedUnits: 2 }, unitsRefunded: 2, cashRefundedMinor: 2000n }));
  assert.deepEqual([l.ordered, l.paidUnits, l.paidValueMinor, l.refundableUnits], [0, 2, 2000n, 0]);
});

test("units given to an exchange are not refundable in cash", () => {
  const l = derivePaidLine(facts({ unitsClaimed: 1 }));
  assert.deepEqual([l.refundableUnits, l.refundableValueMinor], [2, 2000n]);
});

test("owed raises: while anything is owed, every raise its own edit did not pay for is unpaid, the older one too", () => {
  assert.deepEqual([...owedUnitsOf(0n, [edit("e1", 1, 2000n, 2000n, 1, 3), edit("e2", 2, 1000n, 0n, 3, 4)])], [["b", 1]]);
  assert.deepEqual([...owedUnitsOf(0n, [edit("e1", 1, 2000n, 0n, 1, 3, undefined, "a"), edit("e2", 2, 500n, 0n, 3, 4)])].sort(), [["a", 2], ["b", 1]], "the unpaid flag is not on the newest raise alone");
  assert.deepEqual([...owedUnitsOf(0n, [edit("e1", 1, 2000n, 2000n, 1, 3)])], []);
  assert.deepEqual([...owedUnitsOf(2000n, [edit("e1", 1, 2000n, 0n, 1, 3)])], [], "a manual payment of the order took it");
});

test("a cut's credit paid out in cash no longer offsets a raise made after it", () => {
  const edits = [edit("e1", 1, -1000n, 0n, 3, 2), edit("e2", 2, 1000n, 0n, 2, 3)];
  assert.deepEqual([...owedUnitsOf(0n, edits)], [], "the credit offsets it while it is unpaid");
  assert.deepEqual([...owedUnitsOf(0n, edits, 1000n)], [["b", 1]]);
});

test("a cut's credit for units a refund had already paid back offsets no raise", () => {
  const cut = edit("e1", 1, -2000n, 0n, 4, 2, [took("r1", 2)]);
  const raise = edit("e2", 2, 2000n, 0n, 1, 2, undefined, "a");
  assert.deepEqual([...owedUnitsOf(0n, [cut, raise])], [["a", 1]]);
  assert.deepEqual([...owedUnitsOf(0n, [edit("e1", 1, -2000n, 0n, 4, 2), raise])], [], "the same cut with nothing absorbed: its credit pays the raise");
});

test("an absorbed cut counts only while the refund it stood on is live, and never beyond its quantity", () => {
  const cut = edit("e1", 1, -2000n, 0n, 4, 2, [took("r1", 2)]);
  const live = (qty: number) => absorbedOf(liveEdits([cut], [{ refundId: "r1", lineId: "b", quantity: qty }]));
  assert.deepEqual([...live(2)], [["b", 2]]);
  assert.deepEqual([...live(1)], [["b", 1]], "a refund line of one unit holds one");
  assert.deepEqual([...absorbedOf(liveEdits([cut], []))], [], "the refund failed: nothing was paid back, nothing is absorbed");
  assert.deepEqual([...absorbedOf(liveEdits([cut], [{ refundId: "r2", lineId: "b", quantity: 2 }]))], [], "a refund made after the cut is not one the cut stood on");
});

test("a cut absorbs no more than it took, than the live refunds on the line hold, or than the order's refunds hold", () => {
  const room = absorbRoomMinor({ totalMinor: 3500n, exchangePaidMinor: 0n, capturedMinor: 3500n, refundedMinor: 2000n }, []);
  assert.equal(room, 2000n);
  const units = (m: Map<string, CutAbsorption[]>) => [...m].map(([id, rows]) => [id, rows.map((r) => `${r.refundId}x${r.units}`).join()]);
  const refunds = [{ refundId: "r1", lineId: "b", quantity: 1 }, { refundId: "r2", lineId: "b", quantity: 1 }];
  assert.deepEqual(units(absorbCuts([{ lineId: "b", cutUnits: 2, cutMinor: 2000n }], refunds, new Map(), room)), [["b", "r1x1,r2x1"]], "oldest refund first");
  assert.deepEqual(units(absorbCuts([{ lineId: "b", cutUnits: 3, cutMinor: 3000n }], refunds, new Map(), room)), [["b", "r1x1,r2x1"]]);
  assert.deepEqual(units(absorbCuts([{ lineId: "b", cutUnits: 2, cutMinor: 2000n }], refunds, new Map(), 1000n)), [["b", "r1x1"]]);
  const before = absorbedByRefund([edit("e0", 0, -2000n, 0n, 4, 2, [took("r1", 1), took("r2", 1)])]);
  assert.deepEqual(units(absorbCuts([{ lineId: "b", cutUnits: 2, cutMinor: 2000n }], refunds, before, room)), [], "an earlier cut took them");
});
