// How a delivery address is asked for, country by country, in Shopify's field set and order. The checkout page renders these fields itself
// (server side, before any script runs), so a blocked or slow Stripe frame cannot blank them; checkout.js then passes the values to the
// Checkout Session (actions.updateShippingAddress). The browser swaps layouts from <template> elements this module renders, so it needs no copy of
// the table.
//
// Fields: firstName lastName company address1 address2 city province postalCode, then the phone on its own row, as Settings > Checkout says (`phone`):
// absent (DONT_INCLUDE), optional (OPTIONAL: kept by this server, src/checkout/consent.ts) or required (REQUIRED: the Checkout Session collects one,
// phone_number_collection, and Stripe refuses to confirm without it). Only a country that Shopify
// lays out differently has an entry; every other country gets "generic" (region and postal code optional).
import { esc } from "./pages.ts";
import type { CheckoutSettings, ShippingPhone } from "../shop/preferences.ts";

export type FieldKey = "firstName" | "lastName" | "company" | "address1" | "address2" | "city" | "province" | "postalCode";

export type AddressFormat = {
  key: string;
  rows: FieldKey[][];
  required: FieldKey[];
  provinceLabel: string;
  postalLabel: string;
  /** Source of a regular expression the postal code must match, when the country has one. */
  postalPattern?: string;
  /** [code, name] pairs when the region is picked from a list; absent for free text. */
  provinces?: [string, string][];
};

const STATES: [string, string][] = [
  ["AL", "Alabama"], ["AK", "Alaska"], ["AZ", "Arizona"], ["AR", "Arkansas"], ["CA", "California"], ["CO", "Colorado"], ["CT", "Connecticut"], ["DE", "Delaware"],
  ["DC", "District of Columbia"], ["FL", "Florida"], ["GA", "Georgia"], ["HI", "Hawaii"], ["ID", "Idaho"], ["IL", "Illinois"], ["IN", "Indiana"], ["IA", "Iowa"],
  ["KS", "Kansas"], ["KY", "Kentucky"], ["LA", "Louisiana"], ["ME", "Maine"], ["MD", "Maryland"], ["MA", "Massachusetts"], ["MI", "Michigan"], ["MN", "Minnesota"],
  ["MS", "Mississippi"], ["MO", "Missouri"], ["MT", "Montana"], ["NE", "Nebraska"], ["NV", "Nevada"], ["NH", "New Hampshire"], ["NJ", "New Jersey"], ["NM", "New Mexico"],
  ["NY", "New York"], ["NC", "North Carolina"], ["ND", "North Dakota"], ["OH", "Ohio"], ["OK", "Oklahoma"], ["OR", "Oregon"], ["PA", "Pennsylvania"], ["RI", "Rhode Island"],
  ["SC", "South Carolina"], ["SD", "South Dakota"], ["TN", "Tennessee"], ["TX", "Texas"], ["UT", "Utah"], ["VT", "Vermont"], ["VA", "Virginia"], ["WA", "Washington"],
  ["WV", "West Virginia"], ["WI", "Wisconsin"], ["WY", "Wyoming"],
  ["AS", "American Samoa"], ["GU", "Guam"], ["MP", "Northern Mariana Islands"], ["PR", "Puerto Rico"], ["VI", "U.S. Virgin Islands"], ["UM", "U.S. Outlying Islands"],
  ["AA", "Armed Forces Americas"], ["AE", "Armed Forces Europe"], ["AP", "Armed Forces Pacific"],
];
const PROVINCES_CA: [string, string][] = [
  ["AB", "Alberta"], ["BC", "British Columbia"], ["MB", "Manitoba"], ["NB", "New Brunswick"], ["NL", "Newfoundland and Labrador"], ["NT", "Northwest Territories"],
  ["NS", "Nova Scotia"], ["NU", "Nunavut"], ["ON", "Ontario"], ["PE", "Prince Edward Island"], ["QC", "Quebec"], ["SK", "Saskatchewan"], ["YT", "Yukon"],
];
const STATES_AU: [string, string][] = [
  ["ACT", "Australian Capital Territory"], ["NSW", "New South Wales"], ["NT", "Northern Territory"], ["QLD", "Queensland"], ["SA", "South Australia"],
  ["TAS", "Tasmania"], ["VIC", "Victoria"], ["WA", "Western Australia"],
];

