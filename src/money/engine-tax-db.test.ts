// LEDGER2A4 part A through the database: a line's engine tax follows the line's own tax bucket, whichever charge returns the cash.
// Order: line A 1100 (tax 100) and shipping 550 (tax 50) paid on engine charge pi_orig; an edit adds line B on engine charge pi_edit.
// Today's writer sends a settled order's credit to the edit payment first (src/orders/payment-intents.ts allocateLegs), so the planner must
// accept A's and shipping's tax on pi_edit (LEDREV5 finding 1, cases 7A, 7B, 7C). Every case runs in both leg orders, books every leg,
// reverses the tax on the line's own transaction and checks the SQL rules of db/0723 return no row.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import pg from "pg";
import { testDatabase } from "../checkout/test-support.ts";
import { append, readEntries, type Sql } from "./append.ts";
import { derive, newOrder, type Command, type Entry } from "./ledger.ts";
import { insertOrder, mapCommand, Names, ruleRows } from "./ledger-test-support.ts";

const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x));
type Leg = { tender: string; ref: string; amount: bigint };
const st = (ref: string, amount: bigint): Leg => ({ tender: "stripe", ref, amount });

async function inTx<T>(pool: pg.Pool, run: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const tx = await pool.connect();
  try {
    await tx.query("begin");
    const out = await run(tx);
    await tx.query("commit");
    return out;
  } catch (error) {
    await tx.query("rollback");
    throw error;
  } finally {
    tx.release();
  }
}

// The paying charge (pi_orig) holds A and shipping; the edit payment (pi_edit) holds B. owner null: the edit payment has no tax owner.
const setup = (b: { amount: bigint; tax: bigint }, editOwner: "engine" | "stripe_kept" | null = "engine"): Command[] => [
  { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 1100n, tax: 100n }], shipping: { amount: 550n, tax: 50n } },
  { type: "pay", key: "pay", ref: "pi_orig", amount: 1650n, tax: 150n, taxOwner: "engine", taxTxn: "tx_orig" },
  { type: "tax", key: "t1", facts: [{ owner: "engine", txn: "tx_orig", ref: "A", amount: 1100n, tax: 100n, id: "f_A" }, { owner: "engine", txn: "tx_orig", ref: "shipping", amount: 550n, tax: 50n, id: "f_s" }] },
  { type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: 1n, amount: b.amount, tax: b.tax }] },
  { type: "pay", key: "pay2", ref: "pi_edit", amount: b.amount, tax: b.tax, ...(editOwner ? { taxOwner: editOwner, taxTxn: "tx_edit" } : {}) },
  ...(editOwner === "engine" ? [{ type: "tax", key: "t2", facts: [{ owner: "engine", txn: "tx_edit", ref: "B", amount: b.amount, tax: b.tax, id: "f_B" }] }] : []),
];
const B = { amount: 1200n, tax: 200n };

