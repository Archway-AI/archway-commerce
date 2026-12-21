// What the Languages screen works out from the markets: one row per language across all markets, and the change a market needs to add or drop one.
// Pure functions, so a unit test can run all of it.

export type MarketLanguages = {
  uuid: string;
  version: number;
  name: string;
  enabled: boolean;
  primary: boolean;
  defaultLocale: string;
  alternateLocales: string[];
};

export type LanguageRow = {
  code: string;
  name: string;
  /** The default language of the store's primary market. */
  isDefault: boolean;
  /** In at least one active market, so shoppers can reach it. */
  published: boolean;
  markets: { uuid: string; name: string; isDefault: boolean }[];
};

const displayNames = typeof Intl !== "undefined" && "DisplayNames" in Intl ? new Intl.DisplayNames(["en"], { type: "language" }) : null;

export function languageName(code: string): string {
  try { return displayNames?.of(code) ?? code; }
  catch { return code; }
}

/** The most common languages a store sells in (ISO 639-1, plus Filipino). The engine accepts any two- or three-letter code. */
const PICKER_CODES = [
  "AF", "SQ", "AR", "HY", "AZ", "EU", "BE", "BN", "BS", "BG", "MY", "CA", "ZH", "HR", "CS", "DA", "NL", "EN", "ET", "FIL", "FI", "FR", "GL", "KA",
  "DE", "EL", "HE", "HI", "HU", "IS", "ID", "GA", "IT", "JA", "KK", "KM", "KO", "LO", "LV", "LT", "MK", "MS", "MT", "MN", "NE", "NB", "FA", "PL",
  "PT", "RO", "RU", "SR", "SI", "SK", "SL", "ES", "SW", "SV", "TA", "TE", "TH", "TR", "UK", "UR", "UZ", "VI", "CY", "ZU",
] as const;

/** The languages that can still be added: the common ones, without those already on the page, by name. */
export function pickerOptions(taken: ReadonlySet<string>): { value: string; label: string }[] {
  return PICKER_CODES.filter((code) => !taken.has(code))
    .map((code) => ({ value: code, label: languageName(code) }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

/** One row per language over every market. The store's default language comes first, then the rest by name. */
export function buildRows(markets: readonly MarketLanguages[]): LanguageRow[] {
  const shopDefault = (markets.find((m) => m.primary) ?? markets[0])?.defaultLocale ?? null;
  const rows = new Map<string, LanguageRow>();
  for (const market of markets) {
    for (const code of [market.defaultLocale, ...market.alternateLocales]) {
      let row = rows.get(code);
      if (!row) {
        row = { code, name: languageName(code), isDefault: code === shopDefault, published: false, markets: [] };
        rows.set(code, row);
      }
      if (row.markets.some((m) => m.uuid === market.uuid)) continue;
      row.markets.push({ uuid: market.uuid, name: market.name, isDefault: code === market.defaultLocale });
      if (market.enabled) row.published = true;
    }
  }
  return [...rows.values()].sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
}

export const MAX_LANGUAGES_PER_MARKET = 20;

/**
 * The web presence a market needs after a language is added to it or dropped from it, or null when nothing changes.
 * A market's default language cannot be dropped, so it is never returned as a change.
 */
export function webPresenceAfter(market: MarketLanguages, code: string, include: boolean): { defaultLocale: string; alternateLocales: string[] } | null {
  if (code === market.defaultLocale) return null;
  const has = market.alternateLocales.includes(code);
  if (include === has) return null;
  const alternateLocales = include ? [...market.alternateLocales, code] : market.alternateLocales.filter((c) => c !== code);
  return { defaultLocale: market.defaultLocale, alternateLocales };
}

/** "1 market", "3 markets". */
export function marketCount(n: number): string {
  return `${n} ${n === 1 ? "market" : "markets"}`;
}
