import { multiplyMinor, subtractMinor, sumMinor } from "./money.ts";

export function draftGrossAmounts(draft: {
  taxesIncluded: boolean; subtotalMinor: bigint; shippingMinor: bigint; totalMinor: bigint; discountMinor: bigint;
  lines: readonly { quantity: number; unitPriceMinor: string }[];
}) {
  if (!draft.taxesIncluded) return { subtotalMinor: draft.subtotalMinor, shippingMinor: draft.shippingMinor };
  const subtotalMinor = sumMinor(draft.lines.map(l => multiplyMinor(BigInt(l.unitPriceMinor), BigInt(l.quantity))));
  return { subtotalMinor, shippingMinor: subtractMinor(draft.totalMinor, subtractMinor(subtotalMinor, draft.discountMinor)) };
}
