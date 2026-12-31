export type MarketRecord = {
  id: string;
  uuid: string;
  handle: string;
  name: string;
  status: "ACTIVE" | "DRAFT";
  enabled: boolean;
  primary: boolean;
  regions: { countryCode: string }[];
  currencySettings: { baseCurrency: string; roundingEnabled: boolean };
  webPresence: { defaultLocale: string; alternateLocales: string[] };
  priceInclusions: { taxPricingStrategy: "INCLUDES_TAXES_IN_PRICE" | "ADD_TAXES_AT_CHECKOUT" };
  priceAdjustment: { type: "PERCENTAGE_INCREASE" | "PERCENTAGE_DECREASE"; value: number };
  rounding: string;
  version: number;
};

export type MarketsListResponse = {
  markets: MarketRecord[];
  pageInfo?: { hasNextPage: boolean; nextCursor: string | null };
};

export type ExchangeRateRecord = {
  id: string;
  baseCurrency: string;
  quoteCurrency: string;
  rate: string;
  source: string;
  fetchedAt: string;
};

export type ExchangeRatesResponse = {
  exchangeRates: ExchangeRateRecord[];
};

export type MarketZoneLike = {
  id: string;
  name: string;
  active: boolean;
  countries: string[];
  rates: { id: string; active: boolean }[];
};

export type DeliveryImpact = {
  coveredCountries: string[];
  uncoveredCountries: string[];
  matchingZoneCount: number;
  activeRateCount: number;
  tone: "success" | "warning" | "neutral";
  summary: string;
};

export const COMMON_CURRENCIES = [
  { code: "USD", label: "USD — US Dollar" },
  { code: "CAD", label: "CAD — Canadian Dollar" },
  { code: "EUR", label: "EUR — Euro" },
  { code: "GBP", label: "GBP — British Pound" },
  { code: "AUD", label: "AUD — Australian Dollar" },
  { code: "NZD", label: "NZD — New Zealand Dollar" },
  { code: "JPY", label: "JPY — Japanese Yen" },
  { code: "CHF", label: "CHF — Swiss Franc" },
  { code: "SEK", label: "SEK — Swedish Krona" },
  { code: "NOK", label: "NOK — Norwegian Krone" },
  { code: "DKK", label: "DKK — Danish Krone" },
  { code: "SGD", label: "SGD — Singapore Dollar" },
  { code: "MXN", label: "MXN — Mexican Peso" },
] as const;

export const COMMON_COUNTRIES = [
  { code: "US", name: "United States" },
  { code: "CA", name: "Canada" },
  { code: "GB", name: "United Kingdom" },
  { code: "IE", name: "Ireland" },
  { code: "FR", name: "France" },
  { code: "DE", name: "Germany" },
  { code: "ES", name: "Spain" },
  { code: "IT", name: "Italy" },
  { code: "NL", name: "Netherlands" },
  { code: "BE", name: "Belgium" },
  { code: "SE", name: "Sweden" },
  { code: "NO", name: "Norway" },
  { code: "DK", name: "Denmark" },
  { code: "CH", name: "Switzerland" },
  { code: "AU", name: "Australia" },
  { code: "NZ", name: "New Zealand" },
  { code: "JP", name: "Japan" },
  { code: "SG", name: "Singapore" },
  { code: "MX", name: "Mexico" },
] as const;

export const ROUNDING_OPTIONS = [
  { value: "none", label: "No rounding" },
  { value: "ends_99", label: "End in .99" },
  { value: "ends_95", label: "End in .95" },
  { value: "whole", label: "Whole currency units" },
] as const;

export const LOCALE_OPTIONS = [
  { code: "EN", label: "English (EN)" },
  { code: "FR", label: "French (FR)" },
  { code: "ES", label: "Spanish (ES)" },
  { code: "DE", label: "German (DE)" },
  { code: "IT", label: "Italian (IT)" },
  { code: "NL", label: "Dutch (NL)" },
  { code: "JA", label: "Japanese (JA)" },
] as const;

const regionNames = (() => {
  try {
    return new Intl.DisplayNames(["en"], { type: "region" });
  } catch {
    return null;
  }
})();

export function countryLabel(code: string): string {
  const upper = code.trim().toUpperCase();
  const known = COMMON_COUNTRIES.find((c) => c.code === upper)?.name;
  if (known) return known;
  try {
    return regionNames?.of(upper) ?? upper;
  } catch {
    return upper;
  }
}

