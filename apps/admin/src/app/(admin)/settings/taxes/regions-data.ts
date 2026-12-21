export type RegistrationTypeOption = {
  value: string;
  label: string;
  requiresState?: boolean;
};

export type RegionOption = {
  code: string;
  name: string;
};

export type TaxCountryConfig = {
  code: string;
  name: string;
  stateMode: "required" | "optional" | "none";
  stateLabel?: string;
  types: readonly RegistrationTypeOption[];
};

const EU_TYPES: readonly RegistrationTypeOption[] = [
  { value: "standard", label: "Standard VAT" },
  { value: "oss_union", label: "EU One-Stop Shop (Union)" },
  { value: "oss_non_union", label: "EU One-Stop Shop (Non-Union)" },
  { value: "ioss", label: "Import One-Stop Shop (IOSS)" },
];

export const US_STATES: readonly RegionOption[] = [
  { code: "AL", name: "Alabama" },
  { code: "AK", name: "Alaska" },
  { code: "AZ", name: "Arizona" },
  { code: "AR", name: "Arkansas" },
  { code: "CA", name: "California" },
  { code: "CO", name: "Colorado" },
  { code: "CT", name: "Connecticut" },
  { code: "DE", name: "Delaware" },
  { code: "DC", name: "District of Columbia" },
  { code: "FL", name: "Florida" },
  { code: "GA", name: "Georgia" },
  { code: "HI", name: "Hawaii" },
  { code: "ID", name: "Idaho" },
  { code: "IL", name: "Illinois" },
  { code: "IN", name: "Indiana" },
  { code: "IA", name: "Iowa" },
  { code: "KS", name: "Kansas" },
  { code: "KY", name: "Kentucky" },
  { code: "LA", name: "Louisiana" },
  { code: "ME", name: "Maine" },
  { code: "MD", name: "Maryland" },
  { code: "MA", name: "Massachusetts" },
  { code: "MI", name: "Michigan" },
  { code: "MN", name: "Minnesota" },
  { code: "MS", name: "Mississippi" },
  { code: "MO", name: "Missouri" },
  { code: "MT", name: "Montana" },
  { code: "NE", name: "Nebraska" },
  { code: "NV", name: "Nevada" },
  { code: "NH", name: "New Hampshire" },
  { code: "NJ", name: "New Jersey" },
  { code: "NM", name: "New Mexico" },
  { code: "NY", name: "New York" },
  { code: "NC", name: "North Carolina" },
  { code: "ND", name: "North Dakota" },
  { code: "OH", name: "Ohio" },
  { code: "OK", name: "Oklahoma" },
  { code: "OR", name: "Oregon" },
  { code: "PA", name: "Pennsylvania" },
  { code: "RI", name: "Rhode Island" },
  { code: "SC", name: "South Carolina" },
  { code: "SD", name: "South Dakota" },
  { code: "TN", name: "Tennessee" },
  { code: "TX", name: "Texas" },
  { code: "UT", name: "Utah" },
  { code: "VT", name: "Vermont" },
  { code: "VA", name: "Virginia" },
  { code: "WA", name: "Washington" },
  { code: "WV", name: "West Virginia" },
  { code: "WI", name: "Wisconsin" },
  { code: "WY", name: "Wyoming" },
];

export const CA_PROVINCES: readonly RegionOption[] = [
  { code: "AB", name: "Alberta" },
  { code: "BC", name: "British Columbia" },
  { code: "MB", name: "Manitoba" },
  { code: "NB", name: "New Brunswick" },
  { code: "NL", name: "Newfoundland and Labrador" },
  { code: "NT", name: "Northwest Territories" },
  { code: "NS", name: "Nova Scotia" },
  { code: "NU", name: "Nunavut" },
  { code: "ON", name: "Ontario" },
  { code: "PE", name: "Prince Edward Island" },
  { code: "QC", name: "Quebec" },
  { code: "SK", name: "Saskatchewan" },
  { code: "YT", name: "Yukon" },
];

/** Provinces that run their own sales tax. Stripe rejects `province_standard` for every other province and territory. */
export const CA_PROVINCIAL_TAX_PROVINCES: readonly RegionOption[] = [
  { code: "BC", name: "British Columbia (PST)" },
  { code: "MB", name: "Manitoba (RST)" },
  { code: "SK", name: "Saskatchewan (PST)" },
  { code: "QC", name: "Quebec (QST)" },
];

export const CA_REGISTRATION_HELP =
  "Standard and Simplified GST/HST cover federal GST and HST, including Ontario, Nova Scotia, New Brunswick, Newfoundland and Labrador, and Prince Edward Island. Provincial sales tax is only for British Columbia, Manitoba, Saskatchewan, and Quebec.";

