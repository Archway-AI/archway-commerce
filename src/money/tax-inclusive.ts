// Tax-inclusive prices stored net of their tax (TAX-02; docs/payments-wave3-routing-tax-inclusive-adr.md sections 2.1 and 2.2). A line or a
// shipping amount the shopper saw holds its tax; Archway stores it as the net and the tax inside it, so total = subtotal - discount + shipping + tax
// holds for every order. These are the importer's proven split and spread (TAX-12, REF-23), shared with native placement, edits and exchanges.
import { allocate, allocateByWeight } from "./allocate.ts";
import type { Money } from "./money.ts";
import { minMinor, money, multiplyMinor, positiveMinor, shareMinor, shareMinorRounded, subtractMinor, sumMinor } from "./money.ts";

/** A tax rate: basis points (2000n is 20%), or an exact ratio (`numerator / denominator` of the net). */
export type TaxRate = bigint | { numerator: bigint; denominator: bigint };

/**
 * The tax inside `grossMinor` at `rate`, rounded half up, and the net beside it: half_up(G * r, 10000 + r) for basis points r. The two add up
 * to the gross. Archway holds no tax rates, so a provider's per-line tax is what orders store; this is the oracle the provider's figures and
 * the property tests are checked against (section 2.1). Refuses (RangeError) a negative gross or rate.
 */
export function extractIncludedTax(grossMinor: bigint, rate: TaxRate): { netMinor: bigint; includedTaxMinor: bigint } {
  const { numerator, denominator } = typeof rate === "bigint" ? { numerator: rate, denominator: 10_000n } : rate;
  if (grossMinor < 0n || numerator < 0n || denominator <= 0n) throw new RangeError("extractIncludedTax takes a gross and a rate of 0 or more");
  const includedTaxMinor = shareMinorRounded(grossMinor, numerator, sumMinor([denominator, numerator]));
  return { netMinor: subtractMinor(grossMinor, includedTaxMinor), includedTaxMinor };
}

/**
 * An order-level included tax shared over lines by their gross (`allocate`, weights and caps the gross), for a provider that states no per-line
 * tax. Refuses (RangeError) a tax the lines' gross cannot hold.
 */
export const allocateIncludedTax = (tax: Money, grossMinors: readonly bigint[]): bigint[] => allocate(tax, grossMinors, grossMinors);

/** One stored order line (cm__order_lines): a net unit price, the discount on the shown price, and the tax inside the line. */
export type NetRow = { quantity: bigint; unitPriceMinor: bigint; discountMinor: bigint; taxMinor: bigint };

/**
 * A tax-inclusive line as stored rows (OD-B4): its gross before discounts (`grossMinor`, the shown unit price times the quantity), its discount
 * and the tax inside it. The net, gross less tax, is whole minor units a unit only when it divides by the quantity; else the line is two rows,
 * the remainder's units a minor unit above the rest (100 x 0.03 with 0.50 tax inside: 50 at 0.03 and 50 at 0.02). So the rows' units times their
 * prices are exactly the net and no discount is invented. The discount is shared over the rows by their net worth, and each row's tax is what
 * brings its net up to its quantity's share of the gross (each row's unit price with tax is the shown one when the gross divides), within the
 * line's tax. Rows always add up: quantities to the quantity, nets to the net, discounts to the discount, taxes to the tax.
 * Refuses (RangeError) a quantity below 1, a negative gross or discount, and a tax outside 0..gross.
 */
export function splitTaxInclusiveLine(line: { quantity: bigint; grossMinor: bigint; discountMinor: bigint; taxMinor: bigint }): NetRow[] {
  const { quantity, grossMinor, discountMinor, taxMinor } = line;
  if (quantity < 1n) throw new RangeError(`a line to split has a quantity of 1 or more; got ${quantity}`);
  if (grossMinor < 0n || discountMinor < 0n || taxMinor < 0n || taxMinor > grossMinor) throw new RangeError("a line's gross and discount are 0 or more, and its tax is within its gross");
  const net = subtractMinor(grossMinor, taxMinor);
  const unit = shareMinor(net, 1n, quantity);
  const above = subtractMinor(net, multiplyMinor(unit, quantity));
  if (above === 0n) return [{ quantity, unitPriceMinor: unit, discountMinor, taxMinor }];
  const up = sumMinor([unit, 1n]);
  const rest = subtractMinor(quantity, above);
  const upTax = minMinor(positiveMinor(subtractMinor(shareMinor(grossMinor, above, quantity), multiplyMinor(up, above))), taxMinor);
  const [upDiscount, restDiscount] = allocateByWeight(discountMinor, [multiplyMinor(up, above), multiplyMinor(unit, rest)]);
  return [{ quantity: above, unitPriceMinor: up, discountMinor: upDiscount, taxMinor: upTax },
    { quantity: rest, unitPriceMinor: unit, discountMinor: restDiscount, taxMinor: subtractMinor(taxMinor, upTax) }];
}

