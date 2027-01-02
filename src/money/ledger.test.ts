// Exit check of the order money ledger model (LEDGER-DESIGN-v3.2, sections 1-3), run against the TypeScript port in ledger.ts.
// No database: every expected value is a literal in ledger-cases.ts, and the rules that check the stored rows are SQL, not tested here.
// Run: node --test src/money/ledger.test.ts
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { allocate, append, derive, newOrder, plan, type Command } from "./ledger.ts";
import { CORRECT, FAULTY, STRIPE_FLAG_OPEN_AT_END, commerceFlagBreaks } from "./ledger-cases.ts";
import { calculateRefundMath, share } from "../orders/refund-calc.ts";
import { forAll } from "./test-support.ts";

// run.mjs's `same`: bigint-aware JSON, so 1000n and 1000 differ and key order counts.
const canon = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x));
let checks = 0;
const count = () => { checks++; };

describe("correct sequences", () => {
  for (const [id, fn] of Object.entries(CORRECT)) {
    test(id, () => {
      // 1. Every expected literal of the case.
      const t = { check: (name: string, got: unknown, want: unknown) => { count(); assert.equal(canon(got), canon(want), `${id} | ${name}`); } };
      const c = fn(t);
      assert.ok(c.snaps.length > 0, `${id} | took a snapshot after every group`);

      // 2. Replay: each command again returns replayed and changes nothing; each with changed inputs conflicts.
      const before = c.o.entries.slice(), flagsBefore = canon(c.o.flags);
      for (const cmd of c.history) {
        count();
        const r = append(c.o, cmd);
        assert.equal(r.replayed, true, `${id} | ${cmd.key} was planned again`);
      }
      count();
      assert.equal(canon(c.o.entries), canon(before), `${id} | replay changed entries`);
      assert.equal(canon(c.o.flags), flagsBefore, `${id} | replay changed flags`);
      for (const cmd of c.history) {
        count();
        assert.throws(() => append(c.o, { ...cmd, changed: 1 }), /^Error: replay_conflict/, `${id} | ${cmd.key} with changed inputs`);
      }
      count();
      assert.equal(canon(c.o.entries), canon(before), `${id} | changed inputs wrote entries`);
      assert.equal(canon(c.o.flags), flagsBefore, `${id} | changed inputs wrote flags`);

      // 3. Tax end state: a Stripe tax flag stays open only in the cases that name the reason.
      count();
      const stripeOpen = c.o.flags.filter((f) => (f.rule === "stripe_tax_due" || f.rule === "stripe_tax_refused") && f.closed_seq == null).map((f) => f.rule);
      if (STRIPE_FLAG_OPEN_AT_END[id]) assert.ok(stripeOpen.length > 0, `${id} | a Stripe tax flag stays open (${STRIPE_FLAG_OPEN_AT_END[id]})`);
      else assert.deepEqual(stripeOpen, [], `${id} | no Stripe tax flag open`);
    });
  }
});

describe("faulty sequences", () => {
  for (const [id, { build }] of Object.entries(FAULTY)) {
    test(id, () => {
      count();
      const c = build();
      assert.ok(c.snaps.length > 0, `${id} | built with snapshots`);
      assert.ok(c.faulty, `${id} | the final state is marked faulty`);
    });
  }
});

describe("properties", () => {
  test("every case named in the tax end state list exists", () => {
    for (const id of Object.keys(STRIPE_FLAG_OPEN_AT_END)) { count(); assert.ok(id in CORRECT, `named case exists: ${id}`); }
  });
  // Runs last in file order, after every case above has appended its commands.
  test("a Commerce command never opens refund_beyond_captured or charged_below_zero (refused instead)", () => {
    count();
    assert.deepEqual(commerceFlagBreaks, []);
  });
});

// PR #54 review: the replay hash reads a command's meaning, not how its object was built.
describe("replay hash", () => {
  const place = (): Command => ({ type: "place", key: "place", lines: [{ line: "B", qty: 1n, amount: 100n }, { line: "C", qty: 2n, amount: 50n }] });
  test("an identical command with its fields in another order, or a null field left out, replays its group", () => {
    const o = newOrder("hash");
    const first = append(o, place());
    const reordered = append(o, { lines: [{ amount: 100n, qty: 1n, line: "B" }, { amount: 50n, line: "C", qty: 2n }], key: "place", type: "place", shipping: undefined });
    assert.equal(reordered.replayed, true);
    assert.equal(canon(reordered.entries), canon(first.entries));
    assert.equal(append(o, { ...place(), tender: null }).replayed, true);
  });
  test("arrays keep their order: the same lines in another order are another command", () => {
    const o = newOrder("hash2");
    append(o, place());
    assert.throws(() => append(o, { ...place(), lines: [...place().lines!].reverse() }), /^Error: replay_conflict/);
  });
});

