import { minorAsNumber, multiplyMinor, subtractMinor, sumMinor } from "../money/money.ts";

type InvoiceLine = {
  id?: string; quantity?: number | null; amount?: number; description?: string | null;
  taxes?: { amount: number; tax_behavior?: string }[] | null;
  tax_amounts?: { amount: number; inclusive?: boolean }[] | null;
  period?: { start?: number; end?: number } | null;
};

export type InvoiceTaxDetails = {
  total?: number | null; amount_paid?: number | null; tax?: number | null;
  total_taxes?: { amount: number }[] | null;
  shipping_cost?: { amount_subtotal?: number; amount_tax?: number } | null;
  lines?: { data?: InvoiceLine[]; has_more?: boolean } | null;
};

export const invoiceTax = (inv: InvoiceTaxDetails) => BigInt(inv.total_taxes?.reduce((sum, t) => sum + t.amount, 0) ?? inv.tax ?? 0);
type Line = { quantity: number; unitMinor: string; productTitle?: string };
type Receipt = { taxMinor: bigint; reference: string | null };
const valid = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0;

function paidShippingTax(invoice: InvoiceTaxDetails, shipping: bigint) {
  const cost = invoice.shipping_cost;
  if (!cost) return shipping === 0n ? 0n : null;
  return cost.amount_subtotal === minorAsNumber(shipping) && valid(cost.amount_tax) ? BigInt(cost.amount_tax) : null;
}

function exclusiveTax(line: InvoiceLine) {
  const taxes = line.taxes ?? line.tax_amounts;
  if (!taxes || taxes.some(t => !valid(t.amount) || ("tax_behavior" in t && t.tax_behavior !== "exclusive") || ("inclusive" in t && t.inclusive))) return null;
  return sumMinor(taxes.map(t => BigInt(t.amount)));
}

/**
 * Shipping a subscription bills on every cycle is an invoice line of its own (start.ts sessionParams), not the invoice's `shipping_cost`: it is matched
 * as one more line of quantity 1 at the shipping amount, named as the session named it (the shipping method's title). Null when the invoice bills
 * shipping as `shipping_cost`, or bills none.
 */
const shippingAsLine = (shipping: bigint, inv: InvoiceTaxDetails, name?: string): Line | null =>
  (shipping > 0n && !inv.shipping_cost ? { quantity: 1, unitMinor: shipping.toString(), ...(name ? { productTitle: name } : {}) } : null);

/** The tax Stripe charged on a renewal's shipping, or null when it cannot be told apart from the lines' tax. */
export function renewalShippingTax(lines: Line[], shipping: bigint, inv: InvoiceTaxDetails, shippingName?: string, discount = 0n): bigint | null {
  if (shipping === 0n) return 0n;
  const line = shippingAsLine(shipping, inv, shippingName);
  return line ? renewalLineTaxes([...lines, line], 0n, inv, undefined, discount).at(-1)?.taxMinor ?? null : paidShippingTax(inv, shipping);
}

/**
 * Stripe names a subscription's invoice line "1 × <product name> (at <price> / <interval>)": the line's name is its identity on the invoice. The
 * whole name is compared, so "Standard shipping" is not "Standard shipping (print)".
 */
const nameOf = (item: InvoiceLine) => item.description?.match(/^\d+ × (.+) \(at [^()]*\)$/)?.[1] ?? item.description ?? null;
const names = (item: InvoiceLine, title: string | undefined) => !!title && nameOf(item) === title;

/**
 * Match each line to its invoice line: by name where the invoice line names one line alone, else by billed amount and quantity, which survive an
 * invoice line reorder. Lines with the same amount and quantity are told apart by name; if none names them, they are interchangeable only when their
 * invoice lines carry the same tax, and otherwise need review. `discount`: the contract's coupon, which Stripe takes off the invoice's total; each
 * invoice line keeps its full amount and carries the tax on what the coupon left of it.
 */
export function renewalLineTaxes(lines: Line[], shipping: bigint, inv: InvoiceTaxDetails, shippingName?: string, discount = 0n): (Receipt | null)[] {
  const line = shippingAsLine(shipping, inv, shippingName);
  if (line) return renewalLineTaxes([...lines, line], 0n, inv, undefined, discount).slice(0, -1);
  const tax = invoiceTax(inv);
  const items = inv.lines?.data ?? [];
  const amounts = lines.map(l => multiplyMinor(BigInt(l.unitMinor), BigInt(l.quantity)));
  const subtotal = sumMinor(amounts);
  const unknown = lines.map(() => null);
  if (inv.lines?.has_more || BigInt(inv.total ?? inv.amount_paid ?? 0) !== subtractMinor(sumMinor([subtotal, shipping, tax]), discount)) return unknown;

  const shippingTax = paidShippingTax(inv, shipping);
  // Older events may carry only an aggregate and a billing period. A sole item owns the tax left after shipping.
  const sole = items.length <= 1 ? items[0] : undefined;
  if (lines.length === 1 && items.length <= 1 && !sole?.taxes && !sole?.tax_amounts) {
    if (sole?.amount != null && sole.amount !== minorAsNumber(amounts[0])) return unknown;
    if (sole?.quantity != null && sole.quantity !== lines[0].quantity) return unknown;
    if (shippingTax !== null && shippingTax <= tax) return [{ taxMinor: subtractMinor(tax, shippingTax), reference: sole?.id ?? null }];
  }
  if (items.length !== lines.length) return tax === 0n ? lines.map(() => ({ taxMinor: 0n, reference: null })) : unknown;
  const assigned = new Map<number, InvoiceLine>();
  for (const [index, line] of lines.entries()) {
    const peers = lines.flatMap((l, i) => l.quantity === line.quantity && amounts[i] === amounts[index] ? [i] : []);
    if (peers[0] !== index) continue;
    const matches = items.filter(item => item.quantity === line.quantity && item.amount === minorAsNumber(amounts[index]));
    if (matches.length !== peers.length) continue;
    // First the lines a name tells apart: one line of that title, one invoice line of that name. They leave the group.
    let restPeers = peers, restItems = matches;
    for (const i of peers) {
      const named = restItems.filter(item => names(item, lines[i].productTitle));
      if (named.length !== 1 || restPeers.filter(j => lines[j].productTitle === lines[i].productTitle).length !== 1) continue;
      assigned.set(i, named[0]);
      restPeers = restPeers.filter(j => j !== i);
      restItems = restItems.filter(item => item !== named[0]);
    }
    // The rest are interchangeable when their invoice lines carry the same tax: either match is the same money.
    const taxes = restItems.map(item => (item.taxes || item.tax_amounts ? exclusiveTax(item) : -1n));
    if (restPeers.length === 1 || taxes.every(t => t !== null && t === taxes[0])) restPeers.forEach((i, k) => assigned.set(i, restItems[k]));
  }
  const receipts = lines.map((line, index): Receipt | null => {
    const item = assigned.get(index);
    if (!item || (!item.taxes && !item.tax_amounts)) return tax === 0n ? { taxMinor: 0n, reference: item?.id ?? null } : null;
    const lineTax = exclusiveTax(item);
    return lineTax === null ? null : { taxMinor: lineTax, reference: item.id ?? null };
  });
  const accounted = sumMinor([shippingTax ?? 0n, ...receipts.map(r => r?.taxMinor ?? 0n)]);
  if (accounted > tax || (shippingTax !== null && receipts.every(Boolean) && accounted !== tax)) return unknown;
  return receipts;
}
