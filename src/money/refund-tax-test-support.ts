import type { Command, Entry } from "./ledger.ts";
import { random } from "./test-support.ts";

type Legs = NonNullable<Command["legs"]>;

export function permutations(legs: Legs): Legs[] {
  if (!legs.length) return [[]];
  return legs.flatMap((leg, i) => permutations(legs.filter((_, k) => k !== i)).map((rest) => [leg, ...rest]));
}

export function refundCells(entries: Entry[]) {
  return entries.filter((e) => e.kind === "refund" || e.kind === "reserve").map((e) => ({
    line: e.line_id ?? e.target, ref: e.tender_ref, returnId: e.return_id,
    amount: e.amount_minor, tax: e.tax_minor + e.included_tax_minor,
  })).sort((a, b) => `${a.line}:${a.ref}:${a.returnId}`.localeCompare(`${b.line}:${b.ref}:${b.returnId}`));
}

export function bookedByLine(entries: Entry[], name = (line: string) => line) {
  const totals: Record<string, { amount: bigint; tax: bigint }> = {};
  for (const cell of refundCells(entries.filter((e) => e.kind === "refund"))) {
    const total = totals[name(cell.line)] ??= { amount: 0n, tax: 0n };
    total.amount -= cell.amount;
    total.tax -= cell.tax;
  }
  return totals;
}

export function refundTaxScenarios(seed: number, count: number) {
  const r = random(seed);
  return Array.from({ length: count }, (_, i) => {
    const taxesIncluded = r.chance(0.5);
    const sold = Array.from({ length: 3 }, (_, k) => {
      const qty = r.int(2, 5);
      const net = BigInt(qty * r.int(2, 301) + r.int(0, qty - 1));
      const tax = r.big(0n, net);
      return { line: `L${k}`, qty, net, tax };
    });
    const lines = sold.map(({ line, qty, net, tax }) => ({ line, qty: BigInt(qty), amount: net + tax, [taxesIncluded ? "incl" : "tax"]: tax }));
    const total = Object.fromEntries(lines.map((l, k) => [l.line, { amount: l.amount, tax: sold[k].tax }]));
    const totalCash = lines.reduce((s, l) => s + l.amount, 0n);
    const totalTax = sold.reduce((s, l) => s + l.tax, 0n);
    const tenders = ["pi_0", "pi_1", "pi_2"].map((ref, k) => ({ ref, tender: k === 0 && i % 2 ? "gift_card" : "stripe" }));
    const payout = (expected: typeof total, takes: NonNullable<Command["lines"]>, key: string, returning: boolean) => {
      const targets = Object.entries(expected).map(([line, { amount }]) => ({ target: "line", line, amount, ...(returning ? { returnId: "ret", gen: 0 } : {}) }));
      let left = targets.reduce((s, t) => s + t.amount, 0n);
      const legs = tenders.map(({ tender, ref }, k) => {
        const amount = k === 2 ? left : r.big(0n, left);
        left -= amount;
        return { tender, ref, amount };
      }).filter((l) => l.amount > 0n);
      return { expected, refund: { type: "refund", key, refundId: key, G: 0n, lines: takes, legs } satisfies Command, targets };
    };
    const unitPayouts: ReturnType<typeof payout>[] = [];
    const paid = sold.map(() => 0);
    while (sold.some((l, k) => paid[k] < l.qty)) {
      const next = sold.map((l, k) => r.int(0, l.qty - paid[k]));
      if (!next.some((n) => n > 0)) next[sold.findIndex((l, k) => paid[k] < l.qty)] = 1;
      const amounts: typeof total = {};
      const take = sold.flatMap(({ line, qty, net, tax }, k) => {
        if (!next[k]) return [];
        const share = (amount: bigint, n: number) => (amount * BigInt(n) * 2n + BigInt(qty)) / BigInt(qty * 2);
        const delta = (amount: bigint) => share(amount, paid[k] + next[k]) - share(amount, paid[k]);
        amounts[line] = { amount: delta(net) + delta(tax), tax: delta(tax) };
        paid[k] += next[k];
        return [{ line, qty: BigInt(next[k]) }];
      });
      unitPayouts.push(payout(amounts, take, `u${unitPayouts.length}`, false));
    }
    const returnPayouts = sold.map(({ line, qty }, k) => payout({ [line]: total[line] }, [{ line, qty: BigInt(qty) }], `r${k}`, true));
    const funded = (payouts: ReturnType<typeof payout>[]): Command[] => {
      let seen = 0n;
      const taxAt = (cash: bigint) => (cash * totalTax + totalCash / 2n) / totalCash;
      return tenders.flatMap((p, k) => {
        const amount = payouts.flatMap((step) => step.refund.legs).filter((leg) => leg.ref === p.ref).reduce((s, l) => s + l.amount, 0n);
        const tax = taxAt(seen + amount) - taxAt(seen);
        seen += amount;
        return amount > 0n ? [{ type: "pay", key: `p${k}`, ...p, amount, tax }] : [];
      });
    };
    return { taxesIncluded, lines, total, unitPayouts, returnPayouts, funded };
  });
}