// PR #54 review follow-ups: inputs the planner cannot book are typed refusals, not plain errors or wrong figures.
describe("input domain", () => {
  const header = { orderId: "incl", currency: "EUR", taxesIncluded: true, shopCurrency: null };
  test("shipping tax in the wrong column is refused, naming the field it goes in; in its own column it is booked as a line's", () => {
    const line = { line: "B", qty: 1n, amount: 123n, incl: 23n };
    const p = plan({ type: "place", key: "place", lines: [line], shipping: { amount: 30n, tax: 5n } }, header, [], []);
    assert.equal(p.refused?.code, "shipping_incl_missing");
    assert.match(p.refused!.message, /shipping\.incl/);
    const x = plan({ type: "place", key: "place", lines: [{ line: "B", qty: 1n, amount: 123n, tax: 23n }], shipping: { amount: 35n, incl: 5n } }, { ...header, taxesIncluded: false }, [], []);
    assert.equal(x.refused?.code, "shipping_incl_excluded");
    assert.equal(plan({ type: "place", key: "place", lines: [line], shipping: { amount: 30n } }, header, [], []).refused, undefined);
    // Shopify #1009 (taxesIncluded): shipping 12.00 = 10.00 net + 2.00 VAT.
    const ok = plan({ type: "place", key: "place", lines: [line], shipping: { amount: 1200n, incl: 200n } }, header, [], []);
    const ship = ok.entries!.find((e) => e.target === "shipping")!;
    assert.deepEqual([ship.amount_minor, ship.tax_minor, ship.included_tax_minor], [1200n, 0n, 200n]);
  });
  test("allocate takes a non-negative amount and non-negative weights; anything else is a typed refusal", () => {
    assert.deepEqual(allocate(5n, [1n, 1n, 1n]), [2n, 2n, 1n]);
    assert.throws(() => allocate(-5n, [1n, 1n, 1n]), { code: "allocate_domain" });
    assert.throws(() => allocate(5n, [1n, -1n, 1n]), { code: "allocate_domain" });
  });
  // LEDGERFIX2 G (Codex ledger.ts:352) dropped an edit's included shipping tax; LEDGER2A4 books it in included_tax_minor.
  test("a shipping edit carrying incl books it; one carrying tax in a tax-inclusive order is refused and writes nothing", () => {
    const o = newOrder("incl-edit", { taxesIncluded: true });
    append(o, { type: "place", key: "place", lines: [{ line: "B", qty: 1n, amount: 123n, incl: 23n }], shipping: { amount: 30n } });
    const bad = append(o, { type: "edit", key: "e0", editId: "e0", changes: [{ line: "shipping", amount: 6n, tax: 1n }] });
    assert.equal(bad.refused?.code, "shipping_incl_missing");
    assert.equal(o.entries.length, 2);
    const r = append(o, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "shipping", amount: 6n, incl: 1n }] });
    assert.deepEqual(r.entries!.map((e) => [e.target, e.amount_minor, e.tax_minor, e.included_tax_minor]), [["shipping", 6n, 0n, 1n]]);
  });
  // LEDGERFIX2 G (Codex): a positive amount with no recipient cannot keep allocate's sum guarantee.
  test("allocate refuses a positive amount over no recipients; zero over none is empty", () => {
    assert.throws(() => allocate(5n, []), { code: "allocate_domain" });
    assert.deepEqual(allocate(0n, []), []);
  });
  test("a command with a negative amount is refused before planning", () => {
    const o = newOrder("neg");
    append(o, { type: "place", key: "place", lines: [{ line: "B", qty: 1n, amount: 1000n }] });
    append(o, { type: "pay", key: "pay", ref: "pi_1", amount: 1000n });
    const r = append(o, { type: "refund", key: "r1", refundId: "r1", legs: [{ tender: "stripe", ref: "pi_1", amount: -5n }], G: 0n });
    assert.equal(r.refused?.code, "negative_amount");
    assert.equal(append(o, { type: "outside_refund", key: "o1", refundId: "o1", ref: "pi_1", amount: -5n }).refused?.code, "negative_amount");
    assert.equal(o.entries.length, 2);
  });
  test("a deposit with its balance still scheduled is partially paid; once the balance is in, paid (db/0895)", () => {
    const o = newOrder("deposit", { deferredBalance: true });
    append(o, { type: "place", key: "place", lines: [{ line: "B", qty: 1n, amount: 4000n }] });
    append(o, { type: "pay", key: "pay", ref: "pi_deposit", amount: 1000n });
    assert.equal(derive(o.header, o.entries).status, "partially_paid");
    append(o, { type: "pay", key: "balance", ref: "pi_balance", amount: 3000n });
    assert.equal(derive({ ...o.header, deferredBalance: false }, o.entries).status, "paid");
    // Without a schedule, a payment short of the charge (an edit's balance due) stays paid, as before.
    assert.equal(derive({ ...o.header, deferredBalance: false }, o.entries.slice(0, -1)).status, "paid");
  });
});

after(() => { console.log(`ledger exit check: ${Object.keys(CORRECT).length} correct cases, ${Object.keys(FAULTY).length} faulty cases, ${checks} checks`); });

// A unit of a taxed line is worth today's calculateRefundMath value, which shares the line's
// net and its tax apart and adds them, so refunding one unit at a time at goodwill 0 is never refused.
const todayUnits = (qty: bigint, unitPrice: bigint, discount: bigint, tax: bigint): bigint[] => {
  const out: bigint[] = [];
  let refundedTax = 0n;
  for (let k = 0n; k < qty; k++) {
    const m = calculateRefundMath({ currency: "EUR", subtotalMinor: unitPrice * qty, discountMinor: discount, shippingMinor: 0n, taxMinor: tax, capturedMinor: 1n << 40n,
      refundedMinor: 0n, pendingRefundsMinor: 0n, alreadyRefundedShippingMinor: 0n, alreadyRefundedTaxMinor: refundedTax, alreadyRefundedLineSubtotalsMinor: 0n, sumOrderLinesTaxMinor: tax,
      lines: [{ lineItemId: "B", quantity: 1, restockType: "NO_RESTOCK", locationId: null, restockable: false, placedQuantity: Number(qty), unitPriceMinor: unitPrice, discountMinor: discount, taxMinor: tax, alreadyRefundedQty: Number(k) }] });
    refundedTax += m.lines[0].taxMinor;
    out.push(m.lines[0].subtotalMinor + m.lines[0].taxMinor);
  }
  return out;
};
// Places one line of qty units (net, tax), pays it with a manual tender, then refunds one unit at a time for today's value at G = 0.
const ledgerUnits = (qty: bigint, net: bigint, tax: bigint, values: bigint[]) => {
  const o = newOrder("taxed");
  append(o, { type: "place", key: "place", lines: [{ line: "B", qty, amount: net + tax, tax }] });
  append(o, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: net + tax });
  return values.map((v, i) => {
    const r = append(o, { type: "refund", key: `r${i}`, refundId: `r${i}`, lines: [{ line: "B", qty: 1n }], legs: [{ tender: "manual", ref: "m_1", amount: v }], G: 0n });
    return r.refused ? r.refused.code : -r.entries!.find((e) => e.kind === "units_refunded")!.amount_minor;
  });
};
describe("taxed lines: a unit is today's net share plus today's tax share", () => {
  test("3 units, net 1001, tax 80: the first unit lowers 334 + 27 = 361, and no unit is refused", () => {
    const today = todayUnits(3n, 334n, 1n, 80n);
    assert.deepEqual(today, [361n, 359n, 361n]);
    assert.deepEqual(ledgerUnits(3n, 1001n, 80n, today), today);
  });
  test("Codex: 3 units at 34, discount 2 (net 100), tax 19: 39 then 41 then 39", () => {
    const today = todayUnits(3n, 34n, 2n, 19n);
    assert.deepEqual(today, [39n, 41n, 39n]);
    assert.deepEqual(ledgerUnits(3n, 100n, 19n, today), today);
  });
  test("property: quantities 1..12, net 1..5000, tax 0, 5, 8.25 or 20 percent, discounts: the ledger's units are today's and sum to the line", () => {
    forAll((r) => {
      const qty = BigInt(r.int(1, 12)), net = r.big(1n, 5000n), extra = r.chance(0.5) ? r.big(0n, 2000n) : 0n;
      const unitPrice = (net + extra + qty - 1n) / qty, discount = unitPrice * qty - net;
      const tax = share(net, r.pick([0n, 500n, 825n, 2000n]), 10000n);
      const today = todayUnits(qty, unitPrice, discount, tax);
      assert.equal(today.reduce((s, x) => s + x, 0n), net + tax, `today sums to the line: ${qty} x ${unitPrice} - ${discount}, tax ${tax}`);
      assert.deepEqual(ledgerUnits(qty, net, tax, today), today, `${qty} x ${unitPrice} - ${discount}, tax ${tax}`);
    }, 500);
  });
});

