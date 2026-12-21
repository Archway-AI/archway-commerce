// The one shape an order keeps its addresses in: Shopify's MailingAddress. Every writer builds it here (checkout from Stripe's nested address, a draft
// order or an import from Shopify's input), so every reader (admin, REST, Admin GraphQL, webhooks, MCP, the customer's pages, emails) reads the same
// keys. db/0519 moved the orders that were stored in Stripe's shape.
import { assertKnownKeys, WriteError } from "../admin/input.ts";

export type MailingAddress = {
  /** First and last name as one string. */
  name: string | null;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  address1: string | null;
  address2: string | null;
  city: string | null;
  /** The region's name, when the source gave a name. Stripe gives a code for most countries, which is `provinceCode`. */
  province: string | null;
  provinceCode: string | null;
  zip: string | null;
  /** The country's name; `countryCode` is its two-letter ISO code. */
  country: string | null;
  countryCode: string | null;
  phone: string | null;
};

export const ADDRESS_KEYS = ["name", "firstName", "lastName", "company", "address1", "address2", "city", "province", "provinceCode", "zip", "country", "countryCode", "phone"] as const;

let regionNames: Intl.DisplayNames | undefined;
/**
 * The English name of a country code; the code itself (upper case) when there is no name for it. Intl names an unassigned code "Unknown Region" ("ZZ"), which is
 * no name: db/0519 has none for it either and keeps the code (its table is Intl's names without that one; address-migration.test.ts compares them).
 */
export function countryName(code: string | null | undefined): string | null {
  if (!code) return null;
  const upper = code.toUpperCase();
  if (!TWO_LETTERS.test(upper)) return upper; // a code of another length (a stored "CAN", a UN number) has no name here, as in db/0519
  try {
    const name = (regionNames ??= new Intl.DisplayNames("en", { type: "region" })).of(upper);
    return name && name !== "Unknown Region" && name !== upper ? name : upper;
  } catch { return upper; }
}

/** Text, trimmed. A number a client sent where text belongs (a zip, a phone) is its digits as text; anything else is nothing. */
const text = (value: unknown): string | null => (typeof value === "number" && Number.isFinite(value) ? String(value) : typeof value === "string" && value.trim() ? value.trim() : null);
const TWO_LETTERS = /^[A-Za-z]{2}$/;
/** Stripe's `state` is a code ("ON", "CA") for most countries and free text elsewhere. A code is three letters or digits at most. */
const CODE_LIKE = /^[A-Za-z0-9]{1,3}$/;

/** The fields a source may name. Anything is optional; a number is read as its text. */
export type Parts = {
  name?: string | null; firstName?: string | null; lastName?: string | null; company?: string | null; address1?: string | null; address2?: string | null; city?: string | null;
  province?: string | null; provinceCode?: string | null; zip?: string | null; country?: string | null; countryCode?: string | null; phone?: string | null;
};

/**
 * The one rule for what an address is: an object that holds at least one value is an address, with all thirteen keys (null where unknown); one that holds
 * none is no address. db/0519 applies the same rule to stored rows, and its test compares the two. The country's name is the one the source gave, else the
 * English name of its code. A two-letter `country` with no `countryCode` is the code.
 */
export function mailingAddress(p: Parts | null | undefined): MailingAddress | null {
  if (!p) return null;
  const given = { first: text(p.firstName), last: text(p.lastName) };
  const name = text(p.name)?.replace(/\s+/g, " ") ?? ([given.first, given.last].filter(Boolean).join(" ") || null);
  const [first, ...rest] = name ? name.split(" ") : [];
  const countryText = text(p.country);
  const countryCode = (text(p.countryCode) ?? (countryText !== null && TWO_LETTERS.test(countryText) ? countryText : null))?.toUpperCase() ?? null;
  const address: MailingAddress = {
    name, firstName: given.first ?? first ?? null, lastName: given.last ?? (rest.join(" ") || null), company: text(p.company), address1: text(p.address1), address2: text(p.address2),
    city: text(p.city), province: text(p.province), provinceCode: text(p.provinceCode)?.toUpperCase() ?? null, zip: text(p.zip),
    country: countryText !== null && countryText.toUpperCase() !== countryCode ? countryText : countryName(countryCode), countryCode, phone: text(p.phone),
  };
  return ADDRESS_KEYS.some((key) => address[key] !== null) ? address : null;
}

/** What Stripe collected: `{ name, phone?, address: { line1, line2, city, state, postal_code, country } }`. */
export type StripeAddressDetails = {
  name?: string | null; phone?: string | null;
  address?: { line1?: string | null; line2?: string | null; city?: string | null; state?: string | null; postal_code?: string | null; country?: string | null } | null;
};