describe("a line's engine tax follows its own tax bucket whichever charge returns the cash (LEDGER2A4)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_engine_tax"); });
  after(async () => { await t?.drop(); });

  async function order(cmds: Command[], lines = ["A", "B"], taxesIncluded = false, currency = "EUR") {
    const { orgId, orderId, lineIds } = await insertOrder(t.pool, { lines, taxesIncluded, currency });
    const names = new Names(lineIds);
    const run = async (cmd: Command) => {
      const r = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand(cmd, names)));
      assert.ok(!("refused" in r), `${cmd.key}: ${json(r)}`);
      return r.entries as Entry[];
    };
    for (const cmd of cmds) await run(cmd);
    const entries = () => readEntries(t.pool as unknown as Sql, orgId, orderId);
    const label = (e: Entry) => (e.line_id ? names.name(e.line_id) : e.target);
    // Refund cells of one scope per charge and target: [gross, tax], as positive numbers.
    const cells = (es: Entry[], kind: string) => Object.fromEntries(es.filter((e) => e.kind === kind)
      .map((e) => [`${e.tender_ref}:${label(e)}`, [kind === "refund" ? -e.amount_minor : e.amount_minor, (kind === "refund" ? -1n : 1n) * (e.tax_minor + e.included_tax_minor)]]));
    // A refund: planned, every Stripe leg booked; returns the planned reserve cells and the booked refund cells.
    const refund = async (key: string, cmd: Partial<Command> & { legs: Leg[] }) => {
      const planned = await run({ type: "refund", key, refundId: key, G: 0n, ...cmd } as Command);
      for (const e of planned) assert.ok(e.tax_minor + e.included_tax_minor <= (e.kind === "refund" ? -e.amount_minor : e.amount_minor) || e.amount_minor <= 0n, `cell tax within gross ${json(e)}`);
      for (const ref of [...new Set(cmd.legs.map((l) => l.ref))]) await run({ type: "book_refund", key: `${key}:book:${ref}`, scope: planned[0].group_seq, ref, refundId: key });
      const scoped = (await entries()).filter((e) => e.scope_seq === planned[0].group_seq);
      return { reserved: cells(planned, "reserve"), booked: cells(scoped, "refund") };
    };
    // The engine reverses the refunded tax on each line's own transaction; then Stripe tax equals cash tax and no rule row is left.
    const settle = async (key: string, facts: { txn: string; ref: string; amount: bigint; tax: bigint }[]) => {
      await run({ type: "tax", key, facts: facts.map((f, i) => ({ owner: "engine", ...f, amount: -f.amount, tax: -f.tax, id: `${key}:${i}` })) });
      const es = await entries();
      const d = derive(newOrder(orderId, { taxesIncluded, currency }).header, es);
      assert.equal(d.stripeTax, d.cashTax, "Stripe tax equals cash tax");
      assert.equal(d.taxOnCredit, 0n, "no tax left on credit");
      const rows = (await ruleRows(t.pool, orgId, orderId)).filter((r) => !r.rule.startsWith("P1"));
      assert.deepEqual(rows, [], "no SQL rule row");
      const { rows: open } = await t.pool.query("select rule from base.cm__money_flags where org_id = $1 and order_id = $2 and closed_seq is null", [orgId, orderId]);
      assert.deepEqual(open, [], "no open flag");
      return d;
    };
    // Refunded gross and tax per line over every refund so far, as positive numbers.
    const totals = async () => {
      const m: Record<string, bigint[]> = {};
      for (const e of (await entries()).filter((x) => x.kind === "refund")) {
        const v = (m[label(e)] ??= [0n, 0n]);
        v[0] -= e.amount_minor; v[1] -= e.tax_minor + e.included_tax_minor;
      }
      return m;
    };
    const openFlags = async () => (await t.pool.query("select rule from base.cm__money_flags where org_id = $1 and order_id = $2 and closed_seq is null order by rule", [orgId, orderId])).rows.map((r) => r.rule);
    return { run, refund, settle, entries, names, totals, openFlags };
  }

  // Each case: the refund, its legs as today's writer allocates them (edit payment first), and the cells expected per charge and line.
  const cases: { id: string; b?: typeof B; ask: Partial<Command>; legs: Leg[]; reserved: Record<string, bigint[]>; facts: { txn: string; ref: string; amount: bigint; tax: bigint }[] }[] = [
    { id: "7A shipping-only refund 550, today's leg pi_edit 550", ask: { shippingRefund: { amount: 550n } }, legs: [st("pi_edit", 550n)],
      reserved: { "pi_edit:shipping": [550n, 50n] }, facts: [{ txn: "tx_orig", ref: "shipping", amount: 550n, tax: 50n }] },
    { id: "7A split over both charges", ask: { shippingRefund: { amount: 550n } }, legs: [st("pi_edit", 300n), st("pi_orig", 250n)],
      reserved: { "pi_orig:shipping": [250n, 23n], "pi_edit:shipping": [300n, 27n] }, facts: [{ txn: "tx_orig", ref: "shipping", amount: 550n, tax: 50n }] },
    { id: "7B line A 1100, today's leg pi_edit 1100", ask: { lines: [{ line: "A", qty: 1n }] }, legs: [st("pi_edit", 1100n)],
      reserved: { "pi_edit:A": [1100n, 100n] }, facts: [{ txn: "tx_orig", ref: "A", amount: 1100n, tax: 100n }] },
    { id: "7C line A 1100 when the edit payment holds 500 untaxed, today's legs pi_edit 500 + pi_orig 600", b: { amount: 500n, tax: 0n },
      ask: { lines: [{ line: "A", qty: 1n }] }, legs: [st("pi_edit", 500n), st("pi_orig", 600n)],
      reserved: { "pi_orig:A": [600n, 55n], "pi_edit:A": [500n, 45n] }, facts: [{ txn: "tx_orig", ref: "A", amount: 1100n, tax: 100n }] },
  ];
  for (const c of cases) for (const reverse of [false, true]) {
    test(`${c.id}, legs ${reverse ? "reversed" : "as allocated"}: accepted, the line's own tax on the cash`, async () => {
      const o = await order(setup(c.b ?? B));
      const { reserved, booked } = await o.refund("r", { ...c.ask, legs: reverse ? c.legs.toReversed() : c.legs });
      assert.deepEqual(reserved, c.reserved);
      assert.deepEqual(booked, c.reserved);
      await o.settle("rev", c.facts);
    });
  }

  for (const reverse of [false, true]) {
    test(`partial refunds across two charges: shipping 199 then 351, A in two legs, B last (legs ${reverse ? "reversed" : "edit first"})`, async () => {
      const o = await order(setup(B));
      const legs = (...l: Leg[]) => (reverse ? l.toReversed() : l);
      const s1 = await o.refund("r1", { shippingRefund: { amount: 199n }, legs: legs(st("pi_edit", 199n)) });
      assert.deepEqual(s1.booked, { "pi_edit:shipping": [199n, 18n] });
      const s2 = await o.refund("r2", { shippingRefund: { amount: 351n }, legs: legs(st("pi_edit", 200n), st("pi_orig", 151n)) });
      assert.deepEqual(Object.values(s2.booked).reduce((a, x) => [a[0] + x[0], a[1] + x[1]], [0n, 0n]), [351n, 32n]);
      const a = await o.refund("r3", { lines: [{ line: "A", qty: 1n }], legs: legs(st("pi_edit", 801n), st("pi_orig", 299n)) });
      assert.deepEqual(Object.values(a.booked).reduce((s, x) => [s[0] + x[0], s[1] + x[1]], [0n, 0n]), [1100n, 100n]);
      const b = await o.refund("r4", { lines: [{ line: "B", qty: 1n }], legs: legs(st("pi_orig", 1200n)) });
      assert.deepEqual(b.booked, { "pi_orig:B": [1200n, 200n] });
      const d = await o.settle("rev", [{ txn: "tx_orig", ref: "shipping", amount: 550n, tax: 50n }, { txn: "tx_orig", ref: "A", amount: 1100n, tax: 100n }, { txn: "tx_edit", ref: "B", amount: 1200n, tax: 200n }]);
      assert.deepEqual([d.credit, d.cashTax, d.refundable], [0n, 0n, 0n]);
      for (const k of ["A", "B", "shipping"]) {
        const id = k === "shipping" ? "shipping" : o.names.id(k);
        const L = d.lines[id];
        assert.deepEqual([L.out, L.outTax], [L.collected, L.collectedTax], `${k} refunded exactly`);
      }
    });
  }

  for (const reverse of [false, true]) {
    test(`a goodwill amount on top of line A, all cash on pi_edit (legs ${reverse ? "split reversed" : "today"})`, async () => {
      const o = await order(setup(B));
      const legs = reverse ? [st("pi_orig", 400n), st("pi_edit", 800n)] : [st("pi_edit", 1200n)];
      const { run, settle, entries } = o;
      const planned = await run({ type: "refund", key: "r", refundId: "r", G: 100n, lines: [{ line: "A", qty: 1n }], legs } as Command);
      for (const ref of new Set(legs.map((l) => l.ref))) await run({ type: "book_refund", key: `b:${ref}`, scope: planned[0].group_seq, ref, refundId: "r" });
      const refunds = (await entries()).filter((e) => e.kind === "refund");
      const onA = refunds.filter((e) => e.line_id != null), onOrder = refunds.filter((e) => e.target === "order");
      assert.deepEqual([-onA.reduce((s, e) => s + e.amount_minor, 0n), -onA.reduce((s, e) => s + e.tax_minor, 0n)], [1100n, 100n]);
      assert.deepEqual([-onOrder.reduce((s, e) => s + e.amount_minor, 0n), -onOrder.reduce((s, e) => s + e.tax_minor, 0n)], [100n, 0n]);
      await settle("rev", [{ txn: "tx_orig", ref: "A", amount: 1100n, tax: 100n }]);
    });
  }

  for (const reverse of [false, true]) {
    test(`a return-tied refund of A paid on the edit payment (legs ${reverse ? "split reversed" : "today"})`, async () => {
      const o = await order(setup(B));
      await o.run({ type: "return_receive", key: "recv", returnId: "ret1", gen: 0, lines: [{ line: "A", qty: 1n }] });
      const legs = reverse ? [st("pi_orig", 100n), st("pi_edit", 1000n)] : [st("pi_edit", 1100n)];
      const { booked } = await o.refund("r", { lines: [{ line: "A", qty: 1n }], returnId: "ret1", gen: 0, legs });
      assert.deepEqual(Object.values(booked).reduce((s, x) => [s[0] + x[0], s[1] + x[1]], [0n, 0n]), [1100n, 100n]);
      await o.settle("rev", [{ txn: "tx_orig", ref: "A", amount: 1100n, tax: 100n }]);
    });
  }

  test("still refused stripe_tax_split when no recorded tax fact covers the tax: A's fact never recorded, cash on the edit payment", async () => {
    const cmds = setup(B).map((c) => (c.key === "t1" ? { ...c, facts: c.facts!.filter((f) => f.ref !== "A") } : c));
    const o = await order(cmds);
    await assert.rejects(o.refund("r", { lines: [{ line: "A", qty: 1n }], legs: [st("pi_edit", 1100n)] }), /stripe_tax_split/);
  });

  // ---- Round 2 (LEDREV6B finding 1): an engine leg matches a bucket on its own charge and also carries cash for goodwill, for another
  // charge's line, or for shipping in another bucket. Each case was refused stripe_tax_bucket before the spill pass could carry it. ----
  const A = { line: "A", qty: 1n }, Bq = { line: "B", qty: 1n };
  const all3 = [{ txn: "tx_orig", ref: "A", amount: 1100n, tax: 100n }, { txn: "tx_orig", ref: "shipping", amount: 550n, tax: 50n }, { txn: "tx_edit", ref: "B", amount: 1200n, tax: 200n }];

  test("S06 one engine charge: shipping 550 plus goodwill 100 on pi_orig 650", async () => {
    const o = await order(setup(B).slice(0, 3), ["A"]);
    const { booked } = await o.refund("r", { shippingRefund: { amount: 550n }, G: 100n, legs: [st("pi_orig", 650n)] });
    assert.deepEqual(booked, { "pi_orig:shipping": [550n, 50n], "pi_orig:order": [100n, 0n] });
    assert.equal((await o.settle("rev", [{ txn: "tx_orig", ref: "shipping", amount: 550n, tax: 50n }])).credit, 0n);
  });

  test("S06b one engine charge holding A and B: line A plus goodwill 100 on pi_orig 1200", async () => {
    const o = await order([
      { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 1100n, tax: 100n }, { line: "B", qty: 1n, amount: 1100n, tax: 100n }] },
      { type: "pay", key: "pay", ref: "pi_orig", amount: 2200n, tax: 200n, taxOwner: "engine", taxTxn: "tx_orig" },
      { type: "tax", key: "t1", facts: [{ owner: "engine", txn: "tx_orig", ref: "A", amount: 1100n, tax: 100n, id: "f_A" }, { owner: "engine", txn: "tx_orig", ref: "B", amount: 1100n, tax: 100n, id: "f_B" }] },
    ]);
    const { booked } = await o.refund("r", { lines: [A], G: 100n, legs: [st("pi_orig", 1200n)] });
    assert.deepEqual(booked, { "pi_orig:A": [1100n, 100n], "pi_orig:order": [100n, 0n] });
    assert.equal((await o.settle("rev", [{ txn: "tx_orig", ref: "A", amount: 1100n, tax: 100n }])).credit, 0n);
  });

  const step1s: [string, Leg[]][] = [["pi_edit 550", [st("pi_edit", 550n)]], ["pi_edit 300 + pi_orig 250", [st("pi_edit", 300n), st("pi_orig", 250n)]],
    ["pi_orig 250 + pi_edit 300", [st("pi_orig", 250n), st("pi_edit", 300n)]]];
  for (const [name, step1] of step1s) for (const reverse of [false, true]) {
    test(`7A step 2: shipping on ${name}, then A + B together on what each charge has left (${reverse ? "pi_orig first" : "pi_edit first"})`, async () => {
      const o = await order(setup(B));
      await o.refund("r1", { shippingRefund: { amount: 550n }, legs: step1 });
      const left = (ref: string, paid: bigint) => paid - step1.filter((l) => l.ref === ref).reduce((s, l) => s + l.amount, 0n);
      const legs = [st("pi_edit", left("pi_edit", 1200n)), st("pi_orig", left("pi_orig", 1650n))];
      await o.refund("r2", { lines: [A, Bq], legs: reverse ? legs.toReversed() : legs });
      assert.deepEqual(await o.totals(), { shipping: [550n, 50n], A: [1100n, 100n], B: [1200n, 200n] });
      const d = await o.settle("rev", all3);
      assert.deepEqual([d.credit, d.refundable], [0n, 0n]);
    });
  }

  test("S16 JPY tax-inclusive 7A: shipping 551 on pi_edit, then A + B on pi_edit 226 + pi_orig 1654", async () => {
    const o = await order([
      { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 1103n, incl: 100n }], shipping: { amount: 551n, incl: 50n } },
      { type: "pay", key: "pay", ref: "pi_orig", amount: 1654n, tax: 150n, taxOwner: "engine", taxTxn: "tx_orig" },
      { type: "tax", key: "t1", facts: [{ owner: "engine", txn: "tx_orig", ref: "A", amount: 1103n, tax: 100n, id: "f_A" }, { owner: "engine", txn: "tx_orig", ref: "shipping", amount: 551n, tax: 50n, id: "f_s" }] },
      { type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: 1n, amount: 777n, incl: 71n }] },
      { type: "pay", key: "pay2", ref: "pi_edit", amount: 777n, tax: 71n, taxOwner: "engine", taxTxn: "tx_edit" },
      { type: "tax", key: "t2", facts: [{ owner: "engine", txn: "tx_edit", ref: "B", amount: 777n, tax: 71n, id: "f_B" }] },
    ], ["A", "B"], true, "JPY");
    await o.refund("r1", { shippingRefund: { amount: 551n }, legs: [st("pi_edit", 551n)] });
    await o.refund("r2", { lines: [A, Bq], legs: [st("pi_edit", 226n), st("pi_orig", 1654n)] });
    assert.deepEqual(await o.totals(), { shipping: [551n, 50n], A: [1103n, 100n], B: [777n, 71n] });
    const d = await o.settle("rev", [{ txn: "tx_orig", ref: "A", amount: 1103n, tax: 100n }, { txn: "tx_orig", ref: "shipping", amount: 551n, tax: 50n }, { txn: "tx_edit", ref: "B", amount: 777n, tax: 71n }]);
    assert.deepEqual([d.credit, d.refundable], [0n, 0n]);
  });

  // S07 and S08: settled edited orders, one refund of lines on both charges with the legs today's allocateLegs gives (edit payment first).
  const edited = (changes: NonNullable<Command["changes"]>, paid: bigint, tax: bigint): Command[] => [
    { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 1100n, tax: 100n }] },
    { type: "pay", key: "pay", ref: "pi_orig", amount: 1100n, tax: 100n, taxOwner: "engine", taxTxn: "tx_orig" },
    { type: "tax", key: "t1", facts: [{ owner: "engine", txn: "tx_orig", ref: "A", amount: 1100n, tax: 100n, id: "f_A" }] },
    { type: "edit", key: "e1", editId: "e1", changes },
    { type: "pay", key: "pay2", ref: "pi_edit", amount: paid, tax, taxOwner: "engine", taxTxn: "tx_edit" },
    { type: "tax", key: "t2", facts: changes.map((c, i) => ({ owner: "engine", txn: "tx_edit", ref: c.line, amount: c.amount!, tax: c.tax!, id: `f_e${i}` })) },
  ];
  for (const reverse of [false, true]) {
    test(`S07 edit adds 2 x B 1200/200; refund 1 A + 1 B on pi_edit 1200 + pi_orig 500 (${reverse ? "pi_orig first" : "pi_edit first"})`, async () => {
      const o = await order(edited([{ line: "B", qty: 2n, amount: 1200n, tax: 200n }], 1200n, 200n));
      const legs = [st("pi_edit", 1200n), st("pi_orig", 500n)];
      await o.refund("r", { lines: [A, Bq], legs: reverse ? legs.toReversed() : legs });
      assert.deepEqual(await o.totals(), { A: [1100n, 100n], B: [600n, 100n] });
      await o.settle("rev", [{ txn: "tx_orig", ref: "A", amount: 1100n, tax: 100n }, { txn: "tx_edit", ref: "B", amount: 600n, tax: 100n }]);
    });
    test(`S08 edit adds B 600/100 and C 1000/0; refund A + B on pi_edit 1600 + pi_orig 100 (${reverse ? "pi_orig first" : "pi_edit first"})`, async () => {
      const o = await order(edited([{ line: "B", qty: 1n, amount: 600n, tax: 100n }, { line: "C", qty: 1n, amount: 1000n, tax: 0n }], 1600n, 100n), ["A", "B", "C"]);
      const legs = [st("pi_edit", 1600n), st("pi_orig", 100n)];
      await o.refund("r", { lines: [A, Bq], legs: reverse ? legs.toReversed() : legs });
      assert.deepEqual(await o.totals(), { A: [1100n, 100n], B: [600n, 100n] });
      await o.settle("rev", [{ txn: "tx_orig", ref: "A", amount: 1100n, tax: 100n }, { txn: "tx_edit", ref: "B", amount: 600n, tax: 100n }]);
    });
  }

  test("S09 an edit raises shipping by 110/10 on pi_edit; a shipping-only refund of 660 on pi_edit", async () => {
    const o = await order([...setup(B).slice(0, 3),
      { type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: 1n, amount: 1000n, tax: 0n }, { line: "shipping", amount: 110n, tax: 10n }] },
      { type: "pay", key: "pay2", ref: "pi_edit", amount: 1110n, tax: 10n, taxOwner: "engine", taxTxn: "tx_edit" },
      { type: "tax", key: "t2", facts: [{ owner: "engine", txn: "tx_edit", ref: "B", amount: 1000n, tax: 0n, id: "f_B" }, { owner: "engine", txn: "tx_edit", ref: "shipping", amount: 110n, tax: 10n, id: "f_s2" }] },
    ] as Command[]);
    await o.refund("r", { shippingRefund: { amount: 660n }, legs: [st("pi_edit", 660n)] });
    assert.deepEqual(await o.totals(), { shipping: [660n, 60n] });
    await o.settle("rev", [{ txn: "tx_orig", ref: "shipping", amount: 550n, tax: 50n }, { txn: "tx_edit", ref: "shipping", amount: 110n, tax: 10n }]);
  });

  // Still refused: Stripe lowers a kept charge's tax only when that charge itself is refunded. The writer must send this cash to the
  // charge that paid for the line (LEDGER2B, src/orders/payment-intents.ts); the planner refuses rather than book tax Stripe never lowers.
  test("S10 still refused: stripe_kept pi_orig holds shipping; a shipping-only refund on the engine edit payment", async () => {
    const o = await order([
      { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 1100n, tax: 100n }], shipping: { amount: 550n, tax: 50n } },
      { type: "pay", key: "pay", ref: "pi_orig", amount: 1650n, tax: 150n, taxOwner: "stripe_kept" },
      ...setup(B).slice(3),
    ]);
    await assert.rejects(o.refund("r", { shippingRefund: { amount: 550n }, legs: [st("pi_edit", 550n)] }), /stripe_tax_split/);
  });
  test("S17 still refused: engine pi_orig, stripe_kept pi_edit; A on pi_edit is accepted, then B + shipping on pi_edit 100 + pi_orig 1650", async () => {
    const o = await order(setup(B, "stripe_kept"));
    await o.refund("r1", { lines: [A], legs: [st("pi_edit", 1100n)] });
    await assert.rejects(o.refund("r2", { lines: [Bq], shippingRefund: { amount: 550n }, legs: [st("pi_edit", 100n), st("pi_orig", 1650n)] }), /stripe_tax_split/);
  });
  // OPEN (LEDGER2B, docs/money-ledger-step1.md): one refunded line's unused recorded engine tax backs another line's tax, so an engine
  // leg can carry a Stripe-kept line's tax. Line tax stays exact and stripe_tax_due opens, because the kept bucket on pi_orig is not
  // lowered. A cap per line would refuse refunds that are accepted today; that needs a decision. These tests pin today's behaviour.
  const keptWithEngineEdit: Command[] = [
    { type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 1100n, tax: 100n }], shipping: { amount: 550n, tax: 50n } },
    { type: "pay", key: "pay", ref: "pi_orig", amount: 1650n, tax: 150n, taxOwner: "stripe_kept" },
    { type: "edit", key: "e1", editId: "e1", changes: [{ line: "B", qty: 2n, amount: 2400n, tax: 400n }] },
    { type: "pay", key: "pay2", ref: "pi_edit", amount: 2400n, tax: 400n, taxOwner: "engine", taxTxn: "tx_edit" },
    { type: "tax", key: "t2", facts: [{ owner: "engine", txn: "tx_edit", ref: "B", amount: 2400n, tax: 400n, id: "f_B" }] },
  ];
  test("OPEN wrong owner: Stripe-kept pi_orig, engine pi_edit; shipping + 1 B on pi_edit 1750 is accepted with stripe_tax_due open", async () => {
    const o = await order(keptWithEngineEdit);
    const { booked } = await o.refund("r", { lines: [Bq], shippingRefund: { amount: 550n }, legs: [st("pi_edit", 1750n)] });
    assert.deepEqual(booked, { "pi_edit:B": [1200n, 200n], "pi_edit:shipping": [550n, 50n] });
    assert.deepEqual(await o.openFlags(), ["stripe_tax_due"]);
  });
  test("OPEN wrong owner: A + shipping + 1 B on pi_edit 2400 + pi_orig 450 is accepted with stripe_tax_due open", async () => {
    const o = await order(keptWithEngineEdit);
    await o.refund("r", { lines: [A, Bq], shippingRefund: { amount: 550n }, legs: [st("pi_edit", 2400n), st("pi_orig", 450n)] });
    assert.deepEqual(await o.totals(), { A: [1100n, 100n], B: [1200n, 200n], shipping: [550n, 50n] });
    assert.deepEqual(await o.openFlags(), ["stripe_tax_due"]);
  });
  test("still refused stripe_tax_split when A's fact was never recorded: A + B across both charges (the cap counts the tax engine legs took)", async () => {
    const o = await order(setup(B).map((c) => (c.key === "t1" ? { ...c, facts: c.facts!.filter((f) => f.ref !== "A") } : c)));
    await assert.rejects(o.refund("r", { lines: [A, Bq], legs: [st("pi_edit", 1200n), st("pi_orig", 1100n)] }), /stripe_tax_split/);
  });
});

