// Whether a partial refund by item can split the order's tax the way Stripe does (FENCE1; FABLE-XRSYN section 3).
//
// Stripe does not say how a partial refund of a sale it calculated tax for is split over lines, shipping and jurisdictions. When every taxed amount on the order
// (each line with a price, and shipping) carries the same rate, any split gives the same tax, up to rounding, so the refund's tax is right whichever way Stripe
// splits it. When the rates differ, or part of the tax is not attributed to a line or to shipping, the split is a guess: the order is flagged for a person.
export type TaxedAmount = { netMinor: bigint; taxMinor: bigint };

export type TaxSplitStatus = "verified" | "estimated";
export type TaxSplitReason =
  | "no_tax"
  | "provider_per_line_reversals"
  | "uniform_rate"
  | "unattributed_tax"
  | "mixed_taxable_and_exempt"
  | "mixed_tax_rates";

export type TaxSplitAssessment = {
  verified: boolean;
  status: TaxSplitStatus;
  reason: TaxSplitReason;
};

export type TaxSplitOrder = {
  orderTaxMinor: bigint;
  lines: readonly TaxedAmount[];
  shipping: { netMinor: bigint; taxMinor: bigint | null };
  providerPerLineReversals?: boolean;
};

/** What the order's open flag says. It is one segment of cm__orders.attention_reason (segments are joined by "; "). */
export const TAX_SPLIT_FLAG = "Tax split not verified at Stripe: a partial refund by item split this order's tax over lines or shipping with different rates, or tax that no line carries";

export function assessTaxSplit(order: TaxSplitOrder): TaxSplitAssessment {
  if (order.orderTaxMinor <= 0n) return { verified: true, status: "verified", reason: "no_tax" };
  if (order.shipping.netMinor > 0n && order.shipping.taxMinor === null) {
    return { verified: false, status: "estimated", reason: "unattributed_tax" };
  }
  const shippingTax = order.shipping.taxMinor ?? 0n;
  const attributed = order.lines.reduce((sum, l) => sum + l.taxMinor, shippingTax);
  if (attributed !== order.orderTaxMinor) {
    return { verified: false, status: "estimated", reason: "unattributed_tax" };
  }
  if (order.providerPerLineReversals) {
    return { verified: true, status: "verified", reason: "provider_per_line_reversals" };
  }
  const priced = [...order.lines, { netMinor: order.shipping.netMinor, taxMinor: shippingTax }].filter((a) => a.netMinor > 0n);
  if (priced.some((a) => a.taxMinor > 0n) && priced.some((a) => a.taxMinor === 0n)) {
    return { verified: false, status: "estimated", reason: "mixed_taxable_and_exempt" };
  }
  // tax_i / net_i against tax_j / net_j, cross-multiplied; each tax is rounded to the minor unit, so each rate is off by at most 1/2 / net.
  const uniform = priced.every((a) => priced.every((b) => {
    const gap = a.taxMinor * b.netMinor - b.taxMinor * a.netMinor;
    return 2n * (gap < 0n ? -gap : gap) <= a.netMinor + b.netMinor;
  }));
  return uniform
    ? { verified: true, status: "verified", reason: "uniform_rate" }
    : { verified: false, status: "estimated", reason: "mixed_tax_rates" };
}

export function taxSplitVerified(order: TaxSplitOrder): boolean {
  return assessTaxSplit(order).verified;
}

/** A line's price after its discount, in minor units (the amount its tax was charged on). */
export const lineNetMinor = (unitPriceMinor: bigint, quantity: number, discountMinor: bigint): bigint => unitPriceMinor * BigInt(quantity) - discountMinor;

/** A refund of `amountMinor` is partial when it leaves part of what the order still holds (captured less refunded). */
export const isPartialRefund = (capturedMinor: bigint, refundedMinor: bigint, amountMinor: bigint): boolean => amountMinor < capturedMinor - refundedMinor;
