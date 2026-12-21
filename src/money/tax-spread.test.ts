// Step 2 entry condition 6 (docs/money-ledger-step1.md): a refund leg's tax part goes to the targets that hold the tax, never to a line or
// to shipping that holds none. Seeded random orders, one Stripe payment that carries the order's tax, then a full refund at goodwill 0.
// Every order here is refundable in full, so any refusal is a planner defect. PROPERTY_SEED, TAX_SPREAD_RUNS and TAX_SEQUENCE_RUNS change the run.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { append, derive, divRound, lineShares, newOrder, type Command } from "./ledger.ts";
import { random, type Random } from "./test-support.ts";

const SEED = Number(process.env.PROPERTY_SEED ?? 20261211);
const RUNS = Number(process.env.TAX_SPREAD_RUNS ?? 20000);
const SEQ_RUNS = Number(process.env.TAX_SEQUENCE_RUNS ?? 2000); // a sequence is several refunds and bookings per order

type Line = { line: string; qty: bigint; net: bigint; tax: bigint };
type Order = { lines: Line[]; shipping: bigint; refund: string[]; withShipping: boolean; taxesIncluded: boolean; partial?: bigint[] };

const taxedLine = (r: Random, line: string, rate: bigint): Line => {
  const qty = BigInt(r.int(1, 5)), net = qty * r.big(1n, 20000n);
  return { line, qty, net, tax: divRound(net * rate, 10000n) };
};
// Three order shapes, and a tax-inclusive copy of the first.
const SHAPES: Record<string, (r: Random) => Order> = {
  "one taxed line plus untaxed shipping, all refunded": (r) => ({ lines: [taxedLine(r, "A", r.pick([500n, 700n, 825n, 1900n, 2000n]))], shipping: r.big(1n, 2000n), refund: ["A"], withShipping: true, taxesIncluded: false }),
  "the same, tax-inclusive": (r) => ({ lines: [taxedLine(r, "A", r.pick([500n, 700n, 825n, 1900n, 2000n]))], shipping: r.big(1n, 2000n), refund: ["A"], withShipping: true, taxesIncluded: true }),
  "two lines at 7% and 19%, both refunded": (r) => ({ lines: [taxedLine(r, "A", 700n), taxedLine(r, "B", 1900n)], shipping: 0n, refund: ["A", "B"], withShipping: false, taxesIncluded: false }),
  "two lines at 7% and 19%, one refunded": (r) => ({ lines: [taxedLine(r, "A", 700n), taxedLine(r, "B", 1900n)], shipping: 0n, refund: [r.pick(["A", "B"])], withShipping: false, taxesIncluded: false }),
  "two lines at 7% and 19% plus untaxed shipping, some units of each refunded": (r) => { const lines = [taxedLine(r, "A", 700n), taxedLine(r, "B", 1900n)];
    return { lines, shipping: r.big(1n, 2000n), refund: ["A", "B"], withShipping: true, taxesIncluded: false, partial: lines.map((l) => r.big(1n, l.qty)) }; },
  "three lines at 8.25%, all refunded": (r) => ({ lines: ["A", "B", "C"].map((l) => taxedLine(r, l, 825n)), shipping: 0n, refund: ["A", "B", "C"], withShipping: false, taxesIncluded: false }),
};

// Places the order, takes one Stripe payment of its total carrying its tax, then refunds the chosen lines (and shipping) in full at G = 0.
function refuseCode(o: Order): string | null {
  const ord = newOrder("spread", { taxesIncluded: o.taxesIncluded });
  const gross = (l: Line) => l.net + l.tax;
  const placed = append(ord, { type: "place", key: "place", shipping: o.shipping > 0n ? { amount: o.shipping } : undefined,
    lines: o.lines.map((l) => ({ line: l.line, qty: l.qty, amount: gross(l), ...(o.taxesIncluded ? { incl: l.tax } : { tax: l.tax }) })) });
  assert.equal(placed.refused, undefined, JSON.stringify(placed.refused));
  const total = o.lines.reduce((s, l) => s + gross(l), 0n) + o.shipping, tax = o.lines.reduce((s, l) => s + l.tax, 0n);
  append(ord, { type: "pay", key: "pay", ref: "pi_1", amount: total, tax });
  // A partial refund takes some units of each line, valued as the planner values them (today's cumulative shares).
  const refunded = o.lines.filter((l) => o.refund.includes(l.line)).map((l, i) => { const k = o.partial?.[i] ?? l.qty;
    const u = lineShares(ord.entries, l.line).take(k); return { ...l, qty: k, net: u.amount - u.tax - u.incl, tax: u.tax + u.incl }; });
  const cash = refunded.reduce((s, l) => s + gross(l), 0n) + (o.withShipping ? o.shipping : 0n);
  const cmd: Command = { type: "refund", key: "r1", refundId: "r1", G: 0n, legs: [{ tender: "stripe", ref: "pi_1", amount: cash }],
    lines: refunded.map((l) => ({ line: l.line, qty: l.qty })), ...(o.withShipping ? { shippingRefund: { amount: o.shipping } } : {}) };
  const r = append(ord, cmd);
  if (r.refused) return r.refused.code;
  // Accepted: each refunded target gave back exactly its own tax, and the order cell none.
  const d = derive(ord.header, ord.entries);
  for (const l of refunded) assert.deepEqual([d.lines[l.line].out, d.lines[l.line].outTax + d.lines[l.line].outIncl], [gross(l), l.tax], `line ${l.line}`);
  if (o.withShipping) assert.deepEqual([d.lines.shipping.out, d.lines.shipping.outTax], [o.shipping, 0n], "shipping");
  return null;
}

