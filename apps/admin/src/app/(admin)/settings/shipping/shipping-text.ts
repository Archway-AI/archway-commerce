// Plain words for shipping zones and rates. Pure, so the server page and the client dialogs say the same thing.
import { formatMoney } from "../../../../lib/format.ts";
import type { ShippingRateView } from "../../../../lib/engine-types.ts";

/** "United States, Canada +3 more": the first two countries, then how many are left. A "*" zone is the rest of the world. */
export function countriesLine(codes: readonly string[], names: Readonly<Record<string, string>>): string {
  const shown = codes.slice(0, 2).map((code) => (code === "*" ? "Rest of world" : names[code] ?? code));
  const more = codes.length - shown.length;
  return more > 0 ? `${shown.join(", ")} +${more} more` : shown.join(", ");
}

const grams = (g: number) => `${g.toLocaleString("en-US")} g`;

const span = (from: string | null, to: string | null) => (from && to ? `${from} to ${to}` : from ? `${from} and over` : to ? `Up to ${to}` : "");
const money = (minor: string | null, currency: string) => (minor === null ? null : formatMoney(minor, currency));

/** What a rate needs before it applies, in words: its condition, then the order total at which it becomes free. */
export function rateCondition(rate: ShippingRateView, currency: string): string {
  let text = "Flat rate";
  if (rate.kind === "pickup") text = "Pickup in store";
  if (rate.kind === "weight") text = `Item weight: ${span(rate.minWeightGrams === null ? null : grams(rate.minWeightGrams), rate.maxWeightGrams === null ? null : grams(rate.maxWeightGrams))}`;
  if (rate.kind === "price") text = `Order price: ${span(money(rate.minSubtotalMinor, currency), money(rate.maxSubtotalMinor, currency))}`;
  return rate.freeOverMinor ? `${text}. Free over ${formatMoney(rate.freeOverMinor, currency)}` : text;
}

export const ratePrice = (rate: ShippingRateView, currency: string): string => (rate.amountMinor === "0" ? "Free" : formatMoney(rate.amountMinor, currency));
