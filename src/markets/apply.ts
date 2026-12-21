// The market's prices for the pricing engine. The engine prices in one currency and knows no markets: this file puts every shop-currency
// amount that reaches it (unit prices, a fixed discount, a minimum, a shipping rate and its thresholds) into the market's currency first, so
// the engine's answer is already what the shopper pays. Percentages, quantities and the rules themselves do not change.
import type { AdjustmentType } from "../db/schema.ts";
import type { PricingInputs } from "../pricing/load.ts";
import type { EngineDiscount, EngineLine, EngineRate } from "../pricing/engine.ts";
import { amountIn, compareAtPrice, salePrice, unitPrice } from "./store.ts";
import type { Presentment } from "./store.ts";

const money = (p: Presentment, v: bigint | null | undefined) => (v == null ? v : amountIn(p, v));

/** Fixed plan amounts use the exchange rate, independently of variant price overrides and rounding. */
export function presentPlan<T extends { adjustmentType: AdjustmentType; adjustmentValue: bigint }>(plan: T, p: Presentment | null): T {
  if (!p || (plan.adjustmentType !== "fixed_amount" && plan.adjustmentType !== "price")) return plan;
  return { ...plan, adjustmentValue: amountIn(p, plan.adjustmentValue) };
}

/** A discount as the engine reads it in the market. A fixed amount in the shop currency becomes an amount in the market's. */
export function presentDiscount(d: EngineDiscount, p: Presentment): EngineDiscount {
  const converts = d.kind === "fixed_amount" && d.currency === p.shopCurrency;
  return {
    ...d,
    ...(converts ? { amountMinor: money(p, d.amountMinor), currency: p.currency } : {}),
    minimumSubtotalMinor: money(p, d.minimumSubtotalMinor),
    maxShippingMinor: money(p, d.maxShippingMinor),
  };
}

const presentRate = (r: EngineRate, p: Presentment): EngineRate => ({
  ...r,
  amountMinor: amountIn(p, r.amountMinor),
  minSubtotalMinor: money(p, r.minSubtotalMinor), maxSubtotalMinor: money(p, r.maxSubtotalMinor), freeOverMinor: money(p, r.freeOverMinor),
});

/** The shop's automatic discounts and shipping, in the market. */
export function presentInputs(inputs: PricingInputs, p: Presentment | null): PricingInputs {
  if (!p) return inputs;
  const { shipping } = inputs;
  return {
    ...inputs,
    automatic: inputs.automatic.map((d) => presentDiscount(d, p)),
    shipping: {
      ...shipping,
      zones: shipping.zones?.map((z) => ({ ...z, rates: z.rates.map((r) => presentRate(r, p)) })),
      pickup: shipping.pickup?.map((r) => presentRate(r, p)),
      fallbackFlatMinor: shipping.fallbackFlatMinor === undefined ? undefined : amountIn(p, shipping.fallbackFlatMinor),
    },
  };
}

/** A cart line's prices in the market, from its variant's shop prices. `unit` is the price before a selling plan, which adjusts the price the shopper sees. */
export function presentLine(p: Presentment, variantId: string, shop: { priceMinor: bigint; compareAtMinor: bigint | null; scheduled: readonly { priceMinor: bigint; startsAt: number; endsAt: number | null }[] }) {
  return {
    unitMinor: unitPrice(p, variantId, shop.priceMinor),
    compareAtMinor: compareAtPrice(p, variantId, shop.compareAtMinor),
    scheduled: shop.scheduled.map((s) => ({ ...s, priceMinor: salePrice(p, variantId, shop.priceMinor, s.priceMinor) })) satisfies EngineLine["scheduled"],
  };
}
