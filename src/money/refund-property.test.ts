// LEDGER2A3: the refund-tax properties on random orders and refund sequences (refund-history.ts), on the model and, for a sample, through
// the real Postgres appender. For every accepted refund:
//  (a) every permutation of its legs gives the same gross and tax per target;
//  (b) the same refund with targets declared from its stored cash amounts gives the same gross and tax per target;
//  (c) paying the refunds (and so the return takes) in the reverse order leaves every line with the same cash and tax paid out;
//  (d) once every unit and the shipping are refunded, cash tax, tax on credit and credit are zero and every line has paid out exactly what
//      it collected, tax included;
// and each line a refund lowers gets back exactly the tax of its units (units_refunded).
// Legs that send each line's cash back to the charge that paid it are never refused. Legs spread at random may be refused only when
// credit paid out with no line or shipping named puts an engine leg's net past its own bucket (stripe_tax_bucket) or no recorded engine
// fact of the refunded lines holds the tax (stripe_tax_split; docs/money-ledger-step1.md), and then in every leg order.
// PROPERTY_SEED and REFUND_PROPERTY_RUNS change the seed and the number of orders.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { testDatabase } from "../checkout/test-support.ts";
import { append as appendDb, readEntries, type Sql } from "./append.ts";
import { append, derive, plan, type Command, type Entry, type Order } from "./ledger.ts";
import { insertOrder, mapCommand, Names, ruleRows } from "./ledger-test-support.ts";
import { bookCommands, newHistoryOrder, perTarget, refundCommand, refundHistory, type History } from "./refund-history.ts";
import { permutations } from "./refund-tax-test-support.ts";
import { calculateRefundMath } from "../orders/refund-calc.ts";
import { extractIncludedTax, splitTaxInclusiveLine } from "./tax-inclusive.ts";
import { forAll, random, type Random } from "./test-support.ts";

