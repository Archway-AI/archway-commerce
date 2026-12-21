// An independent ledger against the money timeline (edit-balance.ts timelineMoney), on random histories at five database clock skews (TAXREV2
// item 5, TR4-R1 A). The ledger never orders by time: it keeps what the customer was charged, what the shop holds, and the credit an edit spent,
// and values the basket after every action. The engine gets each event as the database would give it: edits stamped on the database clock,
// refunds and payments on the application clock, Base asks on the database clock, and every write numbered by the order's lock. It must agree
// at every skew on (a) the signed amount owed, (b) the credit, (c) the refund room and (d) what a late Base refund makes owed (the flag), which is
// what a payment link asks the payment double for. A short run is the default; MONEY_ORACLE_HISTORIES=5000 runs a long one.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OrderEditChange } from "../db/schema.ts";
import { owedAtTotal, timelineMoney } from "./edit-balance.ts";

const SKEWS = [0, -100, 100, -3000, 3000];
const HISTORIES = Number(process.env.MONEY_ORACLE_HISTORIES ?? 400);
const zero = (a: bigint) => (a > 0n ? a : 0n);
const min = (a: bigint, b: bigint) => (a < b ? a : b);

type Line = { id: string; gross: bigint; creditUsed: bigint };
type Edit = { id: string; seq: bigint; t: number; amount: bigint; changes: OrderEditChange[]; absorbed: bigint };
type Payment = { id: string; seq: bigint; t: number; amount: bigint };
type Refund = { id: string; seq: bigint; t: number; base: boolean; askedSeq: bigint | null; askedT: number | null; returnId: string | null; amount: bigint };
type Want = { owed: bigint; credit: bigint; room: bigint; flags: Map<string, bigint> };

/** The engine's view of a history at one skew: database-clock times move by `skew`, application-clock times do not. */
function engine(total: bigint, captured: bigint, refunded: bigint, reserved: bigint, gross: bigint, edits: Edit[], payments: Payment[], refunds: Refund[], skew: number) {
  const result = timelineMoney({
    order: { totalMinor: total, capturedMinor: captured, status: "open" },
    edits: edits.map(e => ({ ...e, at: new Date(e.t + skew) })),
    payments: payments.map(p => ({ ...p, at: new Date(p.t), placement: p.id === "placed" })),
    refunds: refunds.map(r => ({ ...r, at: new Date(r.t) })),
    returnedAdded: new Map(),
  });
  return { owed: owedAtTotal(gross, { capturedMinor: captured, refundedMinor: refunded }, result.applied, reserved), credit: result.credit, room: result.refundable, flags: result.shortfalls };
}