/** A checkout line as placement reads it (the checkout snapshot): the shown unit price, its quantity, its discount, and the tax inside it when the provider itemized it. */
export type IncludedTaxLine = { quantity: number; unitMinor: string; discountMinor: string; taxMinor?: string };

/**
 * Native placement of a tax-included checkout (section 2.3): the shown lines and shipping hold the provider's tax, and the order stores them net
 * so total = subtotal - discount + shipping + tax is still the gross the shopper paid. Each line becomes its `splitTaxInclusiveLine` rows (two
 * when the net unit does not divide), each row a copy of the line with its own quantity, net unit, discount and tax; shipping keeps its own tax.
 * Line taxes the provider did not itemize share what the shipping does not hold, by each line's paid gross; with the shipping's tax unknown too, the
 * lines and the shipping share the whole tax by gross. No tax at all (tax mode none,
 * Option H) stores net = gross. Refuses (RangeError) taxes that do not add up to `taxMinor` or that pass the gross holding them.
 */
export function placeTaxIncluded<L extends IncludedTaxLine>(sale: { currency: string; lines: readonly L[]; shippingMinor: bigint; taxMinor: bigint; shippingTaxMinor: bigint | null }) {
  const { lines, shippingMinor, taxMinor } = sale;
  const grosses = lines.map((l) => multiplyMinor(BigInt(l.unitMinor), BigInt(l.quantity)));
  const paid = lines.map((l, i) => subtractMinor(grosses[i], BigInt(l.discountMinor)));
  const itemized = lines.every((l) => l.taxMinor !== undefined);
  const known = taxMinor === 0n ? 0n
    : sale.shippingTaxMinor ?? (itemized ? subtractMinor(taxMinor, sumMinor(lines.map((l) => BigInt(l.taxMinor!)))) : shippingMinor === 0n ? 0n : null);
  const shared = known === null ? allocateIncludedTax(money(taxMinor, sale.currency), [...paid, shippingMinor]) : null;
  const shippingTax = known ?? shared!.at(-1)!;
  const lineTaxes = taxMinor === 0n ? lines.map(() => 0n) : shared ? shared.slice(0, -1)
    : itemized ? lines.map((l) => BigInt(l.taxMinor!)) : allocateIncludedTax(money(subtractMinor(taxMinor, shippingTax), sale.currency), paid);
  if (shippingTax < 0n || shippingTax > shippingMinor || sumMinor([...lineTaxes, shippingTax]) !== taxMinor || lineTaxes.some((t, i) => t < 0n || t > paid[i])) {
    throw new RangeError("the included taxes do not add up to the order's tax, or pass the gross that holds them");
  }
  const rows = lines.flatMap((l, i) => splitTaxInclusiveLine({ quantity: BigInt(l.quantity), grossMinor: grosses[i], discountMinor: BigInt(l.discountMinor), taxMinor: lineTaxes[i] })
    .map((r) => ({ line: l, row: r })));
  return {
    lines: rows.map(({ line, row }) => ({ ...line, quantity: Number(row.quantity), unitMinor: String(row.unitPriceMinor), discountMinor: String(row.discountMinor), taxMinor: String(row.taxMinor) })),
    subtotalMinor: sumMinor(rows.map(({ row }) => multiplyMinor(row.unitPriceMinor, row.quantity))),
    shippingMinor: subtractMinor(shippingMinor, shippingTax),
    shippingTaxMinor: shippingTax,
  };
}

/** A tax-included checkout row once its tender quote is known: its subtotal and shipping net of the tax inside them, as the order stores them, so
 * the row still adds up to the gross total with the tax beside them. */
export const netOfQuotedTax = (row: { subtotalMinor: bigint; shippingMinor: bigint; taxMinor: bigint; shippingTaxMinor: bigint }) => ({
  subtotalMinor: subtractMinor(row.subtotalMinor, subtractMinor(row.taxMinor, row.shippingTaxMinor)),
  shippingMinor: subtractMinor(row.shippingMinor, row.shippingTaxMinor),
});

/**
 * Rows that one provider line became (a line `placeTaxIncluded` split in two) as that one line again: the `summed` fields (amounts and
 * quantities) added up, the rest taken from the first row, in the order the references first appear. A provider refuses a document that names
 * one reference twice.
 */
export function mergeByReference<T extends object>(rows: readonly T[], keyOf: (row: T) => string, summed: readonly (keyof T)[]): T[] {
  const merged = new Map<string, T>();
  for (const row of rows) {
    const seen = merged.get(keyOf(row));
    merged.set(keyOf(row), seen ? { ...seen, ...Object.fromEntries(summed.map((k) => {
      const [a, b] = [seen[k], row[k]];
      return [k, typeof a === "bigint" && typeof b === "bigint" ? sumMinor([a, b]) : Number(a) + Number(b)];
    })) } : row);
  }
  return [...merged.values()];
}

