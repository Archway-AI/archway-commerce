// The engine's own country and province data for addresses. Countries come from the runtime's ISO 3166 region names (the same source the cart and
// the thanks page use for country names), so a code the runtime does not know is not a country. Provinces are listed for the countries where
// Shopify will not take an address without one (the United States, Canada and Australia); other countries take a province as free text.

let cachedRegions: Intl.DisplayNames | undefined;
const regions = () => (cachedRegions ??= new Intl.DisplayNames(["en"], { type: "region" }));
/** Codes the runtime names but that are not countries a parcel can be sent to. */
const NOT_COUNTRIES = new Set(["EU", "UN", "EZ", "ZZ"]);

export function isCountryCode(code: string): boolean {
  if (!/^[A-Z]{2}$/.test(code) || NOT_COUNTRIES.has(code)) return false;
  try {
    const name = regions().of(code);
    return !!name && name !== code && name !== "Unknown Region";
  } catch { return false; }
}

export const PROVINCES: Readonly<Record<string, readonly string[]>> = {
  US: ["AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA", "WV", "WI", "WY", "AS", "GU", "MP", "PR", "UM", "VI", "AA", "AE", "AP"],
  CA: ["AB", "BC", "MB", "NB", "NL", "NT", "NS", "NU", "ON", "PE", "QC", "SK", "YT"],
  AU: ["ACT", "NSW", "NT", "QLD", "SA", "TAS", "VIC", "WA"],
};

/** Every country the address form offers, with its provinces where the engine requires one, sorted by name. */
export function countryList(): { code: string; name: string; provinces: readonly string[] }[] {
  const out: { code: string; name: string; provinces: readonly string[] }[] = [];
  for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
    const code = String.fromCharCode(a, b);
    if (isCountryCode(code)) out.push({ code, name: regions().of(code)!, provinces: PROVINCES[code] ?? [] });
  }
  return out.sort((x, y) => x.name.localeCompare(y.name));
}

/** The province code without a country prefix ("CA-ON" and "ON" are both "ON"). */
export const bareZone = (zone: string): string => zone.trim().toUpperCase().replace(/^[A-Z]{2}-/, "");

/** True when `zone` is a known province of `country`, or when the country has no list. */
export function isProvinceOf(country: string, zone: string): boolean {
  const list = PROVINCES[country];
  return !list || list.includes(bareZone(zone));
}
