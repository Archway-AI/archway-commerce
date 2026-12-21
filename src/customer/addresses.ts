// Saved addresses: create, update, delete and the default, in the answers Shopify's Customer Account API gives (a payload with
// `userErrors` and Shopify's error codes). Every change locks the customer row, writes its own outbox event and keeps at most one
// default address, which the database also enforces (cm__customer_addresses_default_ux).
import { isPhone } from "../checkout/consent.ts";
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { customerAddresses, customers } from "../db/schema.ts";
import { gid } from "../format.ts";
import { queueCustomerEvent } from "./events.ts";
import { allocateLegacyId } from "./store.ts";
import { isCountryCode, isProvinceOf } from "./zones.ts";

export type AddressRow = typeof customerAddresses.$inferSelect;

/** The fields of Shopify's CustomerAddressInput. A key that is absent is left as it is on update. */
export type AddressInput = Partial<Record<"address1" | "address2" | "city" | "company" | "countryCode" | "firstName" | "lastName" | "phoneNumber" | "zip" | "zoneCode", string | null>>;

export type UserError = { code: string; field: string[]; message: string };
type AddressValidationOptions = { requireZone: boolean };
export const MAX_ADDRESSES = 50;
const FIELDS = ["address1", "address2", "city", "company", "countryCode", "firstName", "lastName", "phoneNumber", "zip", "zoneCode"] as const;
const MAX_LENGTH = 255;
const ZONE_REQUIRED = new Set(["US", "CA", "AU"]);

const hasTags = (value: string) => /<[^>]*>/.test(value);

/** What is wrong with the merged address, in Shopify's terms. Empty means it can be saved. */
export function validateAddress(a: Record<(typeof FIELDS)[number], string | null>, options?: AddressValidationOptions): UserError[] {
  const errors: UserError[] = [];
  const add = (code: string, field: string, message: string) => errors.push({ code, field: ["address", field], message });
  for (const name of FIELDS) {
    const value = a[name];
    if (value == null) continue;
    if (value.length > MAX_LENGTH) add("TOO_LONG", name, `${name} is too long (maximum is ${MAX_LENGTH} characters)`);
    if (hasTags(value)) add("CONTAINS_HTML_TAGS", name, `${name} cannot contain HTML tags`);
  }
  if (!a.address1?.trim()) add("ADDRESS1_MISSING", "address1", "Address1 can't be blank");
  if (!a.countryCode) add("COUNTRY_CODE_MISSING", "countryCode", "Country can't be blank");
  else if (!isCountryCode(a.countryCode)) add("COUNTRY_CODE_NOT_VALID", "countryCode", "Country is not a valid country code");
  else if (options?.requireZone && ZONE_REQUIRED.has(a.countryCode) && !a.zoneCode?.trim()) add("ZONE_CODE_MISSING", "zoneCode", "Province can't be blank");
  else if (a.zoneCode?.trim() && !isProvinceOf(a.countryCode, a.zoneCode)) add("ZONE_CODE_NOT_VALID", "zoneCode", `Province is not valid for ${a.countryCode}`);
  // The checkout page's phone rule too (at least 7 digits; consent.ts isPhone): a saved address fills a checkout's delivery phone (lesson 29).
  if (a.phoneNumber && (!/^\+?[0-9][0-9 ()\-.]{5,19}$/.test(a.phoneNumber) || !isPhone(a.phoneNumber.trim()))) add("PHONE_NUMBER_NOT_VALID", "phoneNumber", "Phone is invalid");
  return errors;
}

const blank = (value: string | null | undefined): string | null => (value == null || value.trim() === "" ? null : value.trim());

const rowFields = (row: AddressRow): Record<(typeof FIELDS)[number], string | null> => ({
  address1: row.address1, address2: row.address2, city: row.city, company: row.company, countryCode: row.countryCode, firstName: row.firstName,
  lastName: row.lastName, phoneNumber: row.phone, zip: row.zip, zoneCode: row.zoneCode,
});

const sameAddress = (a: Record<string, string | null>, b: Record<string, string | null>) => FIELDS.every((f) => (a[f] ?? null) === (b[f] ?? null));

