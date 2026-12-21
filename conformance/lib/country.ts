// What a recorded Storefront answer must become for a shopper in another country (CONFORMANCE_COUNTRY). The recordings were made with country US, which the
// demo shop (scripts/seed-markets.ts) sells in its primary market, CAD. Each price in the recording is turned into the money the shopper's market must
// answer with, and the run then compares the whole answer exactly: a missing price, a wrong currency, a wrong amount or a list that came back empty all differ.
import { decimal } from "../../src/format.ts";
import { exponentsOf, marketUnitPrice, parseRate } from "../../src/markets/convert.ts";
import type { Rounding } from "../../src/markets/convert.ts";

/** A market as scripts/seed-markets.ts makes it. `rate` is units of `currency` per unit of the shop currency. */
export type CountryMarket = { shopCurrency: string; currency: string; rate: string; adjustmentBp: number; rounding: Rounding };

export const CONFORMANCE_MARKETS: Record<string, CountryMarket> = {
  US: { shopCurrency: "CAD", currency: "CAD", rate: "1", adjustmentBp: 0, rounding: "none" },
  CA: { shopCurrency: "CAD", currency: "CAD", rate: "1", adjustmentBp: 0, rounding: "none" },
  GB: { shopCurrency: "CAD", currency: "GBP", rate: "0.58", adjustmentBp: 0, rounding: "ends_99" },
};

// A price as a query asks for it: `{amount, currencyCode}`, or `{currencyCode}` alone when the query wants only the currency.
const isMoney = (v: unknown, shopCurrency: string): v is { amount?: string; currencyCode: string } => {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  return Object.keys(o).every((k) => k === "amount" || k === "currencyCode") && o.currencyCode === shopCurrency
    && (o.amount === undefined || (typeof o.amount === "string" && /^\d+(\.\d+)?$/.test(o.amount)));
};

/** Two decimals, as every currency the checkout takes has. */
const minorOf = (amount: string): bigint => {
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, "0").slice(0, 2));
};

/**
 * The recorded answer as the market must give it: every price (a `{amount, currencyCode}` in the shop currency) becomes the market's unit price.
 * The shop's payment settings name the shop's own currency and are left as they are.
 */
export function expectedInMarket(recorded: unknown, market: CountryMarket, key = ""): unknown {
  if (key === "paymentSettings") return recorded;
  if (Array.isArray(recorded)) return recorded.map((v) => expectedInMarket(v, market));
  if (isMoney(recorded, market.shopCurrency)) {
    if (recorded.amount === undefined) return { currencyCode: market.currency };
    const minor = marketUnitPrice(minorOf(recorded.amount), parseRate(market.rate), market.adjustmentBp, market.rounding, exponentsOf(market.shopCurrency, market.currency));
    return { ...recorded, amount: decimal(minor, market.currency), currencyCode: market.currency };
  }
  if (recorded && typeof recorded === "object") return Object.fromEntries(Object.entries(recorded).map(([k, v]) => [k, expectedInMarket(v, market, k)]));
  return recorded;
}
