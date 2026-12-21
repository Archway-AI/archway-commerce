// owedAfter, the replay behind every order balance (edit-balance.ts), on its own: no database. OWEDFIX2 fixed two cases VOWEDFIX1 found
// (a credit the customer no longer has, and legacy rows whose order is unknown) and checks the replay against a model written here.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { owedAfter } from "./edit-balance.ts";
import type { MoneyWrite } from "./edit-balance.ts";

const at = (ms: number) => new Date(Date.UTC(2026, 11, 1) + ms);
const edit = (seq: bigint | null, changeMinor: bigint, paidMinor = 0n, ms = 0): MoneyWrite => ({ seq, at: at(ms), kind: "edit", changeMinor, paidMinor });
const refund = (seq: bigint | null, amountMinor: bigint, ms = 0): MoneyWrite => ({ seq, at: at(ms), kind: "refund", amountMinor });

describe("owedAfter keeps only the credit the customer still has", () => {
  test("receipt 100 refunded in full by amount, all of it removed, a new item of 60 added: 60 owed", () => {
    // The refund settled nothing, so net paid is 0 and removing the 100 leaves no credit to carry into the new item.
    assert.equal(owedAfter(0n, [refund(1n, 100n), edit(2n, -100n), edit(3n, 60n)], 0n), 60n);
    assert.equal(owedAfter(0n, [refund(1n, 100n), edit(2n, -100n)], 0n, 60n), 60n, "the same new item staged on the edit screen");
  });

  test("a credit bound by net paid at the time still grows once the customer pays again", () => {
    // Paid 100, goodwill 80 (net 20), cut 100 (credit 20, not 100), raise 50 paid in full (net 70), cut 50: credit 70.
    assert.equal(owedAfter(0n, [refund(1n, 80n), edit(2n, -100n), edit(3n, 50n, 50n), edit(4n, -50n)], 70n), -70n);
  });
});

describe("owedAfter on rows written before db/0517 (null write_seq)", () => {
  // Captured 2500, a cut of 1000 written first and a refund of 600 second. A refund takes its timestamp from the transaction and an edit from the
  // application clock, so the timestamps cannot order the two: the refund is taken to have settled the cut, and 400 stays refundable.
  for (const [name, ms] of [["earlier than", -1000], ["equal to", 0], ["later than", 1000]] as const) {
    test(`a refund whose timestamp is ${name} the cut's settles the cut: 400 refundable`, () => {
      assert.equal(owedAfter(0n, [edit(null, -1000n), refund(null, 600n, ms)], 1900n), -400n);
      assert.equal(owedAfter(0n, [refund(null, 600n, ms), edit(null, -1000n)], 1900n), -400n, "whatever order the rows arrive in");
    });
  }

  test("numbered rows keep their write_seq order, and a null row counts before a numbered one", () => {
    assert.equal(owedAfter(0n, [refund(1n, 600n), edit(2n, -1000n)], 1900n), -1000n, "a refund numbered first is goodwill");
    assert.equal(owedAfter(0n, [refund(5n, 600n), edit(null, -1000n)], 1900n), -400n, "a null cut came before the numbered refund");
    assert.equal(owedAfter(0n, [edit(5n, -1000n), refund(null, 600n)], 1900n), -1000n, "a null refund came before the numbered cut");
  });
});

describe("owedAfter still gives every balance the VOWEDFIX1 walks measured", () => {
  /** The balance after each prefix of `writes` (numbered in the order given), with net paid at that point. */
  const after = (placed: bigint, writes: MoneyWrite[]) => writes.map((_, i) => {
    const done = writes.slice(0, i + 1).map((w, j) => ({ ...w, seq: BigInt(j + 1) }));
    const paid = done.reduce((n, w) => (w.kind === "edit" ? n + w.paidMinor : n - w.amountMinor), placed);
    return owedAfter(0n, done, paid);
  });
  const E1 = edit(0n, -1000n), E2 = edit(0n, 700n), R1 = refund(0n, 400n), R2 = refund(0n, 300n);
  const walks: [string, bigint, MoneyWrite[], bigint[]][] = [
    ["1: refund 201, then a free line", 534n, [refund(0n, 201n), edit(0n, 0n)], [0n, 0n]],
    ["2: cut 1000, refund 1000, refund 301", 3500n, [edit(0n, -1000n), refund(0n, 1000n), refund(0n, 301n)], [-1000n, 0n, 0n]],
    ["2: refund larger than the cut", 3500n, [edit(0n, -1000n), refund(0n, 1401n)], [-1000n, 0n]],
    ["3: paid raise, goodwill, refund 700, a new 400 item paid", 3500n, [edit(0n, 700n, 700n), refund(0n, 300n), refund(0n, 700n), edit(0n, 400n), edit(0n, 0n, 400n)], [0n, 0n, 0n, 400n, 0n]],
    ["4: E1 R1 E2 R2", 3500n, [E1, R1, E2, R2], [-1000n, -600n, 100n, 100n]],
    ["4: R1 E1 R2 E2", 3500n, [R1, E1, R2, E2], [0n, -1000n, -700n, 0n]],
    ["4: E1 E2 R1 R2", 3500n, [E1, E2, R1, R2], [-1000n, -300n, 0n, 0n]],
    ["4: R1 R2 E1 E2", 3500n, [R1, R2, E1, E2], [0n, 0n, -1000n, -300n]],
    ["7: full refund, then a raise of 2000, paid", 2500n, [refund(0n, 2500n), edit(0n, 2000n), edit(0n, 0n, 2000n)], [0n, 2000n, 0n]],
    ["7: gift card and Stripe, refund 700, a 200 edit paid", 1500n, [refund(0n, 700n), edit(0n, 200n), edit(0n, 0n, 200n)], [0n, 200n, 0n]],
    ["8: goodwill 123, then a raise of 2000", 3500n, [refund(0n, 123n), edit(0n, 2000n)], [0n, 2000n]],
    ["8: two independent additions", 3500n, [edit(0n, 1000n), edit(0n, 2000n), edit(0n, 0n, 3000n)], [1000n, 3000n, 0n]],
  ];
  for (const [name, placed, writes, want] of walks) test(`walk ${name}: ${want.join(", ")}`, () => assert.deepEqual(after(placed, writes), want));
});