const NAME_ROWS: FieldKey[][] = [["firstName", "lastName"], ["company"], ["address1"], ["address2"]];
const REQUIRED: FieldKey[] = ["lastName", "address1", "city"];

export const FORMATS: Readonly<Record<string, AddressFormat>> = {
  US: { key: "US", rows: [...NAME_ROWS, ["city", "province", "postalCode"]], required: [...REQUIRED, "province", "postalCode"], provinceLabel: "State", postalLabel: "ZIP code", postalPattern: "^\\d{5}(?:-\\d{4})?$", provinces: STATES },
  CA: { key: "CA", rows: [...NAME_ROWS, ["city", "province", "postalCode"]], required: [...REQUIRED, "province", "postalCode"], provinceLabel: "Province", postalLabel: "Postal code", postalPattern: "^[A-Za-z]\\d[A-Za-z][ -]?\\d[A-Za-z]\\d$", provinces: PROVINCES_CA },
  GB: { key: "GB", rows: [...NAME_ROWS, ["city"], ["postalCode"]], required: [...REQUIRED, "postalCode"], provinceLabel: "County", postalLabel: "Postcode" },
  AU: { key: "AU", rows: [...NAME_ROWS, ["city", "province", "postalCode"]], required: [...REQUIRED, "province", "postalCode"], provinceLabel: "State/territory", postalLabel: "Postcode", postalPattern: "^\\d{4}$", provinces: STATES_AU },
  // Postal code before the city, and no region: Germany, France, the Netherlands, Spain, Italy and the neighbours that Shopify lays out the same way.
  EU: { key: "EU", rows: [...NAME_ROWS, ["postalCode", "city"]], required: [...REQUIRED, "postalCode"], provinceLabel: "Region", postalLabel: "Postal code" },
  generic: { key: "generic", rows: [...NAME_ROWS, ["city"], ["province", "postalCode"]], required: REQUIRED, provinceLabel: "State/province/region", postalLabel: "Postal code" },
};

const FORMAT_OF: Readonly<Record<string, string>> = {
  US: "US", CA: "CA", GB: "GB", AU: "AU",
  DE: "EU", FR: "EU", NL: "EU", ES: "EU", IT: "EU", BE: "EU", AT: "EU", DK: "EU", SE: "EU", FI: "EU", PT: "EU", PL: "EU", CZ: "EU", CH: "EU", NO: "EU",
};

export const formatKeyOf = (country: string): string => FORMAT_OF[country.toUpperCase()] ?? "generic";
export const addressFormat = (country: string): AddressFormat => FORMATS[formatKeyOf(country)];

/** A province's code or name folded for comparing: no case, no spaces, no accents ("Québec" is "QUEBEC"). */
const foldRegion = (v: string) => v.normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/g, "").toUpperCase();

/**
 * The code of the province or state of `country` that `value` names, by its code ("ON", "CA-ON") or its name ("Ontario"), compared as foldRegion folds
 * them. Null when there is no value, when the country takes its region as free text (no list above), or when the list does not know the value.
 */
export function provinceCodeOf(country: string | null | undefined, value: string | null | undefined): string | null {
  const c = country?.trim().toUpperCase();
  const list = c ? addressFormat(c).provinces : undefined;
  if (!list || !value?.trim()) return null;
  const v = foldRegion(value);
  const bare = v.startsWith(`${c}-`) ? v.slice(c!.length + 1) : v;
  return list.find(([code, name]) => code === bare || foldRegion(name) === bare)?.[0] ?? null;
}

/**
 * Whether two provinces or states of `country` are one: compared by their codes (provinceCodeOf), so a code and a name of one province are the same.
 * A side that gives none, or one that cannot be read, is no difference: a naming difference never counts as another province.
 */
export function sameProvince(country: string | null | undefined, a: string | null | undefined, b: string | null | undefined): boolean {
  const x = provinceCodeOf(country, a);
  const y = provinceCodeOf(country, b);
  return !x || !y || x === y;
}

const regionNames = new Intl.DisplayNames("en", { type: "region" });
export const countryName = (code: string): string => { try { return regionNames.of(code.toUpperCase()) ?? code; } catch { return code; } };

type FieldSettings = Pick<CheckoutSettings, "fullNameRequirement" | "companyField" | "addressLine2Field">;