/** Strips trailing fractional zeros from Postgres numeric(18,10) rates while keeping at least 2 decimals when fractional. */
export function formatExchangeRate(raw: string): string {
  const trimmed = raw.trim();
  if (!/^\d+\.\d+$/.test(trimmed)) return trimmed;
  const [whole, frac] = trimmed.split(".") as [string, string];
  const stripped = frac.replace(/0+$/, "");
  if (!stripped) return whole;
  return `${whole}.${stripped.length === 1 ? `${stripped}0` : stripped}`;
}

export function marketDeliveryImpact(countries: readonly string[], zones: readonly MarketZoneLike[]): DeliveryImpact {
  const normalized = [...new Set(countries.map((c) => c.trim().toUpperCase()).filter(Boolean))];
  if (normalized.length === 0) {
    return {
      coveredCountries: [],
      uncoveredCountries: [],
      matchingZoneCount: 0,
      activeRateCount: 0,
      tone: "neutral",
      summary: "No countries assigned yet",
    };
  }

  const activeZones = zones.filter((z) => z.active && z.rates.some((r) => r.active));
  const coveredCountries: string[] = [];
  const uncoveredCountries: string[] = [];
  const matchedZoneIds = new Set<string>();
  const matchedRateIds = new Set<string>();

  for (const country of normalized) {
    const matching = activeZones.filter((z) =>
      z.countries.some((zc) => {
        const up = zc.trim().toUpperCase();
        return up === "*" || up === country;
      }),
    );
    if (matching.length > 0) {
      coveredCountries.push(country);
      for (const z of matching) {
        matchedZoneIds.add(z.id);
        for (const r of z.rates) if (r.active) matchedRateIds.add(r.id);
      }
    } else {
      uncoveredCountries.push(country);
    }
  }

  if (uncoveredCountries.length === 0) {
    return {
      coveredCountries,
      uncoveredCountries,
      matchingZoneCount: matchedZoneIds.size,
      activeRateCount: matchedRateIds.size,
      tone: "success",
      summary: `All ${coveredCountries.length} ${coveredCountries.length === 1 ? "country" : "countries"} covered (${matchedZoneIds.size} ${matchedZoneIds.size === 1 ? "zone" : "zones"})`,
    };
  }
  const MAX_INLINE_UNCOVERED = 5;
  const missingPreview = uncoveredCountries.length <= MAX_INLINE_UNCOVERED
    ? uncoveredCountries.join(", ")
    : `${uncoveredCountries.slice(0, MAX_INLINE_UNCOVERED).join(", ")} (+${uncoveredCountries.length - MAX_INLINE_UNCOVERED} more)`;
  return {
    coveredCountries,
    uncoveredCountries,
    matchingZoneCount: matchedZoneIds.size,
    activeRateCount: matchedRateIds.size,
    tone: "warning",
    summary: `${coveredCountries.length} of ${normalized.length} countries covered · missing shipping zone for ${missingPreview}`,
  };
}

export function marketCheckoutImpact(
  market: MarketRecord,
  shopCurrency: string,
  rate: Pick<ExchangeRateRecord, "baseCurrency" | "quoteCurrency" | "rate" | "source" | "fetchedAt"> | null,
): { currencySummary: string; taxSummary: string; pricingSummary: string } {
  const cur = market.currencySettings.baseCurrency.toUpperCase();
  const base = shopCurrency.trim().toUpperCase();
  const currencySummary = cur === base
    ? `${cur} (store currency)`
    : rate
      ? `${cur} (1 ${base} = ${formatExchangeRate(rate.rate)} ${cur})`
      : `${cur} (exchange rate needed)`;

  const taxSummary = market.priceInclusions.taxPricingStrategy === "INCLUDES_TAXES_IN_PRICE"
    ? "Tax-inclusive prices"
    : "Taxes added at checkout";

  const parts: string[] = [];
  if (market.priceAdjustment.value > 0) {
    const sign = market.priceAdjustment.type === "PERCENTAGE_DECREASE" ? "-" : "+";
    parts.push(`${sign}${market.priceAdjustment.value}% price adjustment`);
  } else {
    parts.push("Base catalog prices");
  }
  const roundingKey = market.rounding.toLowerCase();
  if (roundingKey === "ends_99") parts.push(".99 rounding");
  else if (roundingKey === "ends_95") parts.push(".95 rounding");
  else if (roundingKey === "whole") parts.push("whole-unit rounding");

  return { currencySummary, taxSummary, pricingSummary: parts.join(" · ") };
}

export type MarketFormDraft = {
  mode: "create" | "edit";
  expectedVersion?: number;
  name: string;
  enabled: boolean;
  countries: string[];
  currency: string;
  shopCurrency: string;
  hasStoredRate: boolean;
  manualRate: string;
  taxInclusive: boolean;
  adjustmentType: "PERCENTAGE_INCREASE" | "PERCENTAGE_DECREASE";
  adjustmentPercent: string;
  rounding: string;
  defaultLocale: string;
};

