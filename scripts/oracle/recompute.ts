// The recompute pass: every order of a Shopify export replayed through the engine's own pure money functions, and the figures it gets
// compared with the figures Shopify reported. Nothing here does money arithmetic of its own beyond summing and taking the difference for the report:
//   line and shipping net     lineNetMinor (src/money/tax-split.ts)
//   order tax given per order allocate (src/money/allocate.ts), over the lines by net: a CSV export has no tax per line
//   placement, payment,       the order money ledger's planner and derive (src/money/ledger.ts: newOrder, append, derive), in memory,
//   refunds, totals             with the commands place, pay and outside_refund
//   current total             displayCurrentTotal (src/orders/edit.ts), over the units each refund took off as the ledger booked them
// The engine is imported read-only; the pass never changes it.
import { allocate } from "../../src/money/allocate.ts";
import { append, derive, newOrder, type Command } from "../../src/money/ledger.ts";
import { fromMinor, money, negateMinor, positiveMinor, subtractMinor, sumMinor } from "../../src/money/money.ts";
import { lineNetMinor } from "../../src/money/tax-split.ts";
import { displayCurrentTotal } from "../../src/orders/edit.ts";
import type { ExportOrder, ExportRefund, LoadedExport, Reported } from "./export.ts";

export const FIELDS = ["total", "tax", "discount", "shipping", "refunded", "current_total"] as const;
export type Field = (typeof FIELDS)[number];
export type Figures = Record<Field, bigint>;
/** One figure where the engine and Shopify disagree. Amounts are minor units as text (JSON has no bigint); difference is engine minus Shopify. */
export type Difference = { order: string; orderId: string; currency: string; field: Field; shopify: string; engine: string; difference: string };
/** An order the engine's planner refused, at the command it refused. */
export type Refused = { order: string; orderId: string; step: string; code: string };
/** An order the pass did not recompute, and why. */
export type Skipped = { order: string; orderId: string; reason: string };
export type Verdict = "pass" | "fail" | "incomplete";
export type Recomputed = {
  verdict: Verdict;
  counts: { orders: number; recomputed: number; skipped: number; refused: number; differences: number; ignoredRecords: Record<string, number> };
  differences: Difference[]; refused: Refused[]; skipped: Skipped[];
};

class EngineRefused extends Error {
  step: string; code: string;
  constructor(step: string, code: string) { super(`${step}: ${code}`); this.step = step; this.code = code; }
}

function retainedReturnFee(o: ExportOrder, r: ExportRefund): bigint {
  // The export cannot distinguish a zero-payout RETURN with an unknown fee from an exchange. Only Shopify's own total can.
  // Treat it as an exchange. Live order #1027 confirms this, and we have seen no live fee-only return with zero payout.
  if (r.amountMinor <= 0n) return 0n;
  const returned = r.lines.filter((l) => l.restockType === "RETURN");
  if (!returned.length || returned.some((l) => l.subtotalMinor == null)) return 0n;
  const stated = sumMinor([
    ...returned.map((l) => sumMinor([l.subtotalMinor!, o.taxesIncluded ? 0n : (l.taxMinor ?? 0n)])),
    r.shippingMinor ?? 0n,
  ]);
  return positiveMinor(subtractMinor(stated, r.amountMinor));
}

/** The engine's figures for one order, or the command its planner refused. */
export function engineFigures(o: ExportOrder): Figures {
  const incl = o.taxesIncluded;
  const nets = o.lines.map((l) => lineNetMinor(l.unitMinor, Number(l.quantity), l.discountMinor));
  const shipNet = lineNetMinor(o.shipping.priceMinor, 1, o.shipping.discountMinor);
  // Tax per line from the export; when it gives tax per order only, the engine's allocate shares it over the lines by net.
  let lineTax = o.lines.map((l) => l.taxMinor);
  if (lineTax.some((t) => t === null)) {
    const weights = nets.some((n) => n > 0n) ? nets.map((n) => (n > 0n ? n : 0n)) : nets.map(() => 1n);
    try { lineTax = allocate(money(o.reported.tax, o.currency), weights); } catch (error) { throw new EngineRefused("allocate tax", (error as Error).name); }
  }
  const shipTax = o.shipping.taxMinor ?? 0n;
  const ledger = newOrder(o.id, { currency: o.currency, taxesIncluded: incl });
  const run = (step: string, cmd: Command) => {
    let r: ReturnType<typeof append>;
    try { r = append(ledger, cmd); } catch (error) { throw new EngineRefused(step, (error as Error).message.split(":")[0]); }
    if (r.refused) throw new EngineRefused(step, r.refused.code);
  };
  run("place", {
    type: "place", key: "place",
    lines: o.lines.map((l, i) => ({ line: l.key, qty: l.quantity, amount: nets[i] + (incl ? 0n : lineTax[i]!), tax: incl ? 0n : lineTax[i]!, incl: incl ? lineTax[i]! : 0n })),
    // Shipping takes the order's tax column, as the lines do: a tax-included order's shipping price holds its tax (incl).
    ...(shipNet !== 0n || shipTax !== 0n ? { shipping: incl ? { amount: shipNet, incl: shipTax } : { amount: shipNet + shipTax, tax: shipTax } } : {}),
  });
  const placed = derive(ledger.header, ledger.entries);
  const shippingState = placed.lines.shipping;
  // The pass replays refunds against one payment of the order's total: it compares what was refunded, not how the order was paid.
  run("pay", { type: "pay", key: "pay", tender: "stripe", ref: "oracle-payment", amount: placed.charged });
  for (const r of o.refunds) {
    run(`refund ${r.key}`, {
      type: "outside_refund", key: `refund:${r.key}`, refundId: r.key, ref: "oracle-payment", amount: r.amountMinor,
      ...(r.lines.length ? { lines: r.lines.map((x) => ({ line: x.line, qty: x.quantity })) } : {}),
      ...(r.shippingMinor !== null ? { shippingRefund: { amount: r.shippingMinor } } : {}),
    });
  }
  const after = derive(ledger.header, ledger.entries);
  const retainedFees = sumMinor(o.refunds.map((r) => retainedReturnFee(o, r)));
  const totalWithFees = sumMinor([placed.charged, retainedFees]);
  // The current total as the engine shows it: what each refund's units_refunded took off its lines and shipping, read as refund rows. A refund
  // that took no units (goodwill, money alone) takes nothing off, as Shopify's currentTotalPriceSet does not move for it.
  const units = ledger.entries.filter((e) => e.kind === "units_refunded");
  const of = (r: string, target: string) => units.filter((e) => e.source_id === r && e.target === target);
  const net = (es: typeof units) => negateMinor(sumMinor(es.map((e) => subtractMinor(e.amount_minor, e.tax_minor))));
  const tax = (es: typeof units) => negateMinor(sumMinor(es.map((e) => e.tax_minor)));
  const currentTotal = displayCurrentTotal(
    // The rows here are the refunds' stated units, not cash capped ones: there is no stored history of what a fee kept to add back.
    { totalMinor: totalWithFees, exchangePaidMinor: 0n, source: null, shopifyHistory: null }, [],
    o.refunds.map((r) => ({ id: r.key, status: "succeeded", shippingMinor: net(of(r.key, "shipping")), taxMinor: tax(units.filter((e) => e.source_id === r.key)) })),
    o.refunds.flatMap((r) => of(r.key, "line").map((e) => ({ refundId: r.key, amountMinor: negateMinor(e.amount_minor), subtotalMinor: net([e]), taxMinor: tax([e]) }))),
  );
  return {
    // valueTax holds tax added to prices and tax included in them alike.
    total: totalWithFees, tax: placed.valueTax,
    discount: sumMinor(o.lines.map((l, i) => lineNetMinor(l.unitMinor, Number(l.quantity), 0n) - nets[i])) + o.shipping.discountMinor,
    // Shopify's shipping figure (totalShippingPriceSet): pre-discount shipping, before added tax or with included tax (valueTax is 0 there).
    shipping: sumMinor([shippingState ? subtractMinor(shippingState.value, shippingState.valueTax) : 0n, o.shipping.discountMinor]),
    refunded: after.refunded, current_total: currentTotal,
  };
}