function formFormat(country: string, settings?: FieldSettings): AddressFormat {
  const format = addressFormat(country);
  if (!settings) return format;
  const required = [...format.required];
  if (settings.fullNameRequirement === "FIRST_AND_LAST") required.push("firstName");
  if (settings.companyField === "REQUIRED") required.push("company");
  if (settings.addressLine2Field === "REQUIRED") required.push("address2");
  const rows = format.rows.map((row) => row.filter((key) =>
    !(key === "company" && settings.companyField === "DONT_INCLUDE") &&
    !(key === "address2" && settings.addressLine2Field === "DONT_INCLUDE"),
  )).filter((row) => row.length > 0);
  return { ...format, required, rows };
}

type Values = Partial<Record<FieldKey | "phone", string | null | undefined>>;

const LABEL = (f: AddressFormat, key: FieldKey): string => ({
  firstName: "First name (optional)", lastName: "Last name", company: "Company (optional)", address1: "Address", address2: "Apartment, suite, etc. (optional)",
  city: "City", province: f.provinceLabel, postalCode: f.postalLabel,
} as Record<FieldKey, string>)[key];

const AUTOCOMPLETE: Record<FieldKey | "phone", string> = {
  firstName: "given-name", lastName: "family-name", company: "organization", address1: "address-line1", address2: "address-line2",
  city: "address-level2", province: "address-level1", postalCode: "postal-code", phone: "tel",
};

function field(f: AddressFormat, key: FieldKey, v: Values, compact: boolean): string {
  const required = f.required.includes(key);
  const label = `<label for="f-${key}">${esc(required ? LABEL(f, key).replace(" (optional)", "") : LABEL(f, key))}</label>`;
  const common = `id="f-${key}" name="${key}" autocomplete="${AUTOCOMPLETE[key]}"${required ? ` required aria-required="true"` : ""}`;
  const error = `<span class="field-error" id="e-${key}" role="alert"></span>`;
  if (key === "province" && f.provinces) {
    const options = f.provinces.map(([code, name]) => `<option value="${esc(code)}"${v.province === code ? " selected" : ""}>${esc(name)}</option>`).join("");
    return `<div class="field field-${key}">${label}<select ${common}><option value=""></option>${options}</select>${error}</div>`;
  }
  const extra = key === "postalCode" && f.postalPattern ? ` data-pattern="${esc(f.postalPattern)}"` : "";
  const inputmode = key === "postalCode" ? ` autocapitalize="characters"` : "";
  return `<div class="field field-${key}">${label}<input type="text" ${common}${extra}${inputmode}${compact ? ` placeholder=" "` : ""} value="${esc(v[key] ?? "")}">${error}</div>`;
}

/** The fields of `country`'s layout, in rows, then the phone (unless `phone` is DONT_INCLUDE). `values` pre-fills them (a cart's delivery address). */
export function deliveryFieldsHtml(country: string, { values = {}, phone = "REQUIRED", settings, compact = false }: {
  values?: Values; phone?: ShippingPhone; settings?: FieldSettings; compact?: boolean;
} = {}): string {
  const f = formFormat(country, settings);
  const rows = f.rows.map((row) => `<div class="row row-${row.length}">${row.map((k) => field(f, k, values, compact)).join("")}</div>`).join("");
  return rows + phoneField(phone, values.phone, compact);
}

export function phoneField(phone: ShippingPhone, value: string | null | undefined, compact: boolean): string {
  if (phone === "DONT_INCLUDE") return "";
  const required = phone === "REQUIRED";
  return `<div class="row row-1"><div class="field field-phone"><label for="f-phone">${required ? "Mobile number" : "Mobile number (optional)"}</label><input type="tel" id="f-phone" name="phone" autocomplete="tel" inputmode="tel"${compact ? ` placeholder=" "` : ""}${required ? ` required aria-required="true"` : ""} value="${esc(value ?? "")}"><span class="field-error" id="e-phone" role="alert"></span></div></div>`;
}

/** What the browser needs to validate a layout: the required fields, as one attribute. */
export const requiredAttr = (country: string, phone: ShippingPhone = "REQUIRED", settings?: FieldSettings): string =>
  [...formFormat(country, settings).required, ...(phone === "REQUIRED" ? ["phone"] : [])].join(" ");