/** Stripe's address as Shopify's. Null when it holds no address. */
export function mailingAddressFromStripe(details: StripeAddressDetails | null | undefined): MailingAddress | null {
  if (!details) return null;
  const a = details.address ?? {};
  const state = text(a.state);
  const code = state !== null && CODE_LIKE.test(state);
  return mailingAddress({
    name: details.name, phone: details.phone, address1: a.line1, address2: a.line2, city: a.city, zip: a.postal_code, countryCode: a.country,
    provinceCode: code ? state : null, province: state !== null && !code ? state : null,
  });
}

/** The names an address is given under, and the field each one is. Shopify's input names are the fields; the rest are the names other systems use. */
const INPUT_NAMES: Record<string, keyof Parts | "address3" | "state"> = {
  ...Object.fromEntries(ADDRESS_KEYS.map((key) => [key, key])),
  line1: "address1", line2: "address2", address3: "address3", postcode: "zip", postalCode: "zip", region: "province", state: "state", zoneCode: "provinceCode", countryCodeV2: "countryCode",
};
/**
 * What an address output carries (an `id`, Shopify's `legacyResourceId` and `isDefault`, a position, the country's name as `country_name`) and no write sets, in
 * the camel case a snake_case spelling is read as. A write that echoes a stored address holds them; they are ignored, so reading an address and writing it back works.
 */
const READ_ONLY = new Set(["id", "legacyResourceId", "isDefault", "latitude", "longitude", "countryName"]);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * An address a person or an app gave, in Shopify's MailingAddressInput names (a stored address has the same names). REST's snake_case spellings, Shopify's GraphQL
 * names and the common foreign ones (`postcode`, `postal_code` for `zip`; `region`, `state` for the province; `line1`, `line2`; `address3`, which joins `address2`
 * after ", ") are read as the same fields. A value is kept or the request is refused: a name no address has, a flag or a list where text belongs, and two different
 * values for one field fail with a 400 that names the fields and never the values. The keys an address output carries (READ_ONLY) are ignored, and a country code
 * of any length is kept as it is, so what was read from storage can be written back (db/0519 keeps a stored code of another length). Null when it holds no value.
 */
export function mailingAddressFromInput(value: unknown, field: string): MailingAddress | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new WriteError(400, `${field} must be an object`);
  const parts: Record<string, string> = {};
  const given: Record<string, string> = {}; // the name each field was first given under
  let address3: string | null = null;

  const { address, ...flat } = value as Record<string, unknown>;
  const entries = Object.entries(flat).map(([key, raw]) => ({ key, raw, path: key }));
  if (address != null) {
    if (typeof address !== "object" || Array.isArray(address)) throw new WriteError(400, `${field}.address must be an object`);
    const nested = address as Record<string, unknown>;
    assertKnownKeys(nested, ["line1", "line2", "city", "state", "postal_code", "country"], `${field}.address`);
    entries.push(...Object.entries(nested).map(([key, raw]) => ({ key, raw, path: `address.${key}` })));
  }
  for (const { key: inputName, raw, path: name } of entries) {
    if (raw === null || raw === undefined || (typeof raw === "string" && !raw.trim())) continue;
    const key = inputName.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    if (READ_ONLY.has(key)) continue;
    const target = INPUT_NAMES[key];
    if (!target) {
      assertKnownKeys({ [name]: raw }, [], field);
      continue;
    }
    const v = typeof raw === "string" || typeof raw === "number" ? text(raw) : undefined;
    if (v === undefined) throw new WriteError(400, `${field}.${name} must be text`);
    if (v === null) continue;
    if (target === "address3") { address3 = v; continue; }
    // `state` is a code ("ON") for most countries and free text elsewhere; a two-letter `country` is the country's code.
    const into = target === "state" ? (CODE_LIKE.test(v) ? "provinceCode" : "province") : target === "country" && TWO_LETTERS.test(v) ? "countryCode" : target;
    if (parts[into] !== undefined && !same(parts[into], v)) throw new WriteError(400, `${field}.${name} and ${field}.${given[into]} both give ${into}`);
    parts[into] ??= v;
    given[into] ??= name;
  }
  if (address3 !== null) parts.address2 = parts.address2 === undefined ? address3 : `${parts.address2}, ${address3}`;
  return mailingAddress(parts as Parts);
}

/** The address as lines a person reads: name, company, street, "City, REGION ZIP", country. `country: "code"` writes the two-letter code. */
export function addressLines(a: MailingAddress | null | undefined, opts: { company?: boolean; country?: "name" | "code" } = {}): string[] {
  if (!a) return [];
  const region = [a.provinceCode ?? a.province, a.zip].filter(Boolean).join(" ");
  const cityLine = [a.city, region].filter(Boolean).join(", ");
  const country = opts.country === "code" ? a.countryCode : a.country ?? countryName(a.countryCode);
  return [a.name, opts.company ? a.company : null, a.address1, a.address2, cityLine, country].filter((v): v is string => typeof v === "string" && v !== "");

}