const toColumns = (f: Record<(typeof FIELDS)[number], string | null>) => ({
  address1: f.address1 ?? "", address2: f.address2, city: f.city, company: f.company, countryCode: f.countryCode ?? "", firstName: f.firstName,
  lastName: f.lastName, phone: f.phoneNumber, zip: f.zip, zoneCode: f.zoneCode,
});

const addressPayload = (row: AddressRow, customerLegacyId: bigint) => ({
  id: Number(row.legacyId), admin_graphql_api_id: gid("CustomerAddress", row.legacyId), customer_id: Number(customerLegacyId), default: row.isDefault,
  first_name: row.firstName, last_name: row.lastName, company: row.company, address1: row.address1, address2: row.address2, city: row.city,
  province_code: row.zoneCode, country_code: row.countryCode, zip: row.zip, phone: row.phone,
});

export async function listAddresses(db: Db | Tx, orgId: string, customerId: string): Promise<AddressRow[]> {
  return db.select().from(customerAddresses).where(and(eq(customerAddresses.orgId, orgId), eq(customerAddresses.customerId, customerId)))
    .orderBy(asc(customerAddresses.createdAt), asc(customerAddresses.legacyId));
}

const notFound: UserError[] = [{ code: "ADDRESS_ID_DOES_NOT_EXIST", field: ["addressId"], message: "Address does not exist" }];

async function lockCustomer(tx: Tx, orgId: string, customerId: string) {
  const [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId))).for("update");
  return customer;
}

async function touchCustomer(tx: Tx, orgId: string, customerId: string, now: Date) {
  await tx.update(customers).set({ updatedAt: now, version: sql`${customers.version} + 1` }).where(and(eq(customers.orgId, orgId), eq(customers.id, customerId)));
}

export type AddressResult = { address?: AddressRow; deletedId?: bigint; errors: UserError[] };

export const createAddress = (db: Db, orgId: string, customerId: string, input: AddressInput, makeDefault: boolean, now: Date, options?: AddressValidationOptions): Promise<AddressResult> =>
  withTx(db, (tx) => createAddressIn(tx, orgId, customerId, input, makeDefault, now, options), { orgId });

/** createAddress inside the caller's transaction (the importer's customer actions use it). */
export async function createAddressIn(tx: Tx, orgId: string, customerId: string, input: AddressInput, makeDefault: boolean, now: Date, options?: AddressValidationOptions): Promise<AddressResult> {
  {
    const customer = await lockCustomer(tx, orgId, customerId);
    if (!customer || customer.redactedAt) return { errors: [{ code: "INVALID", field: [], message: "Customer does not exist" }] };
    const merged = Object.fromEntries(FIELDS.map((f) => [f, blank(input[f])])) as Record<(typeof FIELDS)[number], string | null>;
    const errors = validateAddress(merged, options);
    if (errors.length) return { errors };
    const existing = await listAddresses(tx, orgId, customerId);
    if (existing.length >= MAX_ADDRESSES) return { errors: [{ code: "INVALID", field: ["address"], message: `You can save at most ${MAX_ADDRESSES} addresses` }] };
    if (existing.some((row) => sameAddress(rowFields(row), merged))) return { errors: [{ code: "CUSTOMER_ADDRESS_ALREADY_EXISTS", field: ["address"], message: "Address already exists" }] };
    const isDefault = makeDefault || existing.length === 0;
    if (isDefault) await tx.update(customerAddresses).set({ isDefault: false }).where(and(eq(customerAddresses.orgId, orgId), eq(customerAddresses.customerId, customerId), eq(customerAddresses.isDefault, true)));
    const [row] = await tx.insert(customerAddresses).values({
      orgId, id: randomUUIDv7(), legacyId: await allocateLegacyId(tx, orgId), customerId, ...toColumns(merged), isDefault, createdAt: now, updatedAt: now,
    }).returning();
    await touchCustomer(tx, orgId, customerId, now);
    await queueCustomerEvent(tx, orgId, "customer_addresses/create", addressPayload(row, customer.legacyId));
    return { address: row, errors: [] };
  }
}

export const updateAddress = (db: Db, orgId: string, customerId: string, legacyId: bigint, input: AddressInput | null, makeDefault: boolean | null, now: Date, options?: AddressValidationOptions): Promise<AddressResult> =>
  withTx(db, (tx) => updateAddressIn(tx, orgId, customerId, legacyId, input, makeDefault, now, options), { orgId });

