// Random orders and refund sequences for the refund-tax property test (LEDGER2A3): taxed and untaxed lines, shipping, an edit paid by a
// second charge, engine-tax, Stripe-kept and plain charges, a gift card, received returns, and refunds in one to three legs until every
// unit and the shipping are paid back. Each history is a list of commands; the refunds take their legs from what each charge still holds.
import { append, derive, newOrder, plan, type Command, type Entry, type Order } from "./ledger.ts";
import type { Random } from "./test-support.ts";
import { share } from "../orders/refund-calc.ts";

type Owner = "engine" | "stripe_kept" | null;
export interface Sold { line: string; qty: bigint; amount: bigint; tax: bigint }
export interface History {
  taxesIncluded: boolean;
  setup: Command[];
  /** The refunds: units per line, and whether the shipping goes with them. Legs are chosen when the refund is planned. */
  refunds: { lines: { line: string; qty: bigint }[]; shipping: boolean }[];
  /** Charges a refund may draw on, in today's order (the edit's payment first, then the order's own; a gift card last). */
  charges: { tender: string; ref: string }[];
  sold: Sold[];
  /** The charges that paid each line (and the shipping). */
  payers: Record<string, string[]>;
}

const taxField = (taxesIncluded: boolean, tax: bigint) => (taxesIncluded ? { incl: tax } : { tax });

export function refundHistory(r: Random): History {
  const taxesIncluded = r.chance(0.3);
  const unit = () => r.pick([r.big(1n, 30n), r.big(1n, 3000n), r.big(1000n, 200000n)]);
  const taxOf = (gross: bigint) => (r.chance(0.3) ? 0n : r.chance(0.1) ? r.big(0n, gross) : r.big(0n, gross / 4n));
  const make = (line: string): Sold => { const qty = BigInt(r.int(1, 4)); const amount = unit() * qty + r.big(0n, qty - 1n); return { line, qty, amount, tax: taxOf(amount) }; };
  const placed = Array.from({ length: r.int(1, 3) }, (_, i) => make(`L${i}`));
  const shipping = r.chance(0.4) ? (() => { const amount = r.big(0n, 2000n); return { amount, tax: taxesIncluded ? 0n : taxOf(amount) }; })() : null;
  const edited = r.chance(0.4) ? [make("E")] : [];
  const owner = (): Owner => r.pick<Owner>(["engine", "stripe_kept", null]);
  const setup: Command[] = [{ type: "place", key: "place", lines: placed.map((l) => ({ line: l.line, qty: l.qty, amount: l.amount, ...taxField(taxesIncluded, l.tax) })),
    ...(shipping ? { shipping } : {}) }];
  const charges: History["charges"] = [];
  const payers: History["payers"] = {};
  // A charge for some goods: its owner records its tax (engine facts per line, or the kept charge itself); a gift card may take part of it.
  const pay = (ref: string, goods: { line: string; amount: bigint; tax: bigint }[], giftCard: boolean) => {
    const amount = goods.reduce((s, g) => s + g.amount, 0n), tax = goods.reduce((s, g) => s + g.tax, 0n);
    const who = giftCard ? null : owner();
    for (const g of goods) payers[g.line] = giftCard ? [ref, `gc_${ref}`] : [ref];
    const gift = giftCard && amount > 0n ? r.big(1n, amount) : 0n;
    const giftTax = amount > 0n ? (tax * gift + amount / 2n) / amount : 0n;
    if (gift > 0n) { setup.push({ type: "pay", key: `pay:gc_${ref}`, tender: "gift_card", ref: `gc_${ref}`, amount: gift, tax: giftTax }); charges.push({ tender: "gift_card", ref: `gc_${ref}` }); }
    if (amount - gift > 0n) {
      setup.push({ type: "pay", key: `pay:${ref}`, tender: "stripe", ref, amount: amount - gift, tax: tax - giftTax, ...(who ? { taxOwner: who, taxTxn: `tx_${ref}` } : {}) });
      charges.unshift({ tender: "stripe", ref });
      if (who === "engine") setup.push({ type: "tax", key: `tax:${ref}`, facts: goods.map((g) => ({ owner: "engine", txn: `tx_${ref}`, ref: g.line, amount: g.amount, tax: g.tax, id: `f_${ref}_${g.line}` })) });
    }
  };
  pay("pi_1", [...placed, ...(shipping ? [{ line: "shipping", ...shipping }] : [])], !edited.length && r.chance(0.3));
  if (edited.length) {
    setup.push({ type: "edit", key: "edit", editId: "edit", changes: edited.map((l) => ({ line: l.line, qty: l.qty, amount: l.amount, ...taxField(taxesIncluded, l.tax) })) });
    pay("pi_2", edited, false);
  }
  const sold = [...placed, ...edited];
  if (r.chance(0.3)) {
    const back = sold.map((l) => ({ line: l.line, qty: r.big(0n, l.qty) })).filter((l) => l.qty > 0n);
    if (back.length) setup.push({ type: "return_receive", key: "receive", returnId: "ret", gen: 0, lines: back });
  }
  const left = new Map(sold.map((l) => [l.line, l.qty]));
  let shippingLeft = !!shipping;
  const refunds: History["refunds"] = [];
  while ([...left.values()].some((q) => q > 0n) || shippingLeft) {
    const lines = [...left].map(([line, q]) => {
      const qty = r.chance(0.5) ? q : r.big(0n, q);
      return { line, qty };
    }).filter((l) => l.qty > 0n);
    const withShipping = shippingLeft && (r.chance(0.5) || !lines.length);
    if (!lines.length && !withShipping) continue;
    for (const l of lines) left.set(l.line, left.get(l.line)! - l.qty);
    if (withShipping) shippingLeft = false;
    refunds.push({ lines, shipping: withShipping });
  }
  return { taxesIncluded, setup, refunds, charges, sold, payers };
}

