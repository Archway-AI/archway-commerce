// ADMINFIX2: the address shapes a draft order was given before the MailingAddress constructor, and the check that none of their values was lost. Test data and
// a test helper; production code does not import it. `address-base-drafts.json` holds what the route on m1/v1 (the code before ADMINFIX1) stored for each shape
// below; `scripts/address-base-drafts.ts` makes that file again from a checkout of m1/v1.

export type Shape = { id: string; input: Record<string, unknown> };

/** The four shapes the first 0519 lost: a draft route that stored any object as it came, and a constructor and a migration that kept only some of it. */
export const LOSSY: Shape[] = [
  { id: "zip, province code and phone only", input: { zip: "M5V 1A1", provinceCode: "ON", phone: "+14165550100" } },
  { id: "country name, province name and zip, no code", input: { country: "Canada", province: "Ontario", zip: "M5V 1A1" } },
  { id: "numbers where text belongs", input: { address1: "1 Main St", city: "Toronto", countryCode: "CA", zip: 12345, phone: 4165550100 } },
  { id: "foreign key names: postcode, region, address3", input: { address1: "1 Main St", address2: "Apt 2", address3: "Floor 3", city: "Toronto", postcode: "M5V 1A1", region: "Ontario", countryCode: "CA" } },
];

/** Ordinary shapes. Most of them the first 0519 kept; "country name and code that differ in spelling" it did not (it wrote its own name for the country). The flat ones go through today's constructor too; the Stripe ones only through the migration. */
export const NORMAL_FLAT: Shape[] = [
  { id: "full, Shopify input names", input: { firstName: "Grace", lastName: "Hopper", company: "Navy", address1: "9 Pier Rd", address2: "Unit 2", city: "Halifax", provinceCode: "NS", zip: "B3H 1A1", countryCode: "ca", phone: "+19025550100" } },
  { id: "full, REST snake_case names", input: { first_name: "Grace", last_name: "Hopper", address1: "9 Pier Rd", city: "Halifax", province_code: "NS", country_code: "CA", zip: "B3H 1A1", phone: " +19025550100 " } },
  { id: "name with odd spacing", input: { name: "  Linus   Torvalds ", address1: "1 Penguin Way", address2: "", countryCode: "FI" } },
  { id: "street, city and country code", input: { address1: "4 Quay", city: "Cork", countryCode: "IE" } },
  { id: "company and province name", input: { company: "Acme", address1: "5 Dock St", city: "Cork", countryCode: "IE", province: "Munster" } },
  { id: "lower-case province code", input: { address1: "2 Elm St", city: "Halifax", provinceCode: "ns", countryCode: "CA" } },
  { id: "explicit nulls", input: { address1: "3 Oak Ave", address2: null, city: null, company: null, countryCode: "US", provinceCode: "CA", zip: "90028" } },
  { id: "first and last name only", input: { firstName: "Ada", lastName: "Lovelace" } },
  { id: "name only", input: { name: "Only A Name" } },
  { id: "country name and code that differ in spelling", input: { address1: "6 Main St", city: "Austin", countryCode: "US", country: "United States of America", provinceCode: "TX", zip: "78701" } },
  { id: "GraphQL names: countryCodeV2 and zoneCode", input: { address1: "7 Rue Cler", city: "Paris", countryCodeV2: "FR", zoneCode: "75", zip: "75007" } },
  { id: "non-ASCII text", input: { name: "José Ñandú", address1: "Rua São João 5", city: "São Paulo", countryCode: "BR", provinceCode: "SP", zip: "01001-000" } },
];

export const NORMAL_STRIPE: Shape[] = [
  { id: "Stripe nested, state code", input: { name: "Ada Lovelace", address: { line1: "1 Main St", line2: "Apt 2", city: "Toronto", state: "ON", postal_code: "M5V 1A1", country: "CA" } } },
  { id: "Stripe nested, state name", input: { name: "Max Mustermann", address: { line1: "Hauptstr. 5", city: "Munich", state: "Bavaria", postal_code: "80331", country: "DE" } } },
  { id: "Stripe nested, spaced name, lower-case country, phone", input: { name: "  Ada \t Augusta   King Lovelace ", phone: "+442071234567", address: { line1: "2 High St", city: "London", country: "gb", postal_code: "EC1A 1BB" } } },
];

export const NORMAL: Shape[] = [...NORMAL_FLAT, ...NORMAL_STRIPE];

/** The words of a value, as the comparison reads them: text trimmed, runs of space as one, lower case. */
const word = (v: string | number | boolean): string => String(v).trim().replace(/\s+/g, " ").toLowerCase();

/** Every non-empty scalar a JSON value holds, at any depth, as `word`s. */
export function leaves(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  if (typeof value === "string") return word(value) ? [word(value)] : [];
  if (typeof value === "number" || typeof value === "boolean") return [word(value)];
  if (Array.isArray(value)) return value.flatMap(leaves);
  return Object.values(value as Record<string, unknown>).flatMap(leaves);
}

/** The leaves of `old` that `kept` does not hold. A leaf is held when it is one of `kept`'s leaves or a whole ", "-separated run inside one (address3 joins address2). */
export function lostLeaves(old: unknown, kept: unknown): string[] {
  const held = leaves(kept);
  return leaves(old).filter((leaf) => !held.some((h) => h === leaf || `, ${h}, `.includes(`, ${leaf}, `)));
}