const SEED = Number(process.env.PROPERTY_SEED ?? 20261212);
const RUNS = Number(process.env.REFUND_PROPERTY_RUNS ?? 2000);
const CROSS_CHARGE = new Set(["stripe_tax_bucket", "stripe_tax_split"]);
const json = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}` : x));

test("partial native inclusive refunds exhaust the discounted gross and included tax exactly once across split rows", () => {
  forAll(r => {
    const quantity = r.big(1n, 50n);
    const grossMinor = quantity * r.big(1n, 100000n);
    const discountMinor = r.big(0n, grossMinor);
    const paid = grossMinor - discountMinor;
    const { includedTaxMinor: taxMinor } = extractIncludedTax(paid, r.big(0n, 3000n));
    const rows = splitTaxInclusiveLine({ quantity, grossMinor, discountMinor, taxMinor });
    let refundedMinor = 0n;
    let refundedTax = 0n;
    for (const [id, row] of rows.entries()) {
      const placedQuantity = Number(row.quantity);
      let alreadyRefundedQty = 0;
      while (alreadyRefundedQty < placedQuantity) {
        const units = r.int(1, placedQuantity - alreadyRefundedQty);
        const refund = calculateRefundMath({
          currency: "CAD", subtotalMinor: grossMinor - taxMinor, discountMinor, taxMinor, shippingMinor: 0n, shippingTaxMinor: 0n,
          capturedMinor: paid, refundedMinor, pendingRefundsMinor: 0n, alreadyRefundedShippingMinor: 0n,
          alreadyRefundedTaxMinor: refundedTax, alreadyRefundedLineSubtotalsMinor: refundedMinor - refundedTax, sumOrderLinesTaxMinor: taxMinor,
          lines: [{ ...row, lineItemId: String(id), quantity: units, placedQuantity, alreadyRefundedQty,
            restockType: "NO_RESTOCK", locationId: null, restockable: false }],
        });
        assert.equal(refund.calculatedTotalMinor, refund.payableMinor);
        alreadyRefundedQty += units;
        refundedMinor += refund.payableMinor;
        refundedTax += refund.totalTaxMinor;
      }
    }
    assert.deepEqual([refundedMinor, refundedTax], [paid, taxMinor]);
  }, RUNS, SEED);
});

type Outcome = { lines: Record<string, [bigint, bigint]>; commands: Command[] } | { refused: string };

// The cash cells of a plan as declared targets: one per line, shipping and return, with the cash it stored.
function declaredTargets(entries: Entry[]): NonNullable<Command["targets"]> {
  const out: NonNullable<Command["targets"]> = [];
  for (const e of entries) {
    if ((e.kind !== "reserve" && e.kind !== "refund") || e.target === "order") continue;
    const amount = e.kind === "refund" ? -e.amount_minor : e.amount_minor;
    const same = out.find((t) => t.target === e.target && t.line === (e.line_id ?? undefined) && t.returnId === (e.return_id ?? undefined));
    if (same) same.amount += amount;
    else out.push({ target: e.target, ...(e.line_id ? { line: e.line_id } : {}), amount, ...(e.return_id ? { returnId: e.return_id, gen: e.return_generation ?? 0 } : {}) });
  }
  return out;
}

// Runs a history's refunds on the model in the given order, checking (a), (b), own tax at each refund and (d) at the end.
function runHistory(h: History, r: Random, byPayer: boolean, reverse: boolean, context: string): Outcome {
  const o: Order = newHistoryOrder(h);
  for (const cmd of h.setup) assert.equal(append(o, cmd).refused, undefined, `${context}: ${cmd.key}`);
  const steps = reverse ? h.refunds.toReversed() : h.refunds;
  const commands: Command[] = [];
  for (let n = 0; n < steps.length; n++) {
    const cmd = refundCommand({ ...h, refunds: steps }, o, n, r, byPayer);
    const at = `${context}; ${reverse ? "reversed " : ""}refund ${n}: ${json(cmd)}`;
    const prior = o.entries.slice();
    const res = append(o, cmd);
    const orders = permutations(cmd.legs!);
    if (res.refused) {
      assert.ok(!byPayer && CROSS_CHARGE.has(res.refused.code), `${at}: refused ${res.refused.code} ${res.refused.message}`);
      for (const legs of orders) assert.equal(plan({ ...cmd, legs }, o.header, prior, []).refused?.code, res.refused.code, `${at}: (a) refusal in leg order ${json(legs)}`);
      return { refused: res.refused.code };
    }
    const cells = perTarget(res.entries!);
    for (const legs of orders) {
      const p = plan({ ...cmd, legs }, o.header, prior, []);
      assert.equal(p.refused, undefined, `${at}: (a) leg order ${json(legs)} refused ${p.refused?.code}`);
      assert.deepEqual(perTarget(p.entries!), cells, `${at}: (a) leg order ${json(legs)}`);
    }
    const targets = declaredTargets(res.entries!);
    if (targets.length) {
      const p = plan({ ...cmd, targets }, o.header, prior, []);
      assert.equal(p.refused, undefined, `${at}: (b) declared ${json(targets)} refused ${p.refused?.code}`);
      assert.deepEqual(perTarget(p.entries!), cells, `${at}: (b) declared ${json(targets)}`);
    }
    for (const e of res.entries!) if (e.kind === "units_refunded" && e.target === "line")
      assert.equal(cells[e.line_id!]?.[1] ?? 0n, -(e.tax_minor + e.included_tax_minor), `${at}: line ${e.line_id} gets back its units' tax`);
    for (const b of bookCommands(cmd, res.entries!)) assert.equal(append(o, b).refused, undefined, `${at}: ${b.key}`);
    commands.push(cmd);
  }
  const d = derive(o.header, o.entries);
  assert.deepEqual([d.cashTax, d.taxOnCredit, d.credit], [0n, 0n, 0n], `${context}: (d) cash tax, tax on credit and credit after every refund`);
  const lines: Record<string, [bigint, bigint]> = {};
  for (const [k, L] of Object.entries(d.lines)) {
    assert.deepEqual([L.out, L.outTax + L.outIncl], [L.collected, L.collectedTax + L.collectedIncl], `${context}: (d) line ${k} paid out`);
    lines[k] = [L.out, L.outTax + L.outIncl];
  }
  return { lines, commands };
}

