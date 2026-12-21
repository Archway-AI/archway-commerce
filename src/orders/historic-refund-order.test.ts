// TAXREC14 item 1 (Codex TAXREV12 P1): where a historic refund (no write_seq: checkout/backfill-refunds.ts wrote it after db/0732) goes in
// timelineMoney. Its money left after the placement payments that funded it and before every later numbered row, so the same history read with the
// refund numbered in that place (placement, refunds, edits, payments) gives the same balance and the same refund room. No database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { owedAtTotal, timelineMoney } from "./edit-balance.ts";
import type { TimelineInput } from "./edit-balance.ts";

const here = new URL("./", import.meta.url);
/** Whether this checkout has the commit. A squashed public export does not have the commits before the squash. */
function hasGitCommit(sha: string): boolean {
  try { execFileSync("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: here, stdio: "ignore" }); return true; } catch { return false; }
}

type Refund = TimelineInput["refunds"][number];
const T0 = Date.UTC(2026, 0, 1);
const at = (ms = 0) => new Date(T0 + ms);
/** `placement`: the order's checkout paid it (db/0732 cm__money_timeline_rows `first`); a cashier's, an edit link's or an exchange's payment is not. */
const payment = (id: string, seq: bigint | null, amount: bigint, ms = 0, placement = id === "p-placement") => ({ id, seq, at: at(ms), amount, placement });
const refund = (id: string, seq: bigint | null, amount: bigint, ms = 0, base = false): Refund =>
  ({ id, seq, at: at(ms), base, askedSeq: base ? seq : null, returnId: null, amount });
const edit = (id: string, seq: bigint, lines: [string, bigint][], ms = 0) => ({
  id, seq, at: at(ms), absorbed: 0n, amount: lines.reduce((s, [, g]) => s + g, 0n),
  changes: lines.map(([lineId, gross]) => ({ op: gross > 0n ? "add" as const : "remove" as const, lineId, variantId: null, title: lineId,
    fromQuantity: gross > 0n ? 0 : 1, toQuantity: gross > 0n ? 1 : 0, unitPriceMinor: String(gross < 0n ? -gross : gross), grossMinor: String(gross) })),
});

/** What the order owes (positive) or may refund (negative), and what a direct refund may take: the engine's two reads (balanceAtTotal, directRefundRoom). */
function read(input: Omit<TimelineInput, "returnedAdded">, total: bigint, refunded: bigint) {
  const money = timelineMoney({ ...input, returnedAdded: new Map() });
  return { owed: owedAtTotal(total, { capturedMinor: input.order.capturedMinor, refundedMinor: refunded }, money.applied, 0n), room: money.refundable };
}

/** mulberry32: a seeded generator, so a failure names its case. */
function generator(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)) };
}

