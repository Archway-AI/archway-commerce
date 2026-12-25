import { fractionDigitsForCurrency, formatMoney } from "../../../../../lib/format.ts";
import { countryLabel, type ExchangeRateRecord, type MarketRecord } from "../../../../../lib/markets.ts";

export const SAMPLE_ITEM_BASE_MINOR = 2400;

export type MarketPreviewContext = {
  marketId: string;
  label: string;
  countryName: string;
  currency: string;
  formattedPrice: string;
  taxNote: string | null;
  summaryNote: string | null;
};

function findExchangeRate(
  shopCurrency: string,
  targetCurrency: string,
  exchangeRates: readonly ExchangeRateRecord[],
): number | null {
  const from = shopCurrency.trim().toUpperCase();
  const to = targetCurrency.trim().toUpperCase();
  if (from === to) return 1;
  const direct = exchangeRates.find(
    (r) => r.baseCurrency.toUpperCase() === from && r.quoteCurrency.toUpperCase() === to,
  );
  if (direct) {
    const parsed = Number(direct.rate);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  const inverse = exchangeRates.find(
    (r) => r.baseCurrency.toUpperCase() === to && r.quoteCurrency.toUpperCase() === from,
  );
  if (inverse) {
    const parsed = Number(inverse.rate);
    if (Number.isFinite(parsed) && parsed > 0) return 1 / parsed;
  }
  return null;
}

function divRoundBigInt(n: bigint, d: bigint): bigint {
  const half = d / 2n;
  return n >= 0n ? (n + half) / d : -((-n + half) / d);
}

/** Mirrors `src/markets/convert.ts::roundPrice`: nearest price point (tie up), preserving zero and sub-threshold positive amounts. */
function applyMarketRounding(minor: number, currency: string, rounding: string): number {
  const rounded = Math.round(minor);
  const mode = rounding.trim().toLowerCase();
  if (rounded <= 0 || mode === "" || mode === "none") return Math.max(0, rounded);
  const digits = fractionDigitsForCurrency(currency);
  const unit = 10n ** BigInt(digits);
  const amount = BigInt(rounded);

  if (mode === "whole" || mode === "whole_unit") {
    if (amount < unit) return rounded;
    return Number(divRoundBigInt(amount - unit, unit) * unit + unit);
  }
  if ((mode === "ends_99" || mode === "ends_95") && digits >= 2) {
    const first = (unit * (mode === "ends_99" ? 99n : 95n)) / 100n;
    if (amount < first) return rounded;
    return Number(divRoundBigInt(amount - first, unit) * unit + first);
  }
  return rounded;
}

export function defaultPreviewMarketId(markets: readonly MarketRecord[]): string {
  const primary = markets.find((m) => m.primary);
  return primary?.id ?? markets[0]?.id ?? "";
}

export function marketOptionLabel(market: MarketRecord): string {
  const cur = (market.currencySettings?.baseCurrency ?? "USD").toUpperCase();
  return market.primary ? `${market.name} (${cur} · Primary)` : `${market.name} (${cur})`;
}

export function buildMarketPreview(
  market: MarketRecord | null | undefined,
  shopCurrency = "USD",
  exchangeRates: readonly ExchangeRateRecord[] = [],
  baseMinor = SAMPLE_ITEM_BASE_MINOR,
): MarketPreviewContext {
  const baseCur = shopCurrency.trim().toUpperCase() || "USD";
  if (!market) {
    return {
      marketId: "",
      label: `Store default (${baseCur})`,
      countryName: "United States",
      currency: baseCur,
      formattedPrice: formatMoney(baseMinor, baseCur),
      taxNote: null,
      summaryNote: null,
    };
  }

  const targetCur = (market.currencySettings?.baseCurrency ?? baseCur).trim().toUpperCase() || baseCur;
  const baseDigits = fractionDigitsForCurrency(baseCur);
  const targetDigits = fractionDigitsForCurrency(targetCur);
  const fx = findExchangeRate(baseCur, targetCur, exchangeRates);
  const baseMajor = baseMinor / 10 ** baseDigits;
  const convertedMajor = fx !== null ? baseMajor * fx : baseMajor;

  const rawPct = market.priceAdjustment?.value;
  const pct = typeof rawPct === "number" && Number.isFinite(rawPct) ? Math.max(0, rawPct) : 0;
  const adjType = market.priceAdjustment?.type ?? "PERCENTAGE_INCREASE";
  const factor = adjType === "PERCENTAGE_DECREASE" ? Math.max(0, 1 - pct / 100) : 1 + pct / 100;

  const rawMinor = Math.round(convertedMajor * factor * 10 ** targetDigits);
  const finalMinor = applyMarketRounding(rawMinor, targetCur, market.rounding ?? "none");

  const firstCountry = market.regions?.[0]?.countryCode;
  const countryName = firstCountry ? countryLabel(firstCountry) : "United States";
  const taxNote =
    market.priceInclusions?.taxPricingStrategy === "INCLUDES_TAXES_IN_PRICE"
      ? "Taxes included"
      : null;

  const summaryParts: string[] = [targetCur];
  if (targetCur !== baseCur && fx === null) summaryParts.push("estimated rate");
  if (pct > 0) {
    summaryParts.push(`${adjType === "PERCENTAGE_DECREASE" ? "-" : "+"}${pct}%`);
  }
  if (taxNote) summaryParts.push(taxNote);

  return {
    marketId: market.id,
    label: marketOptionLabel(market),
    countryName,
    currency: targetCur,
    formattedPrice: formatMoney(finalMinor, targetCur),
    taxNote,
    summaryNote: summaryParts.join(" · "),
  };
}