/**
 * What a line has had named so far (refunded, fulfilled), `before` and then `after`, spread over its stored rows by `weights`, cumulatively: each
 * row takes its share of all the line has had, less its share of what came before, so a row never takes more than its weight once the whole line
 * is named. One row takes it all.
 */
export function spreadOverRows(before: bigint, after: bigint, weights: readonly bigint[]): bigint[] {
  if (weights.length === 1) return [subtractMinor(after, before)];
  const whole = sumMinor(weights);
  const first = (x: bigint) => whole === 0n ? x : shareMinor(x, weights[0], whole);
  const firstDelta = subtractMinor(first(after), first(before));
  return [firstDelta, subtractMinor(subtractMinor(after, before), firstDelta)];
}

/**
 * What one refund line gives each of a line's rows that took units in it (`takers`; at most two), so no row gets money without units: one taker
 * takes all, two share by the worth of the units they took (each row's `cap`, its worth or its tax, over its quantity), and what passes a row's
 * `room` (its cap less what earlier refunds gave it) goes to the other while it has room (for example 9 x 9.99 with two 4-unit refunds).
 */
export function shareOverTakers(add: bigint, takers: readonly { units: bigint; quantity: bigint; cap: bigint; room: bigint }[]): bigint[] {
  if (takers.length < 2) return takers.map(() => add);
  const [a, b] = takers;
  const weights = [multiplyMinor(multiplyMinor(a.units, a.cap), b.quantity), multiplyMinor(multiplyMinor(b.units, b.cap), a.quantity)];
  const [x, y] = allocateByWeight(add, weights.some((w) => w > 0n) ? weights : [a.units, b.units]);
  const toB = minMinor(positiveMinor(subtractMinor(x, a.room)), positiveMinor(subtractMinor(b.room, y)));
  const toA = minMinor(positiveMinor(subtractMinor(y, b.room)), positiveMinor(subtractMinor(a.room, x)));
  return [sumMinor([subtractMinor(x, toB), toA]), sumMinor([subtractMinor(y, toA), toB])];
}

/** A stored order line as the provider boundaries read it. */
export type StoredLine = { quantity: bigint | number; unitPriceMinor: bigint; discountMinor: bigint; taxMinor: bigint };

/** A stored line's net after its discount: what tax added on top was charged on. */
export const storedLineNetMinor = (l: StoredLine): bigint => subtractMinor(multiplyMinor(l.unitPriceMinor, BigInt(l.quantity)), l.discountMinor);
/** A stored line's gross as the shopper paid it: its net after discount and the tax inside it. */
export const storedLineGrossMinor = (l: StoredLine): bigint => sumMinor([storedLineNetMinor(l), l.taxMinor]);

/** A stored order as the provider boundaries read it: its rows, its net shipping and the tax on that shipping. */
export type StoredOrder = { taxesIncluded: boolean; lines: readonly StoredLine[]; shippingMinor: bigint; shippingTaxMinor: bigint };

/**
 * Section 2.2 Stored-Net Rebuild Rule (a), for a sale commit, an edit quote or a renewal: a tax-included order's stored rows and shipping are net,
 * and the provider calculated on the gross, so each is rebuilt gross (net plus its tax) and sent with `inclusive: true`. An exclusive order sends
 * its stored net with `inclusive: false`, as before. Sending a net amount as inclusive would make the provider take the tax out a second time.
 */
export function rebuildForInclusiveQuote(order: StoredOrder): { inclusive: boolean; lineAmountsMinor: bigint[]; shippingMinor: bigint } {
  if (!order.taxesIncluded) return { inclusive: false, lineAmountsMinor: order.lines.map(storedLineNetMinor), shippingMinor: order.shippingMinor };
  return { inclusive: true, lineAmountsMinor: order.lines.map(storedLineGrossMinor), shippingMinor: sumMinor([order.shippingMinor, order.shippingTaxMinor]) };
}

/**
 * Section 2.2 Stored-Net Rebuild Rule (b), for a credit (a refund's tax reversal): the stored net and its tax, stated apart and sent with
 * `inclusive: false` whatever the sale was, so the provider never takes tax out of a credit.
 */
export function rebuildForNetCredit(order: StoredOrder): { inclusive: false; lines: { netMinor: bigint; taxMinor: bigint }[]; shipping: { netMinor: bigint; taxMinor: bigint } } {
  return {
    inclusive: false,
    lines: order.lines.map((l) => ({ netMinor: storedLineNetMinor(l), taxMinor: l.taxMinor })),
    shipping: { netMinor: order.shippingMinor, taxMinor: order.shippingTaxMinor },
  };
}