describe("a historic refund with no number counts after the placement payments and before every later numbered row", () => {
  test("Codex TAXREV12 P1: CAD 10 sale captured CAD 12, the CAD 2 excess refunded, a CAD 20 addition asks CAD 20; refund room CAD 10", () => {
    for (const seq of [null, 2n]) {
      const got = read({
        order: { totalMinor: 1000n, capturedMinor: 1200n, status: "open" },
        payments: [payment("p-placement", 1n, 1200n)], refunds: [refund("r-excess", seq, 200n)], edits: [edit("e-add", 3n, [["A", 2000n]])],
      }, 3000n, 200n);
      assert.deepEqual(got, { owed: 2000n, room: 1000n }, `refund numbered ${seq}`);
    }
  });

  test("Codex TAXREV12 at-price control: CAD 40 sale, historic CAD 4 and CAD 6 refunds, CAD 20 addition, CAD 20 cashier payment, CAD 7 Base request", () => {
    const history = (seqs: [bigint | null, bigint | null]) => ({
      order: { totalMinor: 4000n, capturedMinor: 6000n, status: "open" },
      payments: [payment("p-placement", 1n, 4000n), payment("p-cashier", 5n, 2000n)],
      refunds: [refund("r-4", seqs[0], 400n), refund("r-6", seqs[1], 600n), refund("b-7", 6n, 700n, 0, true)],
      edits: [edit("e-add", 4n, [["A", 2000n]])],
    });
    const numbered = read(history([2n, 3n]), 6000n, 1700n);
    assert.deepEqual(numbered, { owed: 0n, room: 4300n });
    assert.deepEqual(read(history([null, null]), 6000n, 1700n), numbered);
  });

  test("Codex TAXREV12: a CAD 34 historic refund leaves CAD 6 after a cut, an addition spends it, a later CAD 4 Base refund leaves CAD 14 owed", () => {
    const history = (seq: bigint | null) => ({
      order: { totalMinor: 4000n, capturedMinor: 4000n, status: "open" },
      payments: [payment("p-placement", 1n, 4000n)],
      refunds: [refund("r-34", seq, 3400n), refund("b-4", 5n, 400n, 0, true)],
      edits: [edit("e-cut", 3n, [["X", -2000n]]), edit("e-add", 4n, [["A", 2000n]])],
    });
    const numbered = timelineMoney({ ...history(2n), returnedAdded: new Map() });
    const historic = timelineMoney({ ...history(null), returnedAdded: new Map() });
    assert.equal(owedAtTotal(4000n, { capturedMinor: 4000n, refundedMinor: 3800n }, numbered.applied, 0n), 1400n);
    assert.deepEqual(historic, numbered);
  });

  // The property Codex checked on 6,000 histories (refund-property.mjs), on the engine's own arithmetic: one placement payment that may overcapture,
  // one or two cash refunds (the first the excess when it overcaptured), an addition, then sometimes a cashier payment of what it left owed. The
  // refunds are read numbered (placement, refunds, edit, payment) and with no number (the backfill); the placement payment's number is anywhere
  // below the edit's (db/0732 numbers placement payments below an order's lowest). Times vary by 0 or 3 s either way; no rule reads them.
  test("on 600 generated histories, the refunds with no number read as the same refunds numbered after the placement payment", () => {
    const r = generator(0x7a5ec14);
    let overcaptured = 0;
    for (let n = 0; n < 600; n++) {
      const total = BigInt(r.int(500, 5000));
      const excess = n % 2 ? BigInt(r.int(1, 1000)) : 0n;
      if (excess) overcaptured++;
      const captured = total + excess;
      const amounts = [excess || BigInt(r.int(1, Number(total) / 2)), ...(r.int(0, 1) ? [BigInt(r.int(1, Number(total) / 2))] : [])];
      const refunded = amounts.reduce((s, a) => s + a, 0n);
      const addition = BigInt(r.int(100, 3000));
      const skew = () => [-3000, 0, 3000][r.int(0, 2)];
      const placementSeq = BigInt(r.int(-50, 9));
      const history = (numbered: boolean, cashier: bigint) => ({
        order: { totalMinor: total, capturedMinor: captured + cashier, status: "open" },
        payments: [payment("p-placement", placementSeq, captured), ...(cashier ? [payment("p-cashier", 30n, cashier, skew())] : [])],
        refunds: amounts.map((a, i) => refund(`r-${i}`, numbered ? 10n + BigInt(i) : null, a, skew())),
        edits: [edit("e-add", 20n, [["A", addition]], skew())],
      });
      const before = read(history(true, 0n), total + addition, refunded);
      const cashier = before.owed > 0n && r.int(0, 1) ? before.owed : 0n;
      const numbered = read(history(true, cashier), total + addition, refunded);
      const historic = read(history(false, cashier), total + addition, refunded);
      const label = `case ${n}: total ${total}, captured ${captured}, refunds ${amounts.join("+")}, addition ${addition}, cashier ${cashier}`;
      assert.deepEqual(historic, numbered, label);
      // Independently: the excess returned leaves nothing to settle, so the addition is owed in full less what the cash refunds left as credit.
      if (!cashier) assert.equal(before.owed, addition, label);
    }
    assert.equal(overcaptured, 300);
  });

  // TAXREC15 item 1 (Codex TAXREV13 P1): a numbered payment that is not a placement payment (an exchange's charge, an edit's link, a cashier)
  // after the historic refund. Its number may be below every numbered edit and refund; it still counts after the refund, as the same history
  // with the refund numbered between the placement payment and it does.
  test("on 600 generated histories, a historic refund before an exchange or edit payment reads as the same refund numbered before it", () => {
    const r = generator(0x7a5ec15);
    let overcaptured = 0, withEdit = 0, lowExchange = 0;
    for (let n = 0; n < 600; n++) {
      const total = BigInt(r.int(500, 5000));
      const excess = n % 2 ? BigInt(r.int(1, 1000)) : 0n;
      if (excess) overcaptured++;
      const goodwill = excess && r.int(0, 1) ? excess : BigInt(r.int(1, Number(total) / 2));
      const exchange = BigInt(r.int(100, 3000));
      const exchangeSeq = r.int(0, 1) ? 2n : 30n;
      if (exchangeSeq === 2n) lowExchange++;
      const addition = r.int(0, 1) ? BigInt(r.int(100, 3000)) : 0n;
      if (addition) withEdit++;
      const skew = () => [-3000, 0, 3000][r.int(0, 2)];
      const placementSeq = BigInt(r.int(-50, 0));
      const history = (numbered: boolean) => ({
        order: { totalMinor: total, capturedMinor: total + excess + exchange, status: "open" },
        payments: [payment("p-placement", placementSeq, total + excess), payment("p-exchange", exchangeSeq, exchange, skew())],
        refunds: [refund("r-goodwill", numbered ? 1n : null, goodwill, skew())],
        edits: addition ? [edit("e-add", 20n, [["A", addition]], skew())] : [],
      });
      // The exchange raised the price by what its charge took (orders/edit.ts currentTotal: total + exchange_paid_minor).
      const price = total + exchange + addition;
      const numbered = read(history(true), price, goodwill);
      const historic = read(history(false), price, goodwill);
      const label = `case ${n}: total ${total}, excess ${excess}, goodwill ${goodwill}, exchange ${exchange} at ${exchangeSeq}, addition ${addition}`;
      assert.deepEqual(historic, numbered, label);
      // Independently: the goodwill settles only the overcapture's excess, so what is owed is the addition less the excess the goodwill left.
      assert.equal(historic.owed, addition - excess + (goodwill < excess ? goodwill : excess), label);
    }
    assert.deepEqual([overcaptured, withEdit > 250, lowExchange > 250], [300, true, true]);
  });

  // The rows a completed db/0732 and today's writers store: every row numbered (no historic refund), imported orders' sales included. The order of
  // 586be004 (the previous head) and this one agree on every such history: zero differences, on every value timelineMoney returns.
  test("on 2,000 generated histories with every row numbered, the previous head's timeline and this one agree", { skip: hasGitCommit("586be004") ? false : "pre-squash commit 586be004 not present in this checkout" }, async () => {
    const old = await previousHead();
    const r = generator(0x7a5ec16);
    let differences = 0;
    for (let n = 0; n < 2000; n++) {
      let seq = BigInt(r.int(-20, 0));
      const next = () => (seq += BigInt(r.int(1, 3)));
      const total = BigInt(r.int(500, 5000));
      const captured = total + (r.int(0, 1) ? BigInt(r.int(0, 1000)) : 0n);
      // An imported order may hold two placement tenders (the sale and a gift card), numbered below everything else.
      const tenders = r.int(0, 2) === 0 ? [captured - captured / 3n, captured / 3n] : [captured];
      const payments = tenders.map((a, i) => payment(i ? `p-placement-${i}` : "p-placement", next(), a, 0, true));
      const refunds: Refund[] = [], edits: ReturnType<typeof edit>[] = [];
      let price = total, paid = captured, refunded = 0n;
      for (let k = r.int(1, 6); k > 0; k--) {
        const kind = r.int(0, 3);
        if (kind === 0) { const a = BigInt(r.int(100, 2000)); edits.push(edit(`e${k}`, next(), [[`L${k}`, a]], 0)); price += a; }
        else if (kind === 1 && price > 300n) { const a = BigInt(r.int(100, Number(price) / 3)); edits.push(edit(`e${k}`, next(), [[`X${k}`, -a]], 0)); price -= a; }
        else if (kind === 2) { const a = BigInt(r.int(100, 2000)); payments.push(payment(`p${k}`, next(), a, 0, false)); paid += a; }
        else if (paid - refunded > 100n) {
          const a = BigInt(r.int(1, Number(paid - refunded) / 2));
          refunds.push(refund(`r${k}`, next(), a, 0, r.int(0, 4) === 0)); refunded += a;
        }
      }
      const input = { order: { totalMinor: total, capturedMinor: paid, status: "open" }, payments, refunds, edits, returnedAdded: new Map() };
      const now = timelineMoney(input), was = old(input);
      if (JSON.stringify(now, big) !== JSON.stringify(was, big)) differences++;
    }
    assert.equal(differences, 0, `${differences} of 2000 numbered histories read differently from 586be004`);
  });
});

const big = (_k: string, v: unknown) => typeof v === "bigint" ? v.toString() : v instanceof Map ? [...v] : v;

/** timelineMoney as 586be004 (the previous head) shipped it, read from git, its imports pointed at this checkout. */
async function previousHead(): Promise<typeof timelineMoney> {
  const source = execFileSync("git", ["show", "586be004:src/orders/edit-balance.ts"], { cwd: here, encoding: "utf8" })
    .replace(/from "([^"]+)"/g, (_m, spec: string) => `from "${spec.startsWith(".") ? new URL(spec, here).href : import.meta.resolve(spec)}"`);
  const file = join(mkdtempSync(join(tmpdir(), "previous-head-")), "edit-balance.ts");
  writeFileSync(file, source);
  return (await import(file)).timelineMoney;
}