// LEDGERFIX2 C (Codex ledger.ts:314): refund 33 then 34, the first booked refund fails later (reversed). The units left take the shares
// still free (33 and 33), not the shares a count of units consumed points at, so the last unit fits what the line holds. Not a correct
// case of ledger-cases.ts: today's calculator counts one unit refunded and asks 34 for the third unit (34 + 34 + 33 = 101 on a line of
// 100), so its refund line and the ledger differ there (P1d); docs/money-ledger-step1.md, Step 2 entry conditions.
describe("a reversed booked refund gives back the share it consumed", () => {
  test("3 units worth 100: refund 33 and 34, the first fails after booking, then the last two units lower 33 and 33", () => {
    const o = newOrder("revunit");
    append(o, { type: "place", key: "place", lines: [{ line: "B", qty: 3n, amount: 100n }] });
    append(o, { type: "pay", key: "pay", ref: "pi_1", amount: 100n });
    const unit = (key: string, amount: bigint) => {
      const p = append(o, { type: "refund", key, refundId: key, lines: [{ line: "B", qty: 1n }], legs: [{ tender: "stripe", ref: "pi_1", amount }], G: 0n });
      if (p.refused) return p.refused.code;
      append(o, { type: "book_refund", key: `${key}:book`, scope: p.entries![0].group_seq, ref: "pi_1", refundId: key });
      return -p.entries!.find((e) => e.kind === "units_refunded")!.amount_minor;
    };
    assert.deepEqual([unit("r1", 33n), unit("r2", 34n)], [33n, 34n]);
    append(o, { type: "refund_failed", key: "r1:failed", refundId: "r1" });
    const B = () => { const L = derive(o.header, o.entries).lines.B; return [L.units, L.value]; };
    assert.deepEqual(B(), [2n, 66n]);
    assert.deepEqual([unit("r3", 33n), unit("r4", 33n)], [33n, 33n]);
    assert.deepEqual(B(), [0n, 0n]);
  });
});

// LEDGERFIX2 G (Codex ledger.ts:404): each leg took its own floor of the targets' part, so two one-cent legs put both cents on the order.
// The legs now take the targets' part cumulatively, so the line keeps its cent.
describe("leg attribution", () => {
  test("a one-cent line refunded with one cent of goodwill over two one-cent legs: one cent on the line, one on the order", () => {
    const o = newOrder("cent-goodwill");
    append(o, { type: "place", key: "place", lines: [{ line: "X", qty: 1n, amount: 1n }, { line: "Y", qty: 1n, amount: 1n }] });
    append(o, { type: "pay", key: "pay:m", ref: "m_1", tender: "manual", amount: 1n });
    append(o, { type: "pay", key: "pay:gc", ref: "gc_1", tender: "gift_card", amount: 1n });
    const r = append(o, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "X", qty: 1n }], legs: [{ tender: "manual", ref: "m_1", amount: 1n }, { tender: "gift_card", ref: "gc_1", amount: 1n }], G: 1n });
    assert.equal(r.refused, undefined, JSON.stringify(r.refused));
    const cells = r.entries!.filter((e) => e.kind === "refund").map((e) => `${e.target}:${e.line_id ?? "-"}:${e.amount_minor}`).sort();
    assert.deepEqual(cells, ["line:X:-1", "order:-:-1"]);
  });
});