describe("refund tax properties on random orders and refund sequences (LEDGER2A3)", () => {
  test(`${RUNS} orders (seed ${SEED}): leg order, declared targets and payout order never change a line's tax; nothing is left at the end`, () => {
    const r = random(SEED);
    const counts = { orders: 0, refunds: 0, crossChargeRefused: 0 };
    for (let i = 0; i < RUNS; i++) {
      const h = refundHistory(r);
      const byPayer = r.chance(0.5);
      const context = `PROPERTY_SEED=${SEED} order ${i} (${byPayer ? "legs by payer" : "legs at random"}) ${json(h.setup)}`;
      const forward = runHistory(h, r, byPayer, false, context);
      counts.orders++;
      if ("refused" in forward) { counts.crossChargeRefused++; continue; }
      counts.refunds += forward.commands.length;
      if (h.refunds.length < 2) continue;
      const backward = runHistory(h, r, byPayer, true, context);
      if (!("refused" in backward)) assert.deepEqual(backward.lines, forward.lines, `${context}: (c) reverse payout order`);
    }
    console.log(`# refund properties: ${json(counts)}`);
    assert.ok(counts.refunds > RUNS, "the histories refund");
  });
});

describe("refund tax properties through the database (LEDGER2A3)", () => {
  let t: Awaited<ReturnType<typeof testDatabase>>;
  before(async () => { t = await testDatabase("money_refund_property"); });
  after(async () => { await t?.drop(); });

  test("a sample of random histories books the model's entries on Postgres and ends with no tax left and no rule row", async () => {
    const r = random(SEED + 1);
    let booked = 0;
    for (let i = 0; booked < 40 && i < 400; i++) {
      const h = refundHistory(r);
      const model = runHistory(h, r, true, false, `db sample ${i}`);
      if ("refused" in model) continue;
      const lines = [...new Set(h.sold.map((l) => l.line))];
      const { orgId, orderId, lineIds } = await insertOrder(t.pool, { lines, taxesIncluded: h.taxesIncluded });
      const names = new Names({ ...lineIds, hist: orderId });
      const o = newHistoryOrder(h);
      const run = async (cmd: Command) => {
        const tx = await t.pool.connect();
        try {
          await tx.query("begin");
          const res = await appendDb(tx as unknown as Sql, orgId, orderId, mapCommand(cmd, names));
          await tx.query("commit");
          const mine = append(o, cmd);
          assert.ok(!("refused" in res) && !mine.refused, `db sample ${i}: ${cmd.key}: ${json(res)} ${json(mine.refused)}`);
          return mine.entries!;
        } catch (error) { await tx.query("rollback"); throw error; } finally { tx.release(); }
      };
      for (const cmd of h.setup) await run(cmd);
      for (const cmd of model.commands) { const es = await run(cmd); for (const b of bookCommands(cmd, es)) await run(b); }
      const stored = await readEntries(t.pool as unknown as Sql, orgId, orderId);
      const d = derive(o.header, stored);
      assert.deepEqual([d.cashTax, d.taxOnCredit, d.credit], [0n, 0n, 0n], `db sample ${i}: stored balances`);
      assert.deepEqual(Object.fromEntries(Object.entries(d.lines).map(([k, L]) => [names.name(k), [L.out, L.outTax + L.outIncl]])), model.lines, `db sample ${i}: stored lines`);
      const rows = (await ruleRows(t.pool, orgId, orderId)).filter((x) => !x.rule.startsWith("P1"));
      assert.deepEqual(rows, [], `db sample ${i}: rule rows`);
      booked++;
    }
    assert.equal(booked, 40);
  });
});