const shopifyOf = (r: Reported): Record<Field, bigint | null> => ({ total: r.total, tax: r.tax, discount: r.discount, shipping: r.shipping, refunded: r.refunded, current_total: r.currentTotal });

/** Every order replayed and compared. A figure the export does not carry is not compared. */
export function recompute(x: LoadedExport): Recomputed {
  const differences: Difference[] = [], refused: Refused[] = [], skipped: Skipped[] = [];
  let recomputed = 0;
  for (const o of x.orders) {
    const who = { order: o.name, orderId: o.id };
    if (o.unmodelled.length) { skipped.push({ ...who, reason: `has ${o.unmodelled.join(", ")} records, which the recompute pass does not replay` }); continue; }
    let engine: Figures;
    try { engine = engineFigures(o); } catch (error) {
      if (!(error instanceof EngineRefused)) throw error;
      refused.push({ ...who, step: error.step, code: error.code }); continue;
    }
    recomputed++;
    const shopify = shopifyOf(o.reported);
    for (const field of FIELDS) {
      const s = shopify[field];
      if (s === null || s === engine[field]) continue;
      differences.push({ ...who, currency: o.currency, field, shopify: String(s), engine: String(engine[field]), difference: String(engine[field] - s) });
    }
  }
  const verdict: Verdict = differences.length || refused.length ? "fail" : skipped.length || recomputed === 0 ? "incomplete" : "pass";
  return { verdict, counts: { orders: x.orders.length, recomputed, skipped: skipped.length, refused: refused.length, differences: differences.length, ignoredRecords: x.ignored }, differences, refused, skipped };
}

/** The report as a Markdown table: one row per difference, then the refusals and the skipped orders. Amounts in decimal text. */
export function reportTable(r: Recomputed, source: { format: string; sha256: string }): string {
  const dec = (minor: string, currency: string) => fromMinor(BigInt(minor), currency);
  const out = [
    "# Recompute report", "",
    `Verdict: **${r.verdict}**. Export: ${source.format}, sha256 ${source.sha256}.`,
    `Orders ${r.counts.orders}, recomputed ${r.counts.recomputed}, refused by the engine ${r.counts.refused}, skipped ${r.counts.skipped}, differences ${r.counts.differences}.`, "",
    "## Differences", "",
  ];
  if (r.differences.length) {
    out.push("| Order | Order id | Field | Shopify | Engine | Engine − Shopify |", "| --- | --- | --- | ---: | ---: | ---: |");
    for (const d of r.differences) out.push(`| ${d.order} | ${d.orderId} | ${d.field} | ${dec(d.shopify, d.currency)} | ${dec(d.engine, d.currency)} | ${dec(d.difference, d.currency)} |`);
  } else out.push("None.");
  if (r.refused.length) out.push("", "## Refused by the engine", "", "| Order | Order id | Command | Refusal |", "| --- | --- | --- | --- |", ...r.refused.map((x) => `| ${x.order} | ${x.orderId} | ${x.step} | ${x.code} |`));
  if (r.skipped.length) out.push("", "## Skipped", "", "| Order | Order id | Why |", "| --- | --- | --- |", ...r.skipped.map((x) => `| ${x.order} | ${x.orderId} | ${x.reason} |`));
  return `${out.join("\n")}\n`;
}