describe("a refund leg's tax goes to the targets that hold it (Step 2 entry condition 6)", () => {
  for (const [name, gen] of Object.entries(SHAPES)) {
    test(`${name}: ${RUNS} seeded orders, none refused`, () => {
      const r = random(SEED);
      const refused: Record<string, number> = {};
      let first: string | null = null;
      for (let n = 0; n < RUNS; n++) {
        const o = gen(r);
        const code = refuseCode(o);
        if (code) { refused[code] = (refused[code] ?? 0) + 1; first ??= `case ${n}: ${JSON.stringify(o, (_, x) => (typeof x === "bigint" ? `${x}` : x))}`; }
      }
      console.log(`tax spread | ${name} | seed ${SEED} | ${RUNS} orders | refused ${JSON.stringify(refused)}`);
      assert.deepEqual(refused, {}, `first refused: ${first}`);
    });
  }
});

// PR #108 review (LEDGER2A2): refunds in sequence, each booked before the next, on one or two Stripe charges. A refund's legs split its
// cash over the charges at random within what each still holds. Every refund must be accepted and give back, line by line over all its
// legs, exactly the tax its units_refunded entries lower.
type Seq = { lines: Line[]; shipping: bigint; charges: 1 | 2; taxesIncluded: boolean; steps: (r: Random, left: Record<string, bigint>) => Record<string, bigint>[] };
const oneOfEach = (n: number) => (_: Random, left: Record<string, bigint>) => Array.from({ length: n }, () => Object.fromEntries(Object.keys(left).map((k) => [k, 1n])));
const randomSteps = (r: Random, left: Record<string, bigint>) => { const out: Record<string, bigint>[] = []; const rem = { ...left };
  while (Object.values(rem).some((x) => x > 0n)) { const s = Object.fromEntries(Object.entries(rem).map(([k, x]) => [k, x > 0n && r.chance(0.6) ? r.big(1n, x) : 0n]));
    Object.entries(s).forEach(([k, x]) => { rem[k] -= x; }); if (Object.values(s).some((x) => x > 0n)) out.push(s); }
  return out; };
const twoLines = (r: Random): Line[] => [taxedLine(r, "A", r.pick([700n, 825n, 1900n])), taxedLine(r, "B", r.pick([0n, 500n, 825n, 2000n]))];
const xx99 = (r: Random, line: string): Line => { const qty = BigInt(r.int(3, 4)), net = qty * (BigInt(r.int(1, 29)) * 100n + 99n); return { line, qty, net, tax: divRound(net * 825n, 10000n) }; };
const SEQUENCES: Record<string, (r: Random) => Seq> = {
  "two lines, one unit of each per refund until one runs out, then the rest (Codex 1 and 2)": (r) => ({ lines: twoLines(r), shipping: 0n, charges: 1, taxesIncluded: false,
    steps: (_, left) => { const n = Number(Object.values(left).reduce((a, x) => (x < a ? x : a))); return [...oneOfEach(n)(r, left), Object.fromEntries(Object.entries(left).map(([k, x]) => [k, x - BigInt(n)]))]; } }),
  "x.99 prices at 8.25%, one of each twice then the rest of each line": (r) => ({ lines: [xx99(r, "A"), xx99(r, "B")], shipping: 0n, charges: 1, taxesIncluded: false,
    steps: (_, left) => [...oneOfEach(2)(r, left), { A: left.A - 2n, B: 0n }, { A: 0n, B: left.B - 2n }] }),
  "two lines, random refunds until all units are gone": (r) => ({ lines: twoLines(r), shipping: 0n, charges: 1, taxesIncluded: false, steps: randomSteps }),
  "the same, tax-inclusive": (r) => ({ lines: twoLines(r), shipping: 0n, charges: 1, taxesIncluded: true, steps: randomSteps }),
  "two lines on two Stripe charges, random refunds in two legs until all units are gone": (r) => ({ lines: twoLines(r), shipping: 0n, charges: 2, taxesIncluded: false, steps: randomSteps }),
  "three lines and untaxed shipping on two charges, random refunds in two legs": (r) => ({ lines: [...twoLines(r), taxedLine(r, "C", 1900n)], shipping: r.big(1n, 2000n), charges: 2, taxesIncluded: false, steps: randomSteps }),
};