export function buildMarketPayload(
  draft: MarketFormDraft,
): { ok: true; body: Record<string, unknown> } | { ok: false; error: string } {
  const name = draft.name.trim();
  if (!name) return { ok: false, error: "Market name is required." };

  const currency = draft.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return { ok: false, error: "Choose a valid 3-letter currency code." };

  const countries = [...new Set(draft.countries.map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c)))];
  if (countries.length === 0) return { ok: false, error: "Select at least one country or region." };

  const shopCur = draft.shopCurrency.trim().toUpperCase();
  const trimmedRate = draft.manualRate.trim();
  if (currency !== shopCur && !draft.hasStoredRate && !trimmedRate) {
    return {
      ok: false,
      error: `Enter an exchange rate from ${shopCur} to ${currency} before saving this market.`,
    };
  }
  if (trimmedRate && (!/^\d+(?:\.\d{1,10})?$/.test(trimmedRate) || Number(trimmedRate) <= 0)) {
    return { ok: false, error: "Exchange rate must be a positive number with up to 10 decimal places." };
  }

  if (!draft.adjustmentPercent.trim()) return { ok: false, error: "Enter a price adjustment. Use 0 for no change." };
  const adjNum = Number(draft.adjustmentPercent);
  const maxAdj = draft.adjustmentType === "PERCENTAGE_DECREASE" ? 90 : 1000;
  if (!Number.isFinite(adjNum) || adjNum < 0 || adjNum > maxAdj) {
    return { ok: false, error: `Price adjustment must be between 0% and ${maxAdj}%.` };
  }

  const locale = draft.defaultLocale.trim().toUpperCase();
  if (!/^[A-Z]{2,3}$/.test(locale)) return { ok: false, error: "Choose a valid default language code." };

  const body: Record<string, unknown> = {
    name,
    status: draft.enabled ? "ACTIVE" : "DRAFT",
    regions: countries.map((countryCode) => ({ countryCode })),
    currencySettings: { baseCurrency: currency },
    priceInclusions: {
      taxPricingStrategy: draft.taxInclusive ? "INCLUDES_TAXES_IN_PRICE" : "ADD_TAXES_AT_CHECKOUT",
    },
    priceAdjustment: {
      type: draft.adjustmentType,
      value: adjNum,
    },
    rounding: draft.rounding.toUpperCase(),
    webPresence: { defaultLocale: locale },
  };

  if (currency !== shopCur && trimmedRate) {
    body.exchangeRate = { rate: trimmedRate, source: "manual" };
  }
  if (draft.mode === "edit" && draft.expectedVersion !== undefined) {
    body.expectedVersion = draft.expectedVersion;
  }

  return { ok: true, body };
}

export function marketChanges(body: Record<string, unknown>, market: MarketRecord, storedRate?: string) {
  const before: Record<string, unknown> = {
    name: market.name, status: market.status, regions: market.regions.map(({ countryCode }) => ({ countryCode })),
    currencySettings: { baseCurrency: market.currencySettings.baseCurrency },
    priceInclusions: market.priceInclusions, priceAdjustment: market.priceAdjustment,
    rounding: market.rounding.toUpperCase(), webPresence: { defaultLocale: market.webPresence.defaultLocale },
    ...(storedRate && { exchangeRate: { rate: formatExchangeRate(storedRate), source: "manual" } }),
  };
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (JSON.stringify(value) !== JSON.stringify(before[key])) patch[key] = value;
  }
  if (patch.webPresence) patch.webPresence = { ...patch.webPresence, alternateLocales: market.webPresence.alternateLocales };
  return patch;
}

export function marketCountries(search: string, selected: readonly string[]) {
  const query = search.trim().toLowerCase();
  const codes = new Set([...COMMON_COUNTRIES.map(country => country.code), ...selected]);
  return Array.from(codes, code => ({ code, name: countryLabel(code) }))
    .filter(country => `${country.name} ${country.code}`.toLowerCase().includes(query));
}

export function marketTaxLabel(markets: readonly { priceInclusions?: { taxPricingStrategy?: string } }[]): string {
  const strategies = new Set(markets.map(market => market.priceInclusions?.taxPricingStrategy));
  if (!strategies.size) return "—";
  for (const strategy of strategies) {
    if (strategy !== "INCLUDES_TAXES_IN_PRICE" && strategy !== "ADD_TAXES_AT_CHECKOUT") return "—";
  }
  if (strategies.size > 1) return "Differs by market";
  return strategies.has("INCLUDES_TAXES_IN_PRICE") ? "Prices include tax" : "Tax added at checkout";
}
