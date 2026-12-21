// LEDGER2A4 round 2 safety net: a refund the planner accepted before round 2 gets exactly the same plan after it. Seeded random histories
// (up to three charges, gift cards beside edit payments, engine, Stripe-kept and plain charges, partial cash, goodwill, return-tied refunds,
// tax-inclusive orders, EUR and JPY) plan every refund twice: with legTaxes as it stood at d2cee544 (frozen below) and with today's.
// Where the old planner accepted, the plans must be equal entry for entry, flags included. The old planner's refusals may now be accepted.
// LOCKSTEP_SEEDS (comma list) and LOCKSTEP_RUNS change the seeds and the number of orders per seed.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { allocate, append, derive, divRound, newOrder, plan, planner, type Command, type Order, type Plan, type State } from "./ledger.ts";
import { bookCommands, refundCommand, type History, type Sold } from "./refund-history.ts";
import { random, type Random } from "./test-support.ts";

const SEEDS = (process.env.LOCKSTEP_SEEDS ?? "20261212,7,918273645").split(",").map(Number);
const RUNS = Number(process.env.LOCKSTEP_RUNS ?? 1000);

// ---- FROZEN: legTaxes of src/money/ledger.ts at d2cee544 (before round 2), verbatim but for its name and its refusal class. ----
class LegacyRefusal extends Error { code: string; constructor(code: string, detail: string) { super(`${code}: ${detail}`); this.code = code; } }
const refuse = (code: string, detail: string): never => { throw new LegacyRefusal(code, detail); };
const sum = <T>(xs: T[], f: (x: T) => bigint): bigint => xs.reduce((s, x) => s + f(x), 0n);
const max = (a: bigint, b: bigint) => (a > b ? a : b);
const min = (a: bigint, b: bigint) => (a < b ? a : b);
const taxShare = (tax: bigint, cash: bigint, credit: bigint) => credit > 0n ? divRound(tax * min(cash, credit), credit) : 0n;
function legTaxesBeforeRound2(d: State, legs: { ref: string; amount: bigint }[], T: bigint, lines: string[], selected: Map<string, { gross: bigint; tax: bigint }>, strict: boolean): bigint[] {
  const out = legs.map(() => 0n);
  const explained = legs.map(() => 0n); // the cash of each engine leg its own charge's buckets explain
  let left = T;
  legs.forEach((leg, i) => { // engine legs first: the bucket their charge paid, within its remaining
    const t = d.tenders[leg.ref]; if (!t || t.taxOwner !== "engine" || left === 0n) return;
    const matching = Object.values(d.buckets).filter((b) => b.owner === "engine" && b.txn === t.taxTxn && (!lines.length || lines.includes(b.ref as string)));
    // A mixed refund can draw cash from a charge beyond its shipping bucket. That bucket alone cannot explain the whole leg.
    const shippingOnly = lines.some((line) => line !== "shipping") && matching.every((b) => b.ref === "shipping");
    const bs = shippingOnly && leg.amount > sum(matching, (b) => b.net + b.tax) ? [] : matching;
    const remNet = sum(bs, (b) => b.net), remTax = sum(bs, (b) => b.tax);
    if (remNet + remTax <= 0n) return;
    const selectedGross = sum(bs, (b) => min(max(0n, b.net + b.tax), selected.get(b.ref!)?.gross ?? 0n));
    const selectedTax = sum(bs, (b) => min(max(0n, b.tax), selected.get(b.ref!)?.tax ?? 0n));
    const beyond = max(0n, leg.amount - selectedGross), outside = remNet + remTax - selectedGross;
    const atRate = taxShare(selectedTax, leg.amount, selectedGross) + (outside > 0n ? divRound(beyond * max(0n, remTax - selectedTax), outside) : 0n);
    const x = max(0n, min(min(remTax, left), atRate));
    if (strict && leg.amount - x > remNet) refuse("stripe_tax_bucket", `leg ${leg.ref} net ${leg.amount - x} exceeds bucket remaining ${remNet}`);
    out[i] = x; left -= x; explained[i] = min(leg.amount, remNet + remTax);
  });
  const engine = (ref: string) => d.tenders[ref]?.taxOwner === "engine";
  const rest = legs.map((leg, i): [(typeof legs)[number], number] => [leg, i]).filter(([leg]) => !engine(leg.ref));
  const restGross = sum(rest, ([leg]) => leg.amount);
  const recorded = sum(Object.values(d.buckets).filter((b) => b.owner === "engine" && (!lines.length || lines.includes(b.ref as string))), (b) => max(0n, b.tax));
  const room = legs.map((leg, i) => (engine(leg.ref) ? max(0n, leg.amount - out[i]) : 0n));
  const spill = min(min(max(0n, left - restGross), max(0n, recorded - sum(out, (x) => x))), sum(room, (x) => x));
  if (spill > 0n) {
    const first = room.map((r, i) => min(r, max(0n, legs[i].amount - explained[i])));
    const a = allocate(min(spill, sum(first, (x) => x)), first);
    const b = allocate(spill - sum(a, (x) => x), room.map((r, i) => r - a[i]));
    legs.forEach((_, i) => { out[i] += a[i] + b[i]; });
    left -= spill;
  }
  if (strict && left > restGross) refuse("stripe_tax_split", `no leg can carry ${left - restGross} tax`);
  const parts = rest.length ? allocate(min(left, restGross), rest.map(([leg]) => leg.amount)) : [];
  rest.forEach(([, i], k) => { out[i] += parts[k]; });
  if (!rest.length && left !== 0n) out[out.length - 1] += left;
  return out;
}
// ---- end FROZEN ----