// Runs the sequence; returns the first wrong thing it saw, or null.
function runSequence(r: Random, s: Seq): string | null {
  const ord = newOrder("seq", { taxesIncluded: s.taxesIncluded });
  const tax = (l: Line) => (s.taxesIncluded ? { incl: l.tax } : { tax: l.tax });
  append(ord, { type: "place", key: "place", shipping: s.shipping > 0n ? { amount: s.shipping } : undefined, lines: s.lines.map((l) => ({ line: l.line, qty: l.qty, amount: l.net + l.tax, ...tax(l) })) });
  const total = s.lines.reduce((a, l) => a + l.net + l.tax, 0n) + s.shipping, allTax = s.lines.reduce((a, l) => a + l.tax, 0n);
  const first = s.charges === 1 ? total : r.big(1n, total - 1n), firstTax = s.charges === 1 ? allTax : divRound(allTax * first, total);
  append(ord, { type: "pay", key: "pay1", ref: "pi_1", amount: first, tax: firstTax });
  if (s.charges === 2) append(ord, { type: "pay", key: "pay2", ref: "pi_2", amount: total - first, tax: allTax - firstTax });
  const steps = s.steps(r, Object.fromEntries(s.lines.map((l) => [l.line, l.qty])));
  let shipLeft = s.shipping;
  for (const [n, step] of steps.entries()) {
    const asked = Object.entries(step).filter(([, q]) => q > 0n);
    const ship = shipLeft > 0n && (n === steps.length - 1 || r.chance(0.3)) ? shipLeft : 0n;
    if (!asked.length && !ship) continue;
    const cash = asked.reduce((a, [line, q]) => a + lineShares(ord.entries, line).take(q).amount, 0n) + ship;
    const d = derive(ord.header, ord.entries), rem1 = d.tenders.pi_1.refundable, rem2 = d.tenders.pi_2?.refundable ?? 0n;
    const lo = cash > rem2 ? cash - rem2 : 0n, hi = cash < rem1 ? cash : rem1, leg1 = lo >= hi ? lo : r.big(lo, hi);
    const legs = [{ tender: "stripe", ref: "pi_1", amount: leg1 }, { tender: "stripe", ref: "pi_2", amount: cash - leg1 }].filter((l) => l.amount > 0n);
    const key = `r${n}`;
    const res = append(ord, { type: "refund", key, refundId: key, G: 0n, legs, lines: asked.map(([line, qty]) => ({ line, qty })), ...(ship ? { shippingRefund: { amount: ship } } : {}) });
    if (res.refused) return `refund ${n + 1} refused ${res.refused.code}: ${res.refused.message}`;
    const es = res.entries!;
    for (const u of es.filter((e) => e.kind === "units_refunded")) {
      const k = u.line_id ?? u.target, own = -(u.tax_minor + u.included_tax_minor);
      const cellTax = es.filter((e) => e.kind === "reserve" && (e.line_id ?? e.target) === k).reduce((a, e) => a + e.tax_minor + e.included_tax_minor, 0n);
      if (cellTax !== own) return `refund ${n + 1} ${k}: cells carry tax ${cellTax}, its units ${own}`;
    }
    for (const e of es.filter((x) => x.kind === "reserve")) if (e.tax_minor + e.included_tax_minor > e.amount_minor) return `refund ${n + 1}: cell tax above gross`;
    for (const leg of legs) { const b = append(ord, { type: "book_refund", key: `b${n}:${leg.ref}`, scope: es[0].group_seq, ref: leg.ref, refundId: key }); if (b.refused) return `book ${n + 1} refused ${b.refused.code}`; }
    shipLeft -= ship;
  }
  const d = derive(ord.header, ord.entries);
  for (const l of s.lines) if (d.lines[l.line].outTax + d.lines[l.line].outIncl !== l.tax) return `line ${l.line} gave back ${d.lines[l.line].outTax + d.lines[l.line].outIncl} of its ${l.tax} tax`;
  return null;
}

describe("refunds in sequence on one or two charges give back each line's own tax (PR #108 review)", () => {
  for (const [name, gen] of Object.entries(SEQUENCES)) {
    test(`${name}: ${SEQ_RUNS} seeded orders, every refund accepted with its own tax`, () => {
      const r = random(SEED);
      const bad: Record<string, number> = {};
      let firstBad: string | null = null;
      for (let n = 0; n < SEQ_RUNS; n++) {
        const s = gen(r);
        const why = runSequence(r, s);
        if (why) { const k = why.replace(/\d+/g, "#").split(":")[0]; bad[k] = (bad[k] ?? 0) + 1; firstBad ??= `case ${n}: ${why} :: ${JSON.stringify(s.lines, (_, x) => (typeof x === "bigint" ? `${x}` : x))} shipping ${s.shipping}`; }
      }
      console.log(`tax sequence | ${name} | seed ${SEED} | ${SEQ_RUNS} orders | wrong ${JSON.stringify(bad)}`);
      assert.deepEqual(bad, {}, `first: ${firstBad}`);
    });
  }
});