export const TAX_COUNTRIES: readonly TaxCountryConfig[] = [
  {
    code: "US",
    name: "United States",
    stateMode: "required",
    stateLabel: "State",
    types: [{ value: "state_sales_tax", label: "State sales tax" }],
  },
  {
    code: "CA",
    name: "Canada",
    stateMode: "optional",
    stateLabel: "Province or territory",
    types: [
      { value: "simplified", label: "Simplified GST/HST" },
      { value: "standard", label: "Standard GST/HST" },
      { value: "province_standard", label: "Provincial sales tax", requiresState: true },
    ],
  },
  {
    code: "GB",
    name: "United Kingdom",
    stateMode: "none",
    types: [{ value: "standard", label: "Standard VAT" }],
  },
  {
    code: "AU",
    name: "Australia",
    stateMode: "none",
    types: [{ value: "standard", label: "Standard GST" }],
  },
  { code: "AT", name: "Austria", stateMode: "none", types: EU_TYPES },
  { code: "BE", name: "Belgium", stateMode: "none", types: EU_TYPES },
  { code: "DE", name: "Germany", stateMode: "none", types: EU_TYPES },
  { code: "DK", name: "Denmark", stateMode: "none", types: EU_TYPES },
  { code: "ES", name: "Spain", stateMode: "none", types: EU_TYPES },
  { code: "FI", name: "Finland", stateMode: "none", types: EU_TYPES },
  { code: "FR", name: "France", stateMode: "none", types: EU_TYPES },
  { code: "IE", name: "Ireland", stateMode: "none", types: EU_TYPES },
  { code: "IT", name: "Italy", stateMode: "none", types: EU_TYPES },
  { code: "NL", name: "Netherlands", stateMode: "none", types: EU_TYPES },
  { code: "PL", name: "Poland", stateMode: "none", types: EU_TYPES },
  { code: "PT", name: "Portugal", stateMode: "none", types: EU_TYPES },
  { code: "SE", name: "Sweden", stateMode: "none", types: EU_TYPES },
  {
    code: "CH",
    name: "Switzerland",
    stateMode: "none",
    types: [{ value: "standard", label: "Standard VAT" }],
  },
  {
    code: "JP",
    name: "Japan",
    stateMode: "none",
    types: [{ value: "standard", label: "Consumption tax" }],
  },
  {
    code: "NO",
    name: "Norway",
    stateMode: "none",
    types: [{ value: "standard", label: "Standard VAT" }],
  },
  {
    code: "NZ",
    name: "New Zealand",
    stateMode: "none",
    types: [{ value: "standard", label: "Standard GST" }],
  },
];

const COUNTRY_BY_CODE = new Map<string, TaxCountryConfig>(
  TAX_COUNTRIES.map((c) => [c.code, c]),
);

const US_STATE_BY_CODE = new Map<string, string>(US_STATES.map((s) => [s.code, s.name]));
const CA_PROVINCE_BY_CODE = new Map<string, string>(CA_PROVINCES.map((p) => [p.code, p.name]));

const REGISTRATION_TYPE_LABELS: Record<string, string> = {
  state_sales_tax: "State sales tax",
  simplified: "Simplified GST/HST",
  province_standard: "Provincial sales tax",
  standard: "Standard",
  oss_union: "EU OSS (Union)",
  oss_non_union: "EU OSS (Non-Union)",
  ioss: "IOSS",
  local_amusement_tax: "Local amusement tax",
  local_lease_tax: "Local lease tax",
  retail_delivery_fee: "Retail delivery fee",
  communications: "Communications tax",
};

export function getCountryConfig(countryCode: string): TaxCountryConfig | undefined {
  return COUNTRY_BY_CODE.get(countryCode.trim().toUpperCase());
}

export function getSubdivisionsForCountry(countryCode: string): readonly RegionOption[] {
  const code = countryCode.trim().toUpperCase();
  if (code === "US") return US_STATES;
  if (code === "CA") return CA_PROVINCES;
  return [];
}

/** The states or provinces a registration of this type can name. */
export function getRegistrationSubdivisions(countryCode: string, type: string): readonly RegionOption[] {
  if (countryCode.trim().toUpperCase() === "CA" && type === "province_standard") return CA_PROVINCIAL_TAX_PROVINCES;
  return getSubdivisionsForCountry(countryCode);
}

/** The chosen state when the registration type offers it, else the first one offered. */
export function registrationStateFor(countryCode: string, type: string, current = ""): string {
  const options = getRegistrationSubdivisions(countryCode, type);
  return options.some((s) => s.code === current) ? current : options[0]?.code ?? "";
}

export function formatCountryName(country: string): string {
  const code = country.trim().toUpperCase();
  return COUNTRY_BY_CODE.get(code)?.name ?? code;
}

export function formatRegionName(country: string, state: string | null): string {
  const countryCode = country.trim().toUpperCase();
  const countryName = formatCountryName(countryCode);
  const stateCode = state?.trim().toUpperCase() || null;
  if (!stateCode) return countryName;

  if (countryCode === "US") {
    const stateName = US_STATE_BY_CODE.get(stateCode) ?? stateCode;
    return `${countryName}, ${stateName}`;
  }
  if (countryCode === "CA") {
    const provinceName = CA_PROVINCE_BY_CODE.get(stateCode) ?? stateCode;
    return `${countryName}, ${provinceName}`;
  }
  return `${countryName}, ${stateCode}`;
}

export function formatRegistrationType(type: string | null): string {
  if (!type || !type.trim()) return "Standard";
  const key = type.trim().toLowerCase();
  const known = REGISTRATION_TYPE_LABELS[key];
  if (known) return known;
  const spaced = key.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export function collectingBadge(status: string): {
  label: string;
  tone: "success" | "info" | "neutral";
} {
  switch (status.trim().toLowerCase()) {
    case "active":
      return { label: "Collecting", tone: "success" };
    case "scheduled":
      return { label: "Scheduled", tone: "info" };
    case "expired":
      return { label: "Not collecting", tone: "neutral" };
    default:
      return { label: "Not collecting", tone: "neutral" };
  }
}

export function formatEffectiveDate(unixSeconds: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return "";
  const target = new Date(unixSeconds * 1000);
  const now = new Date(nowMs);

  const dayKey = (d: Date) =>
    `${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}`;

  if (dayKey(target) === dayKey(now)) return "Today";

  const yesterday = new Date(nowMs - 86_400_000);
  if (dayKey(target) === dayKey(yesterday)) return "Yesterday";

  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(target);
}