/** The refund command for step `n` of a history on `o`. Its cash is what its targets are worth, as the writer passes it (condition 7):
 * the credit its lowering creates plus the unpaid credit of the received units it takes. `byPayer` sends each target's cash back to the
 * charges that paid its line, as today's writer does; otherwise the cash is spread over the charges at random. */
export function refundCommand(h: History, o: Order, n: number, r: Random, byPayer = r.chance(0.5)): Command {
  const step = h.refunds[n];
  const ask: Command = { type: "refund", key: `r${n}`, refundId: `r${n}`, G: 0n, lines: step.lines,
    ...(step.shipping ? { shippingRefund: { amount: derive(o.header, o.entries).lines.shipping?.value ?? 0n } } : {}), legs: [] };
  const dry = plan({ ...ask, G: 10n ** 15n }, o.header, o.entries, o.flags);
  if (dry.refused) throw new Error(`dry plan of ${ask.key}: ${dry.refused.code} ${dry.refused.message}`);
  const worth = new Map<string, bigint>();
  const add = (k: string, x: bigint) => worth.set(k, (worth.get(k) ?? 0n) + x);
  for (const e of dry.entries) if (e.kind === "units_refunded") add(e.line_id ?? "shipping", -e.amount_minor);
  // Received units first: the planner's valuation of a take (cumulative shares of the return's credit after the units already paid).
  for (const { line, qty } of step.lines) {
    const mine = o.entries.filter((e) => e.line_id === line && e.return_id != null);
    const credit = -mine.filter((e) => e.kind === "return_credit").reduce((s, e) => s + e.amount_minor, 0n);
    const units = -mine.filter((e) => e.kind === "return_credit").reduce((s, e) => s + e.quantity!, 0n);
    const used = -mine.filter((e) => e.kind === "refund").reduce((s, e) => s + e.amount_minor, 0n);
    let paid = 0n; while (paid < units && share(credit, paid, units) < used) paid++;
    const take = qty < units - paid ? qty : units - paid;
    if (take > 0n) add(line, share(credit, paid + take, units) - share(credit, paid, units));
  }
  const d = derive(o.header, o.entries);
  const room = new Map(h.charges.map((c) => [c.ref, d.tenders[c.ref]?.refundable ?? 0n]));
  const legs = new Map<string, bigint>();
  const spread = (cash: bigint, refs: string[]) => {
    const open = refs.filter((ref) => room.get(ref)! > 0n);
    open.forEach((ref, i) => {
      const most = cash < room.get(ref)! ? cash : room.get(ref)!;
      const later = open.slice(i + 1).reduce((s, x) => s + room.get(x)!, 0n);
      const least = cash - later < 0n ? 0n : cash - later < most ? cash - later : most;
      const take = r.chance(0.5) ? most : r.big(least, most);
      if (take > 0n) { legs.set(ref, (legs.get(ref) ?? 0n) + take); room.set(ref, room.get(ref)! - take); cash -= take; }
    });
    return cash;
  };
  const all = h.charges.map((c) => c.ref);
  let rest = 0n;
  if (byPayer) for (const [line, cash] of worth) rest += spread(cash, h.payers[line] ?? all);
  else rest = [...worth.values()].reduce((s, x) => s + x, 0n);
  if (spread(rest, all) > 0n) throw new Error(`${ask.key}: the charges cannot hold the refund`);
  const out = h.charges.filter((c) => legs.has(c.ref)).map((c) => ({ tender: c.tender, ref: c.ref, amount: legs.get(c.ref)! }));
  return { ...ask, legs: r.chance(0.5) ? out.toReversed() : out };
}

/** Books every Stripe leg of a planned refund. */
export function bookCommands(cmd: Command, entries: Entry[]): Command[] {
  const scope = entries[0]?.group_seq;
  return [...new Set(entries.filter((e) => e.kind === "reserve").map((e) => e.tender_ref!))].map((ref) => ({ type: "book_refund", key: `b:${cmd.key}:${ref}`, scope, ref, refundId: cmd.refundId }));
}

/** Gross and tax of a plan's cash cells per target (line, shipping, order; and return), summed over its legs. */
export function perTarget(entries: Entry[]) {
  const out: Record<string, [bigint, bigint]> = {};
  for (const e of entries) {
    if (e.kind !== "reserve" && e.kind !== "refund") continue;
    const k = `${e.line_id ?? e.target}${e.return_id ? `@${e.return_id}` : ""}`;
    const sign = e.kind === "refund" ? -1n : 1n;
    const t = (out[k] ??= [0n, 0n]);
    t[0] += sign * e.amount_minor; t[1] += sign * (e.tax_minor + e.included_tax_minor);
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function newHistoryOrder(h: History) { return newOrder("hist", { taxesIncluded: h.taxesIncluded }); }
export { append };