/** updateAddress inside the caller's transaction (the governed customer actions use it). */
export async function updateAddressIn(tx: Tx, orgId: string, customerId: string, legacyId: bigint, input: AddressInput | null, makeDefault: boolean | null, now: Date, options?: AddressValidationOptions): Promise<AddressResult> {
  {
    const customer = await lockCustomer(tx, orgId, customerId);
    if (!customer) return { errors: notFound };
    const [row] = await tx.select().from(customerAddresses)
      .where(and(eq(customerAddresses.orgId, orgId), eq(customerAddresses.customerId, customerId), eq(customerAddresses.legacyId, legacyId))).for("update");
    if (!row) return { errors: notFound };
    const merged = rowFields(row);
    for (const f of FIELDS) if (input && f in input) merged[f] = blank(input[f]);
    const errors = validateAddress(merged, options);
    // Shopify refuses to un-default the default address: another address has to take the place.
    if (makeDefault === false && row.isDefault) errors.push({ code: "DEMOTING_CUSTOMER_DEFAULT_ADDRESS_NOT_ALLOWED", field: ["defaultAddress"], message: "Cannot demote the default address" });
    if (errors.length) return { errors };
    const others = (await listAddresses(tx, orgId, customerId)).filter((o) => o.id !== row.id);
    if (others.some((o) => sameAddress(rowFields(o), merged))) return { errors: [{ code: "CUSTOMER_ADDRESS_ALREADY_EXISTS", field: ["address"], message: "Address already exists" }] };
    const isDefault = row.isDefault || makeDefault === true;
    if (isDefault && !row.isDefault) await tx.update(customerAddresses).set({ isDefault: false }).where(and(eq(customerAddresses.orgId, orgId), eq(customerAddresses.customerId, customerId), eq(customerAddresses.isDefault, true)));
    const [updated] = await tx.update(customerAddresses).set({ ...toColumns(merged), isDefault, updatedAt: now, version: sql`${customerAddresses.version} + 1` })
      .where(and(eq(customerAddresses.orgId, orgId), eq(customerAddresses.id, row.id))).returning();
    await touchCustomer(tx, orgId, customerId, now);
    await queueCustomerEvent(tx, orgId, "customer_addresses/update", addressPayload(updated, customer.legacyId));
    return { address: updated, errors: [] };
  }
}

export const deleteAddress = (db: Db, orgId: string, customerId: string, legacyId: bigint, now: Date): Promise<AddressResult> =>
  withTx(db, (tx) => deleteAddressIn(tx, orgId, customerId, legacyId, now), { orgId });

/** deleteAddress inside the caller's transaction (the governed customer actions use it). */
export async function deleteAddressIn(tx: Tx, orgId: string, customerId: string, legacyId: bigint, now: Date): Promise<AddressResult> {
  {
    const customer = await lockCustomer(tx, orgId, customerId);
    if (!customer) return { errors: notFound };
    const [row] = await tx.select().from(customerAddresses)
      .where(and(eq(customerAddresses.orgId, orgId), eq(customerAddresses.customerId, customerId), eq(customerAddresses.legacyId, legacyId))).for("update");
    if (!row) return { errors: notFound };
    if (row.isDefault) return { errors: [{ code: "DELETING_CUSTOMER_DEFAULT_ADDRESS_NOT_ALLOWED", field: ["addressId"], message: "Cannot delete the default address" }] };
    await tx.delete(customerAddresses).where(and(eq(customerAddresses.orgId, orgId), eq(customerAddresses.id, row.id)));
    await touchCustomer(tx, orgId, customerId, now);
    await queueCustomerEvent(tx, orgId, "customer_addresses/delete", addressPayload(row, customer.legacyId));
    return { deletedId: row.legacyId, errors: [] };
  }
}

/** An address as the admin API shows it (Shopify's MailingAddress names; `id` is Archway's, `legacyResourceId` Shopify's numeric id). */
export const addressView = (a: AddressRow) => ({
  id: a.id, legacyResourceId: String(a.legacyId), firstName: a.firstName, lastName: a.lastName, company: a.company, address1: a.address1, address2: a.address2,
  city: a.city, provinceCode: a.zoneCode, countryCode: a.countryCode, zip: a.zip, phone: a.phone, isDefault: a.isDefault,
});
