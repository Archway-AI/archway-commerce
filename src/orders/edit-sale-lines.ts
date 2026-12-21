// The lines of an order edit's own tax sale, and whether a merchandise credit was taxed at a line's rate. The edit's transfer of a credit onto
// that sale (edit-tax-transfers.ts) and the reversal of a later refund (checkout/refund-tax-plan.ts) read the sale the same way.
import type { OrderEditChange } from "../db/schema.ts";
import { mergeByReference } from "../money/tax-inclusive.ts";
import { multiplyMinor, negateMinor, subtractMinor } from "../money/money.ts";

export type SaleLine = { reference: string; net: bigint; tax: bigint };

const taxReference = (change: OrderEditChange) => change.taxReference ?? change.lineId;
export const hasSingleTaxLine = (changes: readonly OrderEditChange[]) => new Set(changes.map(taxReference)).size === 1;

export const editSaleLines = (changes: readonly OrderEditChange[]): SaleLine[] => mergeByReference(changes
  .filter(c => c.grossMinor !== undefined && c.taxChangeMinor !== undefined && BigInt(c.grossMinor) > 0n)
  .map(c => ({ reference: taxReference(c), net: subtractMinor(BigInt(c.grossMinor!), BigInt(c.taxChangeMinor!)), tax: BigInt(c.taxChangeMinor!) })),
  line => line.reference, ["net", "tax"]);

/** A credit of `net` and `tax` was taxed at the line's rate, within rounding: a flat reversal of its gross takes it off that line at the right tax. */
export function sameRate(line: { net: bigint; tax: bigint }, net: bigint, tax: bigint): boolean {
  const gap = subtractMinor(multiplyMinor(tax, line.net), multiplyMinor(net, line.tax));
  return (gap < 0n ? negateMinor(gap) : gap) <= (line.net > net ? line.net : net);
}