function planBeforeRound2(cmd: Command, o: Order): Plan {
  const today = planner.legTaxes;
  planner.legTaxes = legTaxesBeforeRound2;
  try { return plan(cmd, o.header, o.entries, o.flags); }
  catch (e) { if (e instanceof LegacyRefusal) return { refused: { code: e.code, message: e.message } }; throw e; }
  finally { planner.legTaxes = today; }
}

// A history: placed lines and maybe shipping on pi_1, zero to two edits each paid by its own charge (pi_2, pi_3); any charge may share
// its goods with a gift card; each Stripe charge is engine (recorded per line), Stripe-kept or plain; maybe a received return.
function history(r: Random): History & { currency: string } {
  const taxesIncluded = r.chance(0.3), currency = r.pick(["EUR", "EUR", "JPY"]);
  const unit = () => r.pick([r.big(1n, 30n), r.big(1n, 3000n), r.big(1000n, 200000n)]);
  const taxOf = (gross: bigint) => (r.chance(0.25) ? 0n : r.chance(0.1) ? r.big(0n, gross) : r.big(0n, gross / 4n));
  const make = (line: string): Sold => { const qty = BigInt(r.int(1, 4)); const amount = unit() * qty + r.big(0n, qty - 1n); return { line, qty, amount, tax: taxOf(amount) }; };
  const taxField = (tax: bigint) => (taxesIncluded ? { incl: tax } : { tax });
  const placed = Array.from({ length: r.int(1, 3) }, (_, i) => make(`L${i}`));
  const ship = r.chance(0.5) ? (() => { const amount = r.big(0n, 2000n); return { amount, tax: taxOf(amount) }; })() : null;
  const setup: Command[] = [{ type: "place", key: "place", lines: placed.map((l) => ({ line: l.line, qty: l.qty, amount: l.amount, ...taxField(l.tax) })),
    ...(ship ? { shipping: { amount: ship.amount, ...taxField(ship.tax) } } : {}) }];
  const charges: History["charges"] = [];
  const payers: History["payers"] = {};
  const pay = (ref: string, goods: { line: string; amount: bigint; tax: bigint }[]) => {
    const amount = sum(goods, (g) => g.amount), tax = sum(goods, (g) => g.tax);
    const who = r.pick(["engine", "engine", "stripe_kept", null] as const);
    const gift = r.chance(0.3) && amount > 1n ? r.big(1n, amount - 1n) : 0n;
    const giftTax = amount > 0n ? divRound(tax * gift, amount) : 0n;
    for (const g of goods) payers[g.line] = gift > 0n ? [ref, `gc_${ref}`] : [ref];
    if (gift > 0n) { setup.push({ type: "pay", key: `pay:gc_${ref}`, tender: "gift_card", ref: `gc_${ref}`, amount: gift, tax: giftTax }); charges.push({ tender: "gift_card", ref: `gc_${ref}` }); }
    if (amount - gift <= 0n) return;
    setup.push({ type: "pay", key: `pay:${ref}`, tender: "stripe", ref, amount: amount - gift, tax: tax - giftTax, ...(who ? { taxOwner: who, taxTxn: `tx_${ref}` } : {}) });
    charges.unshift({ tender: "stripe", ref });
    if (who === "engine") setup.push({ type: "tax", key: `tax:${ref}`, facts: goods.map((g) => ({ owner: "engine", txn: `tx_${ref}`, ref: g.line, amount: g.amount, tax: g.tax, id: `f_${ref}_${g.line}` })) });
  };
  pay("pi_1", [...placed, ...(ship ? [{ line: "shipping", ...ship }] : [])]);
  const edits = Array.from({ length: r.int(0, 2) }, (_, i) => make(`E${i}`));
  edits.forEach((l, i) => {
    setup.push({ type: "edit", key: `edit${i}`, editId: `edit${i}`, changes: [{ line: l.line, qty: l.qty, amount: l.amount, ...taxField(l.tax) }] });
    pay(`pi_${i + 2}`, [l]);
  });
  const sold = [...placed, ...edits];
  if (r.chance(0.3)) {
    const back = sold.map((l) => ({ line: l.line, qty: r.big(0n, l.qty) })).filter((l) => l.qty > 0n);
    if (back.length) setup.push({ type: "return_receive", key: "receive", returnId: "ret", gen: 0, lines: back });
  }
  const left = new Map(sold.map((l) => [l.line, l.qty]));
  let shippingLeft = !!ship;
  const refunds: History["refunds"] = [];
  while ([...left.values()].some((q) => q > 0n) || shippingLeft) {
    const lines = [...left].map(([line, q]) => ({ line, qty: r.chance(0.5) ? q : r.big(0n, q) })).filter((l) => l.qty > 0n);
    const withShipping = shippingLeft && (r.chance(0.5) || !lines.length);
    if (!lines.length && !withShipping) continue;
    for (const l of lines) left.set(l.line, left.get(l.line)! - l.qty);
    if (withShipping) shippingLeft = false;
    refunds.push({ lines, shipping: withShipping });
  }
  return { taxesIncluded, currency, setup, refunds, charges, sold, payers };
}