// Cases 3/5/11 of LEDREV4: refund cash tax is exact per line and per order; across tenders with no engine tax owner it is pro rata by
// each leg's cash, so how refunds are grouped moves a few minor units of tax between those tenders (docs/money-ledger-step1.md).
describe("refund cash tax across non-engine tenders (pinned convention, LEDGER2A4)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_pool_tax"); });
  after(async () => { await t?.drop(); });
  test("exact per line and per order, pro rata across non-engine tenders", async () => {
    const totals: Record<string, string>[] = [];
    for (const refunds of [[{ lines: ["A", "B"], legs: [{ tender: "gift_card", ref: "gc_1", amount: 100n }, st("pi_1", 100n)] }],
      [{ lines: ["A"], legs: [{ tender: "gift_card", ref: "gc_1", amount: 80n }, st("pi_1", 20n)] }, { lines: ["B"], legs: [{ tender: "gift_card", ref: "gc_1", amount: 20n }, st("pi_1", 80n)] }]]) {
      const { orgId, orderId, lineIds } = await insertOrder(t.pool, { lines: ["A", "B"] });
      const names = new Names(lineIds);
      const run = async (cmd: Command) => {
        const r = await inTx(t.pool, (tx) => append(tx as unknown as Sql, orgId, orderId, mapCommand(cmd, names)));
        assert.ok(!("refused" in r), `${cmd.key}: ${json(r)}`);
        return r.entries as Entry[];
      };
      await run({ type: "place", key: "place", lines: [{ line: "A", qty: 1n, amount: 100n, tax: 20n }, { line: "B", qty: 1n, amount: 100n }] });
      await run({ type: "pay", key: "gc", tender: "gift_card", ref: "gc_1", amount: 100n, tax: 10n });
      await run({ type: "pay", key: "pay", ref: "pi_1", amount: 100n, tax: 10n });
      for (const [i, r] of refunds.entries()) {
        const planned = await run({ type: "refund", key: `r${i}`, refundId: `r${i}`, G: 0n, lines: r.lines.map((line) => ({ line, qty: 1n })), legs: r.legs });
        await run({ type: "book_refund", key: `b${i}`, scope: planned[0].group_seq, ref: "pi_1", refundId: `r${i}` });
      }
      const es = await readEntries(t.pool as unknown as Sql, orgId, orderId);
      const by = (k: (e: Entry) => string) => {
        const m = new Map<string, bigint[]>();
        for (const e of es.filter((x) => x.kind === "refund")) { const v = m.get(k(e)) ?? [0n, 0n]; v[0] -= e.amount_minor; v[1] -= e.tax_minor; m.set(k(e), v); }
        return Object.fromEntries([...m].sort().map(([a, v]) => [a, `${v[0]}/${v[1]}`]));
      };
      const d = derive(newOrder(orderId).header, es);
      assert.deepEqual([d.credit, d.cashTax, d.taxOnCredit], [0n, 0n, 0n]);
      assert.deepEqual((await ruleRows(t.pool, orgId, orderId)).filter((r) => !r.rule.startsWith("P1")), []);
      totals.push({ ...by((e) => `line:${names.name(e.line_id!)}`), ...by(() => "order"), ...by((e) => `charge:${e.tender_ref}`) });
    }
    // Per line and per order the two groupings agree exactly.
    for (const k of ["line:A", "line:B", "order"]) assert.equal(totals[0][k], totals[1][k], k);
    assert.deepEqual(totals[0], { "line:A": "100/20", "line:B": "100/0", order: "200/20", "charge:gc_1": "100/10", "charge:pi_1": "100/10" });
    // Per charge the tax follows each refund's cash pro rata: 16 and 4 here, against 10 and 10 in one refund. Nothing reads tax per tender.
    assert.deepEqual([totals[1]["charge:gc_1"], totals[1]["charge:pi_1"]], ["100/16", "100/4"]);
  });
});