/** mulberry32: a small seeded generator, so a failing case reproduces from its index. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)] };
}

type Step = { kind: "edit"; diff: number; paid: number } | { kind: "refund"; amount: number };

/**
 * The reference model, kept apart from owedAfter's single running balance. It holds two numbers: what the customer is charged for the content
 * (net of goodwill) and what they have net paid. The balance is the charge less net paid. A refund settles an open edit credit (net paid above
 * the charge) and no more; the rest of it is goodwill and lowers the charge as much as it lowers net paid. A credit is never larger than net
 * paid at that moment, which is the same as saying the charge never goes below 0.
 */
function model(placed: number, steps: Step[]): number {
  let charge = placed;
  let paid = placed;
  for (const s of steps) {
    if (s.kind === "edit") {
      charge += s.diff;
      paid += s.paid;
    } else {
      const credit = Math.max(paid - charge, 0);
      const goodwill = s.amount - Math.min(s.amount, credit);
      paid -= s.amount;
      charge -= goodwill;
    }
    charge = Math.max(charge, 0);
  }
  return charge - paid;
}

/** A timeline of up to 6 writes the engine could make: content never below 0, a refund never above net paid, an edit paid in full or not at all. */
function timeline(r: ReturnType<typeof rng>) {
  const placed = r.int(1, 30) * 100;
  let content = placed;
  let paid = placed;
  const steps: Step[] = [];
  for (let i = r.int(1, 6); i > 0; i--) {
    const owedNow = model(placed, steps);
    const kind = r.pick(["raise", "cut", "goodwill", "settle"] as const);
    if (kind === "raise" || kind === "cut") {
      const diff = kind === "raise" ? r.int(0, 20) * 100 : -r.int(0, content / 100) * 100;
      const owedAfterEdit = model(placed, [...steps, { kind: "edit", diff, paid: 0 }]);
      const pay = owedAfterEdit > 0 && r.int(0, 1) === 1 ? owedAfterEdit : 0;
      steps.push({ kind: "edit", diff, paid: pay });
      content += diff;
      paid += pay;
    } else if (paid > 0) {
      const amount = kind === "settle" && owedNow < 0 ? Math.min(-owedNow, paid) : r.int(1, paid);
      steps.push({ kind: "refund", amount });
      paid -= amount;
    }
  }
  return { placed, steps, paid };
}

describe("owedAfter equals the reference model", () => {
  test("20000 seeded timelines (case n uses seed 20210 + n)", () => {
    for (let n = 0; n < 20000; n++) {
      const r = rng(20210 + n);
      const { placed, steps, paid } = timeline(r);
      // Each write gets its write_seq; owedAfter receives them shuffled and must put them back in order.
      const writes: MoneyWrite[] = steps.map((s, i) => s.kind === "edit"
        ? edit(BigInt(i + 1), BigInt(s.diff), BigInt(s.paid), r.int(-5, 5))
        : refund(BigInt(i + 1), BigInt(s.amount), r.int(-5, 5)));
      const last = steps.at(-1);
      // An unpaid last edit is sometimes passed as staged, as the edit screen's preview does.
      const staged = last?.kind === "edit" && last.paid === 0 && r.int(0, 1) === 1 ? writes.pop()! : undefined;
      for (let i = writes.length - 1; i > 0; i--) { const j = r.int(0, i); [writes[i], writes[j]] = [writes[j], writes[i]]; }
      const got = owedAfter(0n, writes, BigInt(paid), staged?.kind === "edit" ? staged.changeMinor : 0n);
      assert.equal(got, BigInt(model(placed, steps)), `case ${n}: placed ${placed}, ${JSON.stringify(steps)}`);
    }
  });
});
