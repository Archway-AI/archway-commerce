// The cart pricing as it was before the Rust engine (src/cart/pricing.ts at ece633c), for the differential test
// in src/pricing/differential.test.ts. Nothing in production imports it.
export type PriceLine = {
  id: string;
  quantity: number;
  unitMinor: bigint;
};

export type DiscountValue =
  | { kind: "percentage"; basisPoints: number }
  | { kind: "fixed_amount"; amountMinor: bigint; currency: string };

type DiscountUnavailable =
  | "DISCOUNT_NOT_FOUND"
  | "DISCOUNT_CURRENTLY_INACTIVE"
  | "DISCOUNT_USAGE_LIMIT_REACHED";

export type PriceDiscount = { code: string } & (
  | { unavailable: DiscountUnavailable }
  | { value: DiscountValue; minimumMinor: bigint }
);

type DiscountRejection = DiscountUnavailable | "DISCOUNT_PURCHASE_NOT_IN_RANGE"
  | "DISCOUNT_CODE_NOT_HONOURED" | "DISCOUNT_NO_ENTITLED_LINE_ITEMS";

type DiscountResult = { code: string } & (
  | { applicable: false; reason: DiscountRejection }
  | { applicable: true; value: DiscountValue; amountMinor: bigint }
);

export function priceCart(lines: readonly PriceLine[], discounts: readonly PriceDiscount[], currency: string) {
  const lineCosts = lines.map(({ id, quantity, unitMinor }) => {
    const subtotalMinor = unitMinor * BigInt(quantity);
    if (unitMinor < 0n || quantity < 0) throw new RangeError("Negative cart line price or quantity");
    return { id, subtotalMinor, totalMinor: subtotalMinor, allocations: new Map<string, bigint>() };
  });
  const subtotalMinor = lineCosts.reduce((sum, line) => sum + line.subtotalMinor, 0n);
  let totalMinor = subtotalMinor;
  const seen = new Set<string>();
  const discountCodes: DiscountResult[] = [];

  for (const discount of discounts) {
    const { code } = discount;
    const canonicalCode = code.toLowerCase();
    if (seen.has(canonicalCode)) continue;
    seen.add(canonicalCode);

    if ("unavailable" in discount) {
      discountCodes.push({ code, applicable: false, reason: discount.unavailable });
      continue;
    }

    const { value, minimumMinor } = discount;
    if (value.kind === "percentage" &&
      (!Number.isInteger(value.basisPoints) || value.basisPoints <= 0 || value.basisPoints > 10_000)) {
      throw new RangeError("A percentage discount must be greater than 0% and at most 100%");
    }

    let reason: DiscountRejection | undefined;
    if (subtotalMinor < minimumMinor) reason = "DISCOUNT_PURCHASE_NOT_IN_RANGE";
    else if (value.kind === "fixed_amount" && value.currency !== currency) reason = "DISCOUNT_CODE_NOT_HONOURED";
    else if (totalMinor === 0n) reason = "DISCOUNT_NO_ENTITLED_LINE_ITEMS";
    if (reason) {
      discountCodes.push({ code, applicable: false, reason });
      continue;
    }

    const requestedMinor = value.kind === "percentage"
      ? (subtotalMinor * BigInt(value.basisPoints) + 5_000n) / 10_000n
      : value.amountMinor;
    if (requestedMinor < 0n) throw new RangeError("Negative discount amount");
    const amountMinor = requestedMinor > totalMinor ? totalMinor : requestedMinor;
    // A discount that comes to nothing (1% of 49 cents) is not applied: applying it would count a use of the code for no discount.
    if (amountMinor === 0n) {
      discountCodes.push({ code, applicable: false, reason: "DISCOUNT_NO_ENTITLED_LINE_ITEMS" });
      continue;
    }

    // Cumulative rounding keeps the allocations exact, including a one-cent remainder.
    let cumulativeMinor = 0n;
    let allocatedMinor = 0n;
    for (const line of lineCosts) {
      cumulativeMinor += line.totalMinor;
      const cumulativeAllocation = amountMinor * cumulativeMinor / totalMinor;
      const allocation = cumulativeAllocation - allocatedMinor;
      if (allocation > 0n) line.allocations.set(code, allocation);
      line.totalMinor -= allocation;
      allocatedMinor = cumulativeAllocation;
    }

    totalMinor -= amountMinor;
    discountCodes.push({ code, applicable: true, value, amountMinor });
  }

  return {
    subtotalMinor,
    discountMinor: subtotalMinor - totalMinor,
    totalMinor,
    checkoutChargeMinor: subtotalMinor,
    lines: lineCosts,
    discountCodes,
  };
}