// LEDGER2A item 7: a command of the wrong shape (a missing array or field, a number where money is a bigint, no key, an unknown type) is a
// typed refusal naming the field, never a TypeError from deep in the planner, and writes nothing.
describe("malformed commands are refused bad_command", () => {
  const MALFORMED: [string, Record<string, unknown>, RegExp][] = [
    ["place without lines", { type: "place", key: "x" }, /lines/],
    ["a quantity as a number", { type: "place", key: "x", lines: [{ line: "B", qty: 1, amount: 100n }] }, /lines\[0\]\.qty/],
    ["a line without amount", { type: "place", key: "x", lines: [{ line: "B", qty: 1n }] }, /lines\[0\]\.amount/],
    ["pay with a number amount", { type: "pay", key: "x", ref: "pi_2", amount: 100 }, /amount/],
    ["pay without amount", { type: "pay", key: "x", ref: "pi_2" }, /amount/],
    ["refund without legs", { type: "refund", key: "x", refundId: "x", G: 0n }, /legs/],
    ["a leg amount as a string", { type: "refund", key: "x", refundId: "x", legs: [{ tender: "stripe", ref: "pi_1", amount: "10" }], G: 0n }, /legs\[0\]\.amount/],
    ["refund without G", { type: "refund", key: "x", refundId: "x", legs: [{ tender: "stripe", ref: "pi_1", amount: 10n }] }, /\bG\b/],
    ["edit without changes", { type: "edit", key: "x", editId: "e" }, /changes/],
    ["an unknown command", { type: "nope", key: "x" }, /type/],
    ["no key", { type: "pay", ref: "pi_3", amount: 1n }, /key/],
    ["tax without facts", { type: "tax", key: "x" }, /facts/],
    ["exchange without back", { type: "exchange_approve", key: "x", returnId: "r", gen: 1, add: [] }, /back/],
    ["dispute without amount", { type: "dispute_open", key: "x", ref: "pi_1", disputeId: "d" }, /amount/],
  ];
  for (const [name, cmd, field] of MALFORMED) test(name, () => {
    const o = newOrder("bad");
    append(o, { type: "place", key: "place", lines: [{ line: "B", qty: 3n, amount: 1000n }] });
    append(o, { type: "pay", key: "pay", ref: "pi_1", amount: 1000n });
    const r = append(o, cmd as unknown as Command);
    assert.equal(r.refused?.code, "bad_command", JSON.stringify(r.refused));
    assert.match(r.refused!.message, field);
    assert.equal(o.entries.length, 2);
  });
});

// LEDGER2A: Shopify's per-line 15% discount on 18.00, 25.00 and 12.50 is 2.70, 3.75 and 1.87 (total 8.32; a real Shopify run). The planner
// has no pricing rule: it books the line amounts a command carries, so Shopify's figures are booked as given. Recomputed, the order's
// discount floored (8.325 -> 8.32) and shared by allocate reproduces them; today's half-up share per line does not (1.88, total 8.33).
describe("Shopify's per-line percentage discount (a documented difference, not a planner rule)", () => {
  const lines = [1800n, 2500n, 1250n];
  test("floor of the order's discount, shared by allocate, gives 270, 375, 187", () => {
    const total = lines.reduce((a, b) => a + b, 0n);
    assert.deepEqual(allocate((total * 15n) / 100n, lines), [270n, 375n, 187n]);
  });
  test("half-up per line (refund-calc share) gives 188 on 12.50, total 833", () => {
    assert.deepEqual(lines.map((l) => share(l, 15n, 100n)), [270n, 375n, 188n]);
  });
  test("the planner books Shopify's discounted lines as given", () => {
    const o = newOrder("shopify-discount");
    const r = append(o, { type: "place", key: "place", lines: lines.map((l, i) => ({ line: `L${i}`, qty: 1n, amount: l - [270n, 375n, 187n][i] })) });
    assert.deepEqual(r.entries!.map((e) => e.amount_minor), [1530n, 2125n, 1063n]);
  });
});