// The writer's refund (refund-history.ts), then maybe less cash than the targets are worth, goodwill on top, or a tie to the return.
function vary(cmd: Command, h: History, o: Order, r: Random): { cmd: Command; partial: boolean } {
  let legs = cmd.legs!.map((l) => ({ ...l }));
  let G = 0n;
  const partial = legs.length > 0 && r.chance(0.2);
  if (partial) { const l = r.pick(legs); l.amount -= r.big(1n, l.amount); legs = legs.filter((x) => x.amount > 0n); }
  if (r.chance(0.25)) {
    const d = derive(o.header, o.entries);
    G = r.big(1n, 2000n);
    const ref = r.pick(h.charges).ref;
    const room = (d.tenders[ref]?.refundable ?? 0n) - sum(legs.filter((l) => l.ref === ref), (l) => l.amount);
    const extra = min(G, max(0n, room));
    if (extra > 0n) { const l = legs.find((x) => x.ref === ref); if (l) l.amount += extra; else legs.push({ tender: h.charges.find((c) => c.ref === ref)!.tender, ref, amount: extra }); }
  }
  const tie = h.setup.some((c) => c.type === "return_receive") && r.chance(0.4) ? { returnId: "ret", gen: 0 } : {};
  return { cmd: { ...cmd, legs, G, ...tie }, partial };
}

describe("refund lockstep: a refund accepted before round 2 gets the same plan (LEDGER2A4 round 2)", () => {
  for (const seed of SEEDS) {
    test(`seed ${seed}, ${RUNS} orders`, () => {
      const r = random(seed);
      const n = { accepted: 0, nowAccepted: 0, refusedBoth: 0, goodwill: 0, partial: 0, tied: 0, threeCharges: 0, giftAndEdit: 0 };
      for (let i = 0; i < RUNS; i++) {
        const h = history(r);
        const o = newOrder(`lock${seed}_${i}`, { taxesIncluded: h.taxesIncluded, currency: h.currency });
        for (const c of h.setup) { const res = append(o, c); assert.ok(!res.refused, `setup ${c.key}: ${res.refused?.message}`); }
        if (h.charges.filter((c) => c.tender === "stripe").length === 3) n.threeCharges++;
        if (h.charges.some((c) => c.tender === "gift_card") && h.setup.some((c) => c.type === "edit")) n.giftAndEdit++;
        for (let step = 0; step < h.refunds.length; step++) {
          let cmd: Command, partial: boolean;
          try { ({ cmd, partial } = vary(refundCommand(h, o, step, r), h, o, r)); } catch { break; }
          const before = planBeforeRound2(cmd, o);
          const after = plan(cmd, o.header, o.entries, o.flags);
          const where = `seed ${seed} order ${i} refund ${step}: ${JSON.stringify(cmd, (_, x) => (typeof x === "bigint" ? `${x}` : x))}`;
          if (!before.refused) {
            assert.deepEqual(after, before, where);
            n.accepted++;
            if (cmd.G! > 0n) n.goodwill++;
            if (cmd.returnId) n.tied++;
            if (partial) n.partial++;
          } else if (!after.refused) n.nowAccepted++;
          else n.refusedBoth++;
          const res = append(o, cmd);
          if (res.refused) break;
          for (const b of bookCommands(cmd, res.entries!)) append(o, b);
        }
      }
      console.log(`lockstep seed ${seed}: ${JSON.stringify(n)}`);
      // The comparison must have run on every shape it claims to cover.
      for (const k of ["accepted", "goodwill", "partial", "tied", "threeCharges", "giftAndEdit"] as const) assert.ok(n[k] > 0, `${k} never happened`);
    });
  }
});