function history(seed: number) {
  let state = seed * 40009 + 7;
  const rand = (n: number) => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) % n; };
  const included = rand(2) === 0;
  let next = 0;
  const quote = (): Line => {
    const sticker = BigInt(25 + rand(1900)), rate = BigInt([0, 500, 850, 1300, 2000][rand(5)]);
    const tax = (sticker * rate + (included ? 10000n + rate : 10000n) / 2n) / (included ? 10000n + rate : 10000n);
    return { id: `line${++next}`, gross: sticker + (included ? 0n : tax), creditUsed: 0n };
  };
  const ship = quote().gross;
  const stock = new Map<string, Line>();
  for (let i = 0, n = 3 + rand(4); i < n; i++) { const l = quote(); stock.set(l.id, l); }
  const gross = () => [...stock.values()].reduce((s, l) => s + l.gross, ship);
  const initial = gross();
  let receipts = 0n, disbursed = 0n, reservations = 0n, concessions = 0n;
  const custody = () => receipts - disbursed - reservations;
  const position = () => gross() - concessions - custody();
  let seq = 0n, t = 100_000;
  const edits: Edit[] = [], payments: Payment[] = [], refunds: Refund[] = [];
  const flags = new Map<string, bigint>();
  /** A Base refund Base has accepted and Commerce has not stored yet: where it was asked, and the credit the order had then. */
  let asked: { seq: bigint; t: number; amount: bigint; credit: bigint; spent: bigint } | null = null;
  let spentByEdits = 0n;
  const snapshots: { want: Want; got: (skew: number) => Want }[] = [];
  const snapshot = () => {
    const owed = position(), credit = zero(-owed);
    const used = [...stock.values()].reduce((s, l) => s + l.creditUsed, 0n);
    const want = { owed, credit, room: credit + zero(custody() - credit - used), flags: new Map(flags) };
    const frozen = { total: initial, captured: receipts, refunded: disbursed, reserved: reservations, gross: gross(), edits: [...edits], payments: [...payments], refunds: [...refunds] };
    snapshots.push({ want, got: skew => engine(frozen.total, frozen.captured, frozen.refunded, frozen.reserved, frozen.gross, frozen.edits, frozen.payments, frozen.refunds, skew) });
  };
  const pay = (amount: bigint) => {
    receipts += amount;
    payments.push({ id: `p${seq}`, seq: ++seq, t: t + rand(90), amount });
  };
  /** A refund stored now. A Base one may have been asked earlier (`ask`): the credit it had then that edits spent since is owed again. */
  const refund = (amount: bigint, kind: "goodwill" | "base", pending: boolean, ask?: NonNullable<typeof asked>) => {
    const credit = zero(-position());
    const settled = min(credit, amount);
    const meant = ask ? min(amount, ask.credit) : settled;
    const shortfall = ask ? min(zero(meant - settled), zero(spentByEdits - ask.spent)) : 0n;
    const id = `r${seq + 1n}`;
    if (shortfall > 0n) flags.set(id, shortfall);
    if (pending) reservations += amount; else disbursed += amount;
    concessions += amount - settled - shortfall;
    refunds.push({ id, seq: ++seq, t, base: kind === "base", askedSeq: ask?.seq ?? (kind === "base" ? seq - 1n : null), askedT: ask?.t ?? null, returnId: null, amount });
  };
  const edit = (remove: Line | null, add: Line | null) => {
    const changes: OrderEditChange[] = [];
    const creditBefore = zero(-position());
    if (remove) {
      changes.push({ op: "set_quantity", lineId: remove.id, variantId: null, title: remove.id, fromQuantity: 1, toQuantity: 0, unitPriceMinor: String(remove.gross), grossMinor: String(-remove.gross), taxChangeMinor: "0" });
      stock.delete(remove.id);
    }
    if (add) {
      add.creditUsed = min(zero(custody() - (gross() - concessions)), add.gross);
      stock.set(add.id, add);
      changes.push({ op: "add", lineId: add.id, variantId: null, title: add.id, fromQuantity: 0, toQuantity: 1, unitPriceMinor: String(add.gross), grossMinor: String(add.gross), taxChangeMinor: "0" });
    }
    concessions = min(concessions, gross());
    spentByEdits += zero(creditBefore - zero(-position()));
    edits.push({ id: `e${seq}`, seq: ++seq, t: t + 5 + rand(40), changes, absorbed: 0n, amount: (add?.gross ?? 0n) - (remove?.gross ?? 0n) });
  };
  pay(initial);
  snapshot();
  t += 6000;
  for (let j = 0; j < 10; j++) {
    t += rand(2) ? 12 + rand(60) : 7000;
    const lines = [...stock.values()];
    const candidate = lines.length ? lines[rand(lines.length)] : null;
    const r = rand(10);
    if (asked && (r < 3 || j === 9)) {
      // Commerce stores the late answer: no other refund was stored meanwhile (two refunds racing for one credit is the owner's accepted policy).
      refund(asked.amount, "base", rand(3) === 0, asked);
      asked = null;
    } else if (!asked && r < 2 && custody() > 0n) {
      const credit = zero(-position());
      const amount = credit > 0n && rand(2) ? credit : 1n + BigInt(rand(Number(custody())));
      asked = { seq: ++seq, t: t - 3, amount, credit, spent: spentByEdits };
      continue;
    } else if (!asked && r < 4 && custody() > 0n) {
      refund(1n + BigInt(rand(Number(custody()))), rand(2) ? "base" : "goodwill", rand(3) === 0);
    } else if (position() > 0n && rand(2)) {
      pay(position());
    } else {
      const op = rand(3);
      edit(op === 0 || !candidate ? null : candidate, op === 1 && candidate ? null : quote());
    }
    snapshot();
  }
  return snapshots;
}