describe("step 2A entry conditions (conditions 1, 2, 5, 7)", () => {
  test("condition 1: zero-total market order refuses non-zero edit without rate/anchor, and converts cleanly with exchangeRate or shopTotal", () => {
    const noRate = newOrder("c1-none", { currency: "EUR", shopCurrency: "USD", shopTotal: 0n });
    assert.equal(append(noRate, { type: "place", key: "place", lines: [{ line: "F", qty: 1n, amount: 0n }] }).refused, undefined);
    const bad = append(noRate, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: 1n, amount: 100n }] });
    assert.equal(bad.refused?.code, "shop_rate_required");
    assert.equal(noRate.entries.length, 1);

    const badRate = append(noRate, { type: "edit", key: "e1b", editId: "e1b", changes: [{ line: "B", qty: 1n, amount: 100n }], exchangeRate: "0" });
    assert.equal(badRate.refused?.code, "shop_rate_required");

    const withRate = newOrder("c1-rate", { currency: "EUR", shopCurrency: "USD", shopTotal: 0n, exchangeRate: "1.35" });
    append(withRate, { type: "place", key: "place", lines: [] });
    const e = append(withRate, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: 1n, amount: 100n }] });
    assert.equal(e.refused, undefined);
    assert.deepEqual(e.entries!.map((x) => [x.amount_minor, x.shop_amount_minor]), [[100n, 74n]]);

    // Cross-exponent market pair (JPY presentment -> USD shop at 150 JPY/USD): 1500 JPY = 1000 USD cents ($10.00).
    const jpy = newOrder("c1-jpy", { currency: "JPY", shopCurrency: "USD", shopTotal: 0n, exchangeRate: "150" });
    append(jpy, { type: "place", key: "place", lines: [] });
    const ej = append(jpy, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: 1n, amount: 1500n }] });
    assert.deepEqual(ej.entries!.map((x) => [x.amount_minor, x.shop_amount_minor]), [[1500n, 1000n]]);

    // Explicit first-edit shopTotal anchor when no exchangeRate is supplied.
    const anchored = newOrder("c1-anchor", { currency: "EUR", shopCurrency: "USD", shopTotal: 0n });
    append(anchored, { type: "place", key: "place", lines: [] });
    const ea = append(anchored, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: 1n, amount: 100n }], shopTotal: 74n });
    assert.deepEqual(ea.entries!.map((x) => [x.amount_minor, x.shop_amount_minor]), [[100n, 74n]]);
    const pa = append(anchored, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 100n });
    assert.deepEqual(pa.entries!.map((x) => x.shop_amount_minor), [74n]);

    // Explicit 74/100 anchor overrides frozen rate 1.35 (10000 -> 7400, not 7407) and rejects later conversion overrides.
    const anchorVsRate = newOrder("c1-anchor-rate", { currency: "EUR", shopCurrency: "USD", shopTotal: 0n, exchangeRate: "1.35" });
    append(anchorVsRate, { type: "place", key: "place", lines: [] });
    append(anchorVsRate, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: 1n, amount: 100n }], shopTotal: 74n });
    const p10000 = append(anchorVsRate, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 10000n });
    assert.deepEqual(p10000.entries!.map((x) => x.shop_amount_minor), [7400n]);
    assert.equal(append(anchorVsRate, { type: "edit", key: "e2", editId: "e2", changes: [{ line: "B", qty: 1n, amount: 100n }], exchangeRate: "1.50" }).refused?.code, "shop_rate_required");

    // Command-supplied exchangeRate on empty placement locks conversion for later entries and refuses conflicting overrides.
    const cmdRate = newOrder("c1-cmd-rate", { currency: "EUR", shopCurrency: "USD", shopTotal: 0n, exchangeRate: "1" });
    assert.equal(append(cmdRate, { type: "place", key: "place", lines: [], exchangeRate: "1.35" }).refused, undefined);
    const ec = append(cmdRate, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: 1n, amount: 100n }] });
    assert.deepEqual(ec.entries!.map((x) => [x.amount_minor, x.shop_amount_minor]), [[100n, 74n]]);
    assert.equal(append(cmdRate, { type: "edit", key: "e2", editId: "e2", changes: [{ line: "B", qty: 1n, amount: 100n }], exchangeRate: "1.50" }).refused?.code, "shop_rate_required");

    // Non-zero presentment rounding to 0 shop cents still locks conversion against later rate overrides or anchors.
    const roundedZero = newOrder("c1-rounded-zero", { currency: "EUR", shopCurrency: "USD", shopTotal: 0n, exchangeRate: "3" });
    append(roundedZero, { type: "place", key: "place", lines: [] });
    const rz1 = append(roundedZero, { type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: 1n, amount: 1n }] });
    assert.deepEqual(rz1.entries!.map((x) => [x.amount_minor, x.shop_amount_minor]), [[1n, 0n]]);
    assert.equal(append(roundedZero, { type: "edit", key: "e2", editId: "e2", changes: [{ line: "B", qty: 1n, amount: 1n }], exchangeRate: "1" }).refused?.code, "shop_rate_required");
    assert.equal(append(roundedZero, { type: "edit", key: "e3", editId: "e3", changes: [{ line: "B", qty: 1n, amount: 1n }], shopTotal: 1n }).refused?.code, "shop_rate_required");
  });

  test("condition 2: cancel and tax_refused are refused placement_required before placement, and succeed after an empty or lined placement", () => {
    const fresh = newOrder("c2-preledger");
    assert.equal(append(fresh, { type: "cancel", key: "cancel" }).refused?.code, "placement_required");
    assert.equal(append(fresh, { type: "tax_refused", key: "tr" }).refused?.code, "placement_required");
    assert.equal(fresh.commands.size, 0);
    assert.equal(fresh.flags.length, 0);

    // Empty placement still establishes placement (total === 0n), allowing cancel and tax_refused.
    assert.equal(append(fresh, { type: "place", key: "place", lines: [], origin: "first_touch" }).refused, undefined);
    assert.equal(append(fresh, { type: "cancel", key: "cancel" }).refused, undefined);
    assert.equal(append(fresh, { type: "tax_refused", key: "tr" }).refused, undefined);
  });

  test("condition 5: quantity-based return claims prevent zero-value double-claims and split partial payouts across returns", () => {
    const zero = newOrder("c5-zero");
    append(zero, { type: "place", key: "place", lines: [{ line: "F", qty: 1n, amount: 0n }, { line: "B", qty: 2n, amount: 200n }] });
    append(zero, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 200n });
    append(zero, { type: "return_receive", key: "recv", returnId: "retF", gen: 0, lines: [{ line: "F", qty: 1n }] });
    const r1 = append(zero, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "F", qty: 1n }, { line: "B", qty: 1n }], legs: [{ tender: "manual", ref: "m_1", amount: 100n }], G: 0n });
    assert.equal(r1.refused, undefined);
    assert.deepEqual(r1.entries!.filter((e) => e.kind === "refund").map((e) => [e.line_id, e.return_id, e.amount_minor, e.quantity]),
      [["F", "retF", 0n, -1n], ["B", null, -100n, null]]);
    const r2 = append(zero, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "F", qty: 1n }, { line: "B", qty: 1n }], legs: [{ tender: "manual", ref: "m_1", amount: 100n }], G: 0n });
    assert.equal(r2.refused?.code, "P4_line");
    // Reversing r1 frees F's return unit so a retry succeeds.
    append(zero, { type: "refund_failed", key: "r1:fail", refundId: "r1" });
    const r3 = append(zero, { type: "refund", key: "r3", refundId: "r3", lines: [{ line: "F", qty: 1n }, { line: "B", qty: 1n }], legs: [{ tender: "manual", ref: "m_1", amount: 100n }], G: 0n });
    assert.equal(r3.refused, undefined);

    // Partial payouts across R1 (3 units) and R2 (1 unit): second refund of 2 B paying 500 splits 1 from R1 and 1 from R2.
    const two = newOrder("c5-split");
    append(two, { type: "place", key: "place", lines: [{ line: "B", qty: 4n, amount: 4000n }] });
    append(two, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 4000n });
    append(two, { type: "return_receive", key: "recv1", returnId: "R1", gen: 0, lines: [{ line: "B", qty: 3n }] });
    append(two, { type: "return_receive", key: "recv2", returnId: "R2", gen: 0, lines: [{ line: "B", qty: 1n }] });
    const a = append(two, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "B", qty: 2n }], legs: [{ tender: "manual", ref: "m_1", amount: 500n }], G: 0n });
    const b = append(two, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "B", qty: 2n }], legs: [{ tender: "manual", ref: "m_1", amount: 500n }], G: 0n });
    assert.deepEqual(a.entries!.filter((e) => e.kind === "refund").map((e) => [e.return_id, e.amount_minor, e.quantity]), [["R1", -500n, -2n]]);
    assert.deepEqual(b.entries!.filter((e) => e.kind === "refund").map((e) => [e.return_id, e.amount_minor, e.quantity]), [["R1", -250n, -1n], ["R2", -250n, -1n]]);

    // Target-only refunds with explicit qty cannot repeatedly claim or overclaim the same zero-value returned unit.
    const tgtZero = newOrder("c5-target-only-zero");
    append(tgtZero, { type: "place", key: "place", lines: [{ line: "Z", qty: 1n, amount: 0n }] });
    append(tgtZero, { type: "return_receive", key: "recv", returnId: "retZ", gen: 0, lines: [{ line: "Z", qty: 1n }] });
    const dupInCmd = append(tgtZero, { type: "refund", key: "r0", refundId: "r0",
      targets: [{ target: "line", line: "Z", amount: 0n, qty: 1n, returnId: "retZ" }, { target: "line", line: "Z", amount: 0n, qty: 1n, returnId: "retZ" }],
      legs: [], G: 0n });
    assert.equal(dupInCmd.refused?.code, "P4_return_units");
    const t1 = append(tgtZero, { type: "refund", key: "r1", refundId: "r1",
      targets: [{ target: "line", line: "Z", amount: 0n, qty: 1n, returnId: "retZ" }], legs: [], G: 0n });
    assert.equal(t1.refused, undefined);
    const t2 = append(tgtZero, { type: "refund", key: "r2", refundId: "r2",
      targets: [{ target: "line", line: "Z", amount: 0n, qty: 1n, returnId: "retZ" }], legs: [], G: 0n });
    assert.equal(t2.refused?.code, "P4_return_units");

    // Duplicate target replay identities are refused even when enough returned units are available, and lined refunds keep inferred qty.
    const tgtTwo = newOrder("c5-target-dup-and-lined");
    append(tgtTwo, { type: "place", key: "place", lines: [{ line: "Z", qty: 2n, amount: 0n }] });
    append(tgtTwo, { type: "return_receive", key: "recv", returnId: "retZ", gen: 0, lines: [{ line: "Z", qty: 2n }] });
    const dupAvail = append(tgtTwo, { type: "refund", key: "r-dup", refundId: "r-dup",
      targets: [{ target: "line", line: "Z", amount: 0n, qty: 1n, returnId: "retZ" }, { target: "line", line: "Z", amount: 0n, qty: 1n, returnId: "retZ" }],
      legs: [], G: 0n });
    assert.equal(dupAvail.refused?.code, "bad_command");
    const linedKeepQty = append(tgtTwo, { type: "refund", key: "r-lined-1", refundId: "r-lined-1",
      lines: [{ line: "Z", qty: 1n }], targets: [{ target: "line", line: "Z", amount: 0n, qty: 2n, returnId: "retZ" }], legs: [], G: 0n });
    assert.equal(linedKeepQty.refused, undefined);
    assert.deepEqual(linedKeepQty.entries!.filter((e) => e.kind === "refund").map((e) => [e.return_id, e.quantity]), [["retZ", -1n]]);
    const linedKeepQtyZero = append(tgtTwo, { type: "refund", key: "r-lined-2", refundId: "r-lined-2",
      lines: [{ line: "Z", qty: 1n }], targets: [{ target: "line", line: "Z", amount: 0n, qty: 0n, returnId: "retZ" }], legs: [], G: 0n });
    assert.equal(linedKeepQtyZero.refused, undefined);
    assert.deepEqual(linedKeepQtyZero.entries!.filter((e) => e.kind === "refund").map((e) => [e.return_id, e.quantity]), [["retZ", -1n]]);

    // Explicit cash targets omitting a zero-value returned line still preserve its return-unit claim so it cannot be claimed twice.
    const omitZero = newOrder("c5-omit-zero-target");
    append(omitZero, { type: "place", key: "place", lines: [{ line: "F", qty: 1n, amount: 0n }, { line: "B", qty: 2n, amount: 200n }] });
    append(omitZero, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 200n });
    append(omitZero, { type: "return_receive", key: "recv", returnId: "retF", gen: 0, lines: [{ line: "F", qty: 1n }] });
    const o1 = append(omitZero, { type: "refund", key: "r1", refundId: "r1",
      lines: [{ line: "F", qty: 1n }, { line: "B", qty: 1n }],
      targets: [{ target: "line", line: "B", amount: 100n }],
      legs: [{ tender: "manual", ref: "m_1", amount: 100n }], G: 0n });
    assert.equal(o1.refused, undefined);
    assert.deepEqual(o1.entries!.filter((e) => e.kind === "refund").map((e) => [e.line_id, e.return_id, e.amount_minor, e.quantity]),
      [["B", null, -100n, null], ["F", "retF", 0n, -1n]]);
    const o2 = append(omitZero, { type: "refund", key: "r2", refundId: "r2",
      lines: [{ line: "F", qty: 1n }, { line: "B", qty: 1n }],
      targets: [{ target: "line", line: "B", amount: 100n }],
      legs: [{ tender: "manual", ref: "m_1", amount: 100n }], G: 0n });
    assert.equal(o2.refused?.code, "P4_line");

    // Mixed gift card (300) + Stripe (700) on 1 returned unit: releasing failed Stripe leg retains the unit claim on the gift card payout.
    const mixedFail = newOrder("c5-mixed-leg-fail");
    append(mixedFail, { type: "place", key: "place", lines: [{ line: "B", qty: 1n, amount: 1000n }] });
    append(mixedFail, { type: "pay", key: "pay:gc", ref: "gc_1", tender: "gift_card", amount: 300n });
    append(mixedFail, { type: "pay", key: "pay:st", ref: "pi_1", tender: "stripe", amount: 700n });
    append(mixedFail, { type: "return_receive", key: "recv", returnId: "retB", gen: 0, lines: [{ line: "B", qty: 1n }] });
    const m1 = append(mixedFail, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "B", qty: 1n }],
      legs: [{ tender: "gift_card", ref: "gc_1", amount: 300n }, { tender: "stripe", ref: "pi_1", amount: 700n }], G: 0n });
    assert.equal(m1.refused, undefined);
    append(mixedFail, { type: "release", key: "r1:fail", scope: m1.entries![0].group_seq, ref: "pi_1", failedLeg: true });
    const m2 = append(mixedFail, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "B", qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_1", amount: 700n }], G: 0n });
    assert.equal(m2.refused?.code, "P4_line");

    // Two Stripe legs (300 + 700) on 1 returned unit: booking leg A then releasing failed leg B transfers and retains the unit claim.
    const twoStripe = newOrder("c5-two-stripe-fail");
    append(twoStripe, { type: "place", key: "place", lines: [{ line: "B", qty: 1n, amount: 1000n }] });
    append(twoStripe, { type: "pay", key: "pay:a", ref: "pi_a", tender: "stripe", amount: 300n });
    append(twoStripe, { type: "pay", key: "pay:b", ref: "pi_b", tender: "stripe", amount: 700n });
    append(twoStripe, { type: "return_receive", key: "recv", returnId: "retB", gen: 0, lines: [{ line: "B", qty: 1n }] });
    const ts1 = append(twoStripe, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "B", qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_a", amount: 300n }, { tender: "stripe", ref: "pi_b", amount: 700n }], G: 0n });
    append(twoStripe, { type: "book_refund", key: "r1:book-a", scope: ts1.entries![0].group_seq, ref: "pi_a", refundId: "r1", amount: 300n });
    append(twoStripe, { type: "release", key: "r1:fail-b", scope: ts1.entries![0].group_seq, ref: "pi_b", failedLeg: true });
    const ts2 = append(twoStripe, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "B", qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_b", amount: 700n }], G: 0n });
    assert.equal(ts2.refused?.code, "P4_line");

    // Zero-value returned F alongside paid B: Stripe recorded before gift card still places F's claim on gift card.
    const zeroMixed = newOrder("c5-zero-stripe-before-gc");
    append(zeroMixed, { type: "place", key: "place", lines: [{ line: "F", qty: 1n, amount: 0n }, { line: "B", qty: 1n, amount: 1000n }] });
    append(zeroMixed, { type: "pay", key: "pay:st", ref: "pi_1", tender: "stripe", amount: 700n });
    append(zeroMixed, { type: "pay", key: "pay:gc", ref: "gc_1", tender: "gift_card", amount: 300n });
    append(zeroMixed, { type: "return_receive", key: "recv", returnId: "retF", gen: 0, lines: [{ line: "F", qty: 1n }] });
    const zm1 = append(zeroMixed, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "F", qty: 1n }, { line: "B", qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_1", amount: 700n }, { tender: "gift_card", ref: "gc_1", amount: 300n }], G: 0n });
    append(zeroMixed, { type: "release", key: "r1:fail", scope: zm1.entries![0].group_seq, ref: "pi_1", failedLeg: true });
    assert.equal(append(zeroMixed, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "F", qty: 1n }], legs: [], G: 0n }).refused?.code, "P4_line");

    // Zero-value returned F alongside paid B across two Stripe legs: failing leg A (holding F) before leg B books keeps F locked and restores it on book_refund.
    const zeroTwoStripe = newOrder("c5-zero-two-stripe");
    append(zeroTwoStripe, { type: "place", key: "place", lines: [{ line: "F", qty: 1n, amount: 0n }, { line: "B", qty: 1n, amount: 1000n }] });
    append(zeroTwoStripe, { type: "pay", key: "pay:a", ref: "pi_a", tender: "stripe", amount: 300n });
    append(zeroTwoStripe, { type: "pay", key: "pay:b", ref: "pi_b", tender: "stripe", amount: 700n });
    append(zeroTwoStripe, { type: "return_receive", key: "recv", returnId: "retF", gen: 0, lines: [{ line: "F", qty: 1n }] });
    const zts = append(zeroTwoStripe, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "F", qty: 1n }, { line: "B", qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_a", amount: 300n }, { tender: "stripe", ref: "pi_b", amount: 700n }], G: 0n });
    append(zeroTwoStripe, { type: "release", key: "r1:fail-a", scope: zts.entries![0].group_seq, ref: "pi_a", failedLeg: true });
    // While pi_b is still pending, F cannot be reclaimed.
    assert.equal(append(zeroTwoStripe, { type: "refund", key: "r-mid", refundId: "r-mid", lines: [{ line: "F", qty: 1n }], legs: [], G: 0n }).refused?.code, "P4_line");
    // Once pi_b books, F's zero-cash claim is restored on pi_b and stays locked.
    const ztsBook = append(zeroTwoStripe, { type: "book_refund", key: "r1:book-b", scope: zts.entries![0].group_seq, ref: "pi_b", refundId: "r1", amount: 700n });
    assert.ok(ztsBook.entries!.some((e) => e.kind === "refund" && e.line_id === "F" && e.return_id === "retF" && e.quantity === -1n && e.amount_minor === 0n));
    assert.equal(append(zeroTwoStripe, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "F", qty: 1n }], legs: [], G: 0n }).refused?.code, "P4_line");

    // Zero-value returned F across two zero-amount Stripe legs: releasing pi_a keeps F locked while pi_b's zero-amount reservation stays open.
    const twoZeroLegs = newOrder("c5-two-zero-stripe-legs");
    append(twoZeroLegs, { type: "place", key: "place", lines: [{ line: "F", qty: 1n, amount: 0n }] });
    append(twoZeroLegs, { type: "pay", key: "pay:a", ref: "pi_a", tender: "stripe", amount: 0n });
    append(twoZeroLegs, { type: "pay", key: "pay:b", ref: "pi_b", tender: "stripe", amount: 0n });
    append(twoZeroLegs, { type: "return_receive", key: "recv", returnId: "retF", gen: 0, lines: [{ line: "F", qty: 1n }] });
    const tzl = append(twoZeroLegs, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "F", qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_a", amount: 0n }, { tender: "stripe", ref: "pi_b", amount: 0n }], G: 0n });
    append(twoZeroLegs, { type: "release", key: "r1:fail-a", scope: tzl.entries![0].group_seq, ref: "pi_a", failedLeg: true });
    assert.equal(append(twoZeroLegs, { type: "refund", key: "r-mid", refundId: "r-mid", lines: [{ line: "F", qty: 1n }], legs: [], G: 0n }).refused?.code, "P4_line");
    const tzlBook = append(twoZeroLegs, { type: "book_refund", key: "r1:book-b", scope: tzl.entries![0].group_seq, ref: "pi_b", refundId: "r1", amount: 0n });
    assert.ok(tzlBook.entries!.some((e) => e.kind === "refund" && e.line_id === "F" && e.return_id === "retF" && e.quantity === -1n && e.amount_minor === 0n));
    assert.equal(append(twoZeroLegs, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "F", qty: 1n }], legs: [], G: 0n }).refused?.code, "P4_line");

    // Two Stripe legs (300 + 700) on 1 returned unit booked under distinct refund IDs: bank return (refund_failed) on the 700 leg transfers the claim to the surviving 300 leg; failing both frees the unit.
    const bankReturn = newOrder("c5-bank-return-distinct-ids");
    append(bankReturn, { type: "place", key: "place", lines: [{ line: "B", qty: 1n, amount: 1000n }] });
    append(bankReturn, { type: "pay", key: "pay:a", ref: "pi_a", tender: "stripe", amount: 300n });
    append(bankReturn, { type: "pay", key: "pay:b", ref: "pi_b", tender: "stripe", amount: 700n });
    append(bankReturn, { type: "return_receive", key: "recv", returnId: "retB", gen: 0, lines: [{ line: "B", qty: 1n }] });
    const brPlan = append(bankReturn, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "B", qty: 1n }],
      legs: [{ tender: "stripe", ref: "pi_a", amount: 300n }, { tender: "stripe", ref: "pi_b", amount: 700n }], G: 0n });
    append(bankReturn, { type: "book_refund", key: "r1:book-a", scope: brPlan.entries![0].group_seq, ref: "pi_a", refundId: "ref_a", amount: 300n });
    append(bankReturn, { type: "book_refund", key: "r1:book-b", scope: brPlan.entries![0].group_seq, ref: "pi_b", refundId: "ref_b", amount: 700n });
    const brFailB = append(bankReturn, { type: "refund_failed", key: "r1:failed-b", refundId: "ref_b" });
    assert.ok(brFailB.entries!.some((e) => e.kind === "refund" && e.reverses_seq == null && e.source_id === "ref_a" && e.line_id === "B" && e.return_id === "retB" && e.quantity === -1n && e.amount_minor === 0n));
    assert.equal(append(bankReturn, { type: "refund", key: "r2", refundId: "r2", lines: [{ line: "B", qty: 1n }], legs: [{ tender: "stripe", ref: "pi_b", amount: 700n }], G: 0n }).refused?.code, "P4_line");
    append(bankReturn, { type: "refund_failed", key: "r1:failed-a", refundId: "ref_a" });
    assert.equal(append(bankReturn, { type: "refund", key: "r3", refundId: "r3", lines: [{ line: "B", qty: 1n }], legs: [{ tender: "stripe", ref: "pi_b", amount: 700n }], G: 0n }).refused, undefined);
  });

  test("condition 7(a) & 7(b): writer targets override default open-amount spread and tie-break order", () => {
    // 7(a): default planner spreads 700 over B(1000) and shipping(500) as 467 / 233; writer targets place shipping first (500 / 200).
    const aDefault = newOrder("c7a-def");
    append(aDefault, { type: "place", key: "place", lines: [{ line: "B", qty: 3n, amount: 3000n }], shipping: { amount: 500n } });
    append(aDefault, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 3500n });
    const d1 = append(aDefault, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "B", qty: 1n }], shippingRefund: { amount: 500n }, legs: [{ tender: "manual", ref: "m_1", amount: 700n }], G: 0n });
    assert.deepEqual(d1.entries!.filter((e) => e.kind === "refund").map((e) => [e.target, e.amount_minor]), [["line", -467n], ["shipping", -233n]]);

    const aWriter = newOrder("c7a-writer");
    append(aWriter, { type: "place", key: "place", lines: [{ line: "B", qty: 3n, amount: 3000n }], shipping: { amount: 500n } });
    append(aWriter, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 3500n });
    const w1 = append(aWriter, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "B", qty: 1n }], shippingRefund: { amount: 500n },
      targets: [{ target: "shipping", amount: 500n }, { target: "line", line: "B", amount: 200n }], legs: [{ tender: "manual", ref: "m_1", amount: 700n }], G: 0n });
    assert.deepEqual(w1.entries!.filter((e) => e.kind === "refund").map((e) => [e.target, e.amount_minor]), [["shipping", -500n], ["line", -200n]]);

    // 7(b): default planner breaks 3-way tie on first line (334, 333, 333); writer targets preserve cumulative rounding (333, 334, 333).
    const bDefault = newOrder("c7b-def");
    append(bDefault, { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 1000n }, { line: "B", qty: 1n, amount: 1000n }, { line: "C", qty: 1n, amount: 1000n }] });
    append(bDefault, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 3000n });
    const d2 = append(bDefault, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "A", qty: 1n }, { line: "B", qty: 1n }, { line: "C", qty: 1n }], legs: [{ tender: "manual", ref: "m_1", amount: 1000n }], G: 0n });
    assert.deepEqual(d2.entries!.filter((e) => e.kind === "refund").map((e) => [e.line_id, e.amount_minor]), [["A", -334n], ["B", -333n], ["C", -333n]]);

    const bWriter = newOrder("c7b-writer");
    append(bWriter, { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 1000n }, { line: "B", qty: 1n, amount: 1000n }, { line: "C", qty: 1n, amount: 1000n }] });
    append(bWriter, { type: "pay", key: "pay", ref: "m_1", tender: "manual", amount: 3000n });
    const w2 = append(bWriter, { type: "refund", key: "r1", refundId: "r1", lines: [{ line: "A", qty: 1n }, { line: "B", qty: 1n }, { line: "C", qty: 1n }],
      targets: [{ target: "line", line: "A", amount: 333n }, { target: "line", line: "B", amount: 334n }, { target: "line", line: "C", amount: 333n }],
      legs: [{ tender: "manual", ref: "m_1", amount: 1000n }], G: 0n });
    assert.deepEqual(w2.entries!.filter((e) => e.kind === "refund").map((e) => [e.line_id, e.amount_minor]), [["A", -333n], ["B", -334n], ["C", -333n]]);
  });
});