test(`the money timeline agrees with an independent ledger on ${HISTORIES} random histories at database clock skews ${SKEWS.join(", ")} ms`, () => {
  const table = new Map(SKEWS.map(s => [s, { owed: 0, credit: 0, room: 0, flags: 0 }]));
  const first: string[] = [];
  let prefixes = 0;
  for (let seed = 1; seed <= HISTORIES; seed++) {
    for (const [i, { want, got }] of history(seed).entries()) {
      prefixes++;
      for (const skew of SKEWS) {
        const g = got(skew);
        const row = table.get(skew)!;
        const wrong = (["owed", "credit", "room"] as const).filter(k => g[k] !== want[k]);
        const flagsDiffer = JSON.stringify([...g.flags].map(([k, v]) => [k, String(v)])) !== JSON.stringify([...want.flags].map(([k, v]) => [k, String(v)]));
        for (const k of wrong) row[k]++;
        if (flagsDiffer) row.flags++;
        if ((wrong.length || flagsDiffer) && first.length < 5) first.push(`seed ${seed} prefix ${i} skew ${skew}: ${wrong.join(",")}${flagsDiffer ? " flags" : ""} want ${JSON.stringify(want, (_, v) => typeof v === "bigint" ? String(v) : v instanceof Map ? [...v] : v)} got ${JSON.stringify(g, (_, v) => typeof v === "bigint" ? String(v) : v instanceof Map ? [...v] : v)}`);
      }
    }
  }
  console.log(`money oracle: ${HISTORIES} histories, ${prefixes} prefixes per skew`);
  for (const [skew, row] of table) console.log(`  skew ${String(skew).padStart(5)} ms: owed ${row.owed}, credit ${row.credit}, room ${row.room}, late-Base flags ${row.flags} wrong`);
  assert.deepEqual(first, []);
});

// TR4-R1 A: the three histories of the independent re-check, as the database stores them. B and A cost 1130 and 2260 with tax.
const app = (ms: number) => ms;
const line = (id: string, gross: bigint): OrderEditChange => ({ op: gross < 0n ? "set_quantity" : "add", lineId: id, variantId: null, title: id, fromQuantity: 0, toQuantity: 1, unitPriceMinor: String(gross < 0n ? -gross : gross), grossMinor: String(gross), taxChangeMinor: "0" });
const editOf = (id: string, seq: bigint, t: number, ...changes: OrderEditChange[]): Edit => ({ id, seq, t, changes, absorbed: 0n, amount: changes.reduce((s, c) => s + BigInt(c.grossMinor!), 0n) });

for (const skew of [0, 100, 300, 3000, -100, -300, -3000]) {
  test(`LB1 at ${skew} ms: a Base goodwill refund asked while an edit is made and paid is goodwill, nothing owed`, () => {
    const payments: Payment[] = [{ id: "placed", seq: 1n, t: app(0), amount: 3390n }, { id: "paid", seq: 4n, t: app(1075), amount: 2260n }];
    const edits = [editOf("addA", 3n, 1040, line("A", 2260n))];
    const refunds: Refund[] = [{ id: "base", seq: 5n, t: app(1100), base: true, askedSeq: 2n, askedT: 1000, returnId: null, amount: 500n }];
    const got = engine(3390n, 5650n, 500n, 0n, 5650n, edits, payments, refunds, skew);
    assert.equal(got.owed, 0n);
    assert.deepEqual([...got.flags], []);
  });

  test(`LB2 at ${skew} ms: a Base refund of a cut's credit, asked before an edit spends it again, makes that credit owed`, () => {
    const payments: Payment[] = [{ id: "placed", seq: 1n, t: app(0), amount: 3390n }, { id: "paid", seq: 3n, t: app(1075), amount: 2260n }];
    const edits = [editOf("addA", 2n, 1040, line("A", 2260n)), editOf("cutA", 4n, 9000, line("A", -2260n)), editOf("addA2", 6n, 9060, line("A2", 2260n))];
    const refunds: Refund[] = [{ id: "base", seq: 7n, t: app(9100), base: true, askedSeq: 5n, askedT: 9020, returnId: null, amount: 2260n }];
    const got = engine(3390n, 5650n, 2260n, 0n, 5650n, edits, payments, refunds, skew);
    assert.equal(got.owed, 2260n);
    assert.deepEqual([...got.flags], [["base", 2260n]]);
  });

  test(`the smallest random history at ${skew} ms: a swap paid before a late Base goodwill refund is stored leaves nothing owed`, () => {
    const payments: Payment[] = [{ id: "placed", seq: 1n, t: app(0), amount: 1332n }, { id: "paid", seq: 4n, t: app(105), amount: 928n }];
    const edits = [editOf("swap", 3n, 25, line("B", -1332n), line("A", 2260n))];
    const refunds: Refund[] = [{ id: "base", seq: 5n, t: app(108), base: true, askedSeq: 2n, askedT: 20, returnId: null, amount: 1197n }];
    const got = engine(1332n, 2260n, 1197n, 0n, 2260n, edits, payments, refunds, skew);
    assert.equal(got.owed, 0n);
    assert.deepEqual([...got.flags], []);
  });
}
