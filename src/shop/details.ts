// Store details a merchant can change after setup:
// - GAP (/shop/details, cm.shop.details_update): contact email, money format, order number prefix/suffix, staff notification addresses, address.
// - OPS (/shop, cm.shop.update): Shopify Shop fields (name, email, ianaTimezone, address).
import { eq } from "drizzle-orm";
import { randomUUIDv7 } from "node:crypto";
import type { Hono } from "hono";
import { requireVersion } from "../admin/catalog.ts";
import { UserError, WriteError, object } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { outbox, shops } from "../db/schema.ts";
import type { Params } from "../governance/port.ts";
import type { Executors } from "../governance/run.ts";
import { keyedDigest } from "./secrets.ts";

export const detailFields = {
  name: shops.name, contactEmail: shops.contactEmail, address: shops.address, moneyFormat: shops.moneyFormat,
  orderNumberFormatPrefix: shops.orderNumberFormatPrefix, orderNumberFormatSuffix: shops.orderNumberFormatSuffix,
  staffNotificationAddresses: shops.staffNotificationAddresses, version: shops.detailsVersion,
};

/**
 * A hash of the staff notification list as stored, in its order. The list has its own guard, separate from `version`: a recipient add must not make an
 * open General form stale (both used to hang on `version`), and a General save must not make an open recipient list stale. A caller hands the digest
 * it read back as `expectedDigest`. The same list in the same shop always has the same digest.
 *
 * The digest is shown to an agent that may not read the list, so it is keyed (HMAC under the server's key, and the shop): a bare hash of the list would
 * let that agent hash a guessed address and compare, and so confirm who is on a list it may not read (VSETCUT2).
 */
export const recipientsDigest = (orgId: string, list: readonly string[]): string => keyedDigest(orgId, "staff-recipients", list);

/** A row of the details as GET and PATCH /shop/details answer with it: the columns, and the digest of the recipient list. */
export const withRecipientsDigest = <T extends { staffNotificationAddresses: string[] }>(orgId: string, shop: T) => ({ ...shop, staffNotificationDigest: recipientsDigest(orgId, shop.staffNotificationAddresses) });

export async function readDetails(db: Queryable, orgId: string) {
  const [shop] = await db.select(detailFields).from(shops).where(eq(shops.orgId, orgId));
  if (!shop) throw new UserError(404, "Shop not found");
  return { shop: withRecipientsDigest(orgId, shop) };
}

function stringValue(value: unknown, field: string, max: number, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && !value.trim()) || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new UserError(400, `Invalid ${field}`, { field });
  }
  return value.trim();
}

function emailAddress(value: unknown, field: string): string {
  const address = stringValue(value, field, 254);
  if (!/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(address)) throw new UserError(400, "Enter one email address", { field });
  return address;
}

const addressFields = new Set(["address1", "address2", "city", "provinceCode", "countryCode", "zip", "phone", "company", "firstName", "lastName"]);

function mailingAddress(value: unknown): Record<string, string> | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UserError(400, "address must be an object", { field: "address" });
  const entries = Object.entries(value).map(([key, raw]) => {
    if (!addressFields.has(key)) throw new UserError(400, "Unknown address field", { field: ["address", key] });
    const text = stringValue(raw, "address." + key, 255, true);
    if (key === "countryCode" && !/^[A-Z]{2}$/.test(text)) throw new UserError(400, "Use a two-letter country code", { field: ["address", key] });
    return [key, text] as const;
  });
  return Object.fromEntries(entries);
}

/** The version the caller read (`version` in GET /shop/details), or undefined when the caller sent none. Not a shop detail: it is never part of the patch. */
export function detailsVersion(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 2_147_483_647) throw new UserError(400, "expectedVersion must be the version you read", { field: "expectedVersion" });
  return value;
}

/** The digest of the recipient list the caller read (`staffNotificationDigest` in GET /shop/details), or undefined when the caller sent none. Not a shop detail. */
export function detailsDigest(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new UserError(400, "expectedDigest must be the staffNotificationDigest you read", { field: "expectedDigest" });
  return value;
}

/**
 * A write that carries the recipient list must carry the digest of the list it read. The version cannot guard it: a recipient-only write leaves `version`
 * where it was, so two writers that read the same version both pass it and the second erases the first one's add. A caller that has no digest to send
 * has not read the list, so it has no business replacing it whole. Checked where the request is planned (a 400 before anything is held) and again where
 * it runs, so a request that was held, or made some other way, ends failed instead of overwriting.
 */
export function requireRecipientDigest(patch: { staffNotificationAddresses?: unknown }, digest: string | undefined): void {
  if (patch.staffNotificationAddresses !== undefined && digest === undefined) {
    throw new UserError(400, "A write that carries staffNotificationAddresses must carry expectedDigest, the staffNotificationDigest GET /shop/details answered with. expectedVersion does not guard the recipient list", { field: "expectedDigest" });
  }
}

export function detailsInput(body: Record<string, unknown>) {
  type Patch = Partial<Pick<typeof shops.$inferInsert, Exclude<keyof typeof detailFields, "version">>>;
  const patch: Patch = {};
  for (const [key, value] of Object.entries(body)) {
    switch (key) {
      case "name": patch.name = stringValue(value, key, 255); break;
      case "contactEmail": patch.contactEmail = value === null ? null : emailAddress(value, key); break;
      case "address": patch.address = mailingAddress(value); break;
      case "orderNumberFormatPrefix":
      case "orderNumberFormatSuffix": patch[key] = stringValue(value, key, 32, true); break;
      case "moneyFormat": {
        const format = stringValue(value, key, 80);
        if (!MONEY_FORMAT.test(format)) {
          throw new UserError(400, "moneyFormat must contain one amount placeholder", { field: key });
        }
        patch.moneyFormat = format;
        break;
      }
      case "staffNotificationAddresses": {
        if (!Array.isArray(value) || value.length > 100) throw new UserError(400, "Supply up to 100 addresses", { field: key });
        patch.staffNotificationAddresses = [...new Set(value.map((v, i) => emailAddress(v, `${key}.${i}`).toLowerCase()))];
        break;
      }
      case "expectedVersion": detailsVersion(value); break;
      case "expectedDigest": detailsDigest(value); break;
      default: throw new UserError(400, "Unknown shop detail", { field: key });
    }
  }
  if (!Object.keys(patch).length) throw new UserError(400, "Supply at least one shop detail");
  return patch;
}

const ADDRESS_FIELDS = ["address1", "address2", "city", "provinceCode", "countryCode", "zip", "phone", "company"] as const;
/** The body of PATCH /shop, in the order a change is reported. Shopify has no shopUpdate mutation: the names are those of its Shop object. */
const FIELDS = ["name", "email", "contactEmail", "ianaTimezone", "address", "unitSystem", "weightUnit", "currencyFormats", "orderNumberFormatPrefix", "orderNumberFormatSuffix"] as const;
export const UNIT_SYSTEMS = ["IMPERIAL_SYSTEM", "METRIC_SYSTEM"] as const;
export const WEIGHT_UNITS = ["GRAMS", "KILOGRAMS", "OUNCES", "POUNDS"] as const;
/** Shop.currencyFormats: the four formats a price is shown in. The money format has a column of its own; the other three are null until a merchant sets them. */
export const FORMAT_KEYS = ["moneyFormat", "moneyWithCurrencyFormat", "moneyInEmailsFormat", "moneyWithCurrencyInEmailsFormat"] as const;
export type Address = Partial<Record<(typeof ADDRESS_FIELDS)[number], string>>;
export type CurrencyFormats = Partial<Record<(typeof FORMAT_KEYS)[number], string | null>>;
export type ShopDetailsInput = {
  name?: string; email?: string; contactEmail?: string | null; ianaTimezone?: string; address?: Address | null;
  unitSystem?: (typeof UNIT_SYSTEMS)[number]; weightUnit?: (typeof WEIGHT_UNITS)[number]; currencyFormats?: CurrencyFormats;
  orderNumberFormatPrefix?: string; orderNumberFormatSuffix?: string;
  /** The version the caller read. Not a shop detail: when it is behind, the write is refused with a 409. */
  expectedVersion?: number;
};

const invalid = (field: string[], message: string) => new UserError(400, message, { field, code: "INVALID" });

function text(value: unknown, field: string[], max: number): string {
  if (typeof value !== "string" || value.includes("\0")) throw invalid(field, `${field.join(".")} must be text`);
  const trimmed = value.trim();
  if (!trimmed) throw invalid(field, `${field.join(".")} must not be empty`);
  if (trimmed.length > max) throw invalid(field, `${field.join(".")} is too long`);
  return trimmed;
}

/** Text that may be empty (an order number prefix or suffix): it keeps its spaces, as Shopify's does. */
function affix(value: unknown, field: string): string {
  if (typeof value !== "string" || value.length > 32 || /[\u0000-\u001f\u007f]/u.test(value)) throw invalid([field], `${field} must be text of up to 32 characters`);
  return value;
}

function emailText(value: unknown, field: string): string {
  const email = text(value, [field], 254);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid([field], `${field} must be an email address`);
  return email;
}

const MONEY_FORMAT = /^[^{}<>]*\{\{\s*amount(?:_no_decimals)?(?:_with_(?:comma|space|apostrophe|period)_separator)?\s*\}\}[^{}<>]*$/;

/** Reads a request body and refuses what it does not know: a misspelt field must not be dropped quietly. */
export function shopDetailsInput(body: Record<string, unknown>): ShopDetailsInput {
  const known = [...FIELDS, "expectedVersion"] as readonly string[];
  const unknown = Object.keys(body).filter((k) => !known.includes(k));
  if (unknown.length) throw invalid([unknown[0]], `${unknown[0]} is not a store detail that can be changed (${FIELDS.join(", ")})`);
  const out: ShopDetailsInput = {};
  if (body.expectedVersion !== undefined) {
    if (!Number.isInteger(body.expectedVersion) || (body.expectedVersion as number) < 1 || (body.expectedVersion as number) > 2_147_483_647) throw invalid(["expectedVersion"], "expectedVersion must be the version you read");
    out.expectedVersion = body.expectedVersion as number;
  }
  if (body.name !== undefined) out.name = text(body.name, ["name"], 255);
  if (body.email !== undefined) out.email = emailText(body.email, "email");
  if (body.contactEmail !== undefined) out.contactEmail = body.contactEmail === null ? null : emailText(body.contactEmail, "contactEmail");
  if (body.ianaTimezone !== undefined) {
    out.ianaTimezone = text(body.ianaTimezone, ["ianaTimezone"], 64);
    try { new Intl.DateTimeFormat("en", { timeZone: out.ianaTimezone }); } catch { throw invalid(["ianaTimezone"], "ianaTimezone must be an IANA time zone such as America/Toronto"); }
  }
  if (body.address !== undefined) {
    if (body.address === null) out.address = null;
    else {
      const a = object(body.address, "address");
      const extra = Object.keys(a).find((k) => !(ADDRESS_FIELDS as readonly string[]).includes(k));
      if (extra) throw invalid(["address", extra], `address.${extra} is not an address field (${ADDRESS_FIELDS.join(", ")})`);
      const address: Address = {};
      for (const key of ADDRESS_FIELDS) if (a[key] !== undefined) address[key] = text(a[key], ["address", key], key === "address1" || key === "address2" ? 255 : 100);
      if (address.countryCode !== undefined) {
        address.countryCode = address.countryCode.toUpperCase();
        if (!/^[A-Z]{2}$/.test(address.countryCode)) throw invalid(["address", "countryCode"], "address.countryCode must be a two-letter country code");
      }
      out.address = address;
    }
  }
  if (body.unitSystem !== undefined) {
    if (!(UNIT_SYSTEMS as readonly unknown[]).includes(body.unitSystem)) throw invalid(["unitSystem"], `unitSystem must be one of ${UNIT_SYSTEMS.join(", ")}`);
    out.unitSystem = body.unitSystem as ShopDetailsInput["unitSystem"];
  }
  if (body.weightUnit !== undefined) {
    if (!(WEIGHT_UNITS as readonly unknown[]).includes(body.weightUnit)) throw invalid(["weightUnit"], `weightUnit must be one of ${WEIGHT_UNITS.join(", ")}`);
    out.weightUnit = body.weightUnit as ShopDetailsInput["weightUnit"];
  }
  if (body.currencyFormats !== undefined) {
    const f = object(body.currencyFormats, "currencyFormats");
    const extra = Object.keys(f).find((k) => !(FORMAT_KEYS as readonly string[]).includes(k));
    if (extra) throw invalid(["currencyFormats", extra], `currencyFormats.${extra} is not a currency format (${FORMAT_KEYS.join(", ")})`);
    const formats: CurrencyFormats = {};
    for (const key of FORMAT_KEYS) {
      if (f[key] === undefined) continue;
      if (f[key] === null && key !== "moneyFormat") { formats[key] = null; continue; }
      const value = typeof f[key] === "string" ? (f[key] as string) : "";
      if (value.length > 80 || !MONEY_FORMAT.test(value)) throw invalid(["currencyFormats", key], `currencyFormats.${key} must contain one amount placeholder such as {{amount}}`);
      formats[key] = value;
    }
    out.currencyFormats = formats;
  }
  if (body.orderNumberFormatPrefix !== undefined) out.orderNumberFormatPrefix = affix(body.orderNumberFormatPrefix, "orderNumberFormatPrefix");
  if (body.orderNumberFormatSuffix !== undefined) out.orderNumberFormatSuffix = affix(body.orderNumberFormatSuffix, "orderNumberFormatSuffix");
  if (!FIELDS.some((f) => out[f] !== undefined)) throw new WriteError(400, `Nothing to change: give ${FIELDS.join(", ")}`);
  return out;
}

type ShopRow = typeof shops.$inferSelect;
export const view = (row: ShopRow) => {
  const withCurrency = row.moneyWithCurrencyFormat ?? `${row.moneyFormat} ${row.currency}`;
  return {
    name: row.name, email: row.email, contactEmail: row.contactEmail, ianaTimezone: row.ianaTimezone, address: row.address ?? null,
    currencyCode: row.currency, countryCode: row.country, unitSystem: row.unitSystem, weightUnit: row.weightUnit,
    currencyFormats: {
      moneyFormat: row.moneyFormat, moneyWithCurrencyFormat: withCurrency,
      moneyInEmailsFormat: row.moneyInEmailsFormat ?? row.moneyFormat, moneyWithCurrencyInEmailsFormat: row.moneyWithCurrencyInEmailsFormat ?? withCurrency,
    },
    orderNumberFormatPrefix: row.orderNumberFormatPrefix, orderNumberFormatSuffix: row.orderNumberFormatSuffix, version: row.detailsVersion,
    // Shopify's Shop.brand; written by cm.brand.set (PUT /brand). The admin's settings page reads it here.
    brand: {
      slogan: row.brandSlogan, shortDescription: row.brandShortDescription,
      logoUrl: row.brandLogoUrl, squareLogoUrl: row.brandSquareLogoUrl, coverUrl: row.brandCoverUrl,
    },
  };
};

export async function readShopDetails(db: Db, orgId: string) {
  const [row] = await db.select().from(shops).where(eq(shops.orgId, orgId));
  if (!row) throw new WriteError(404, "Shop not found");
  return view(row);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** The columns each field of the body writes. `currencyFormats` writes only the formats it names. */
function columnsOf(field: (typeof FIELDS)[number], input: ShopDetailsInput): Partial<typeof shops.$inferInsert> {
  if (field !== "currencyFormats") return { [field]: input[field] };
  const f = input.currencyFormats ?? {};
  return Object.fromEntries(FORMAT_KEYS.filter((k) => f[k] !== undefined).map((k) => [k, f[k]]));
}

/** Changes what differs, bumps the details version (and the shop's) and queues `shop/update` once; a request that changes nothing does neither. */
export async function updateShopDetails(tx: Tx, orgId: string, input: ShopDetailsInput) {
  const [current] = await tx.select().from(shops).where(eq(shops.orgId, orgId)).for("update");
  if (!current) throw new WriteError(404, "Shop not found");
  if (input.expectedVersion !== undefined) requireVersion(input.expectedVersion, current.detailsVersion);
  const set: Partial<typeof shops.$inferInsert> = {};
  const changed = FIELDS.filter((f) => {
    if (input[f] === undefined) return false;
    const columns = columnsOf(f, input);
    const differs = Object.entries(columns).filter(([column, value]) => !same(value, (current as Record<string, unknown>)[column]));
    Object.assign(set, Object.fromEntries(differs));
    return differs.length > 0;
  });
  if (!changed.length) return { ...view(current), unchanged: true };
  const [row] = await tx.update(shops).set({ ...set, version: current.version + 1, detailsVersion: current.detailsVersion + 1 }).where(eq(shops.orgId, orgId)).returning();
  const now = view(row);
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "shop/update", payload: {
    changed, name: now.name, email: now.email, contactEmail: now.contactEmail, ianaTimezone: now.ianaTimezone, address: now.address, unitSystem: now.unitSystem, weightUnit: now.weightUnit,
    currencyFormats: now.currencyFormats, orderNumberFormatPrefix: now.orderNumberFormatPrefix, orderNumberFormatSuffix: now.orderNumberFormatSuffix, version: now.version,
  } });
  return { ...now, unchanged: false };
}

export const shopDetailsExecutors = (write: Write): Executors => ({
  "cm.shop.update": write(200, (tx, org, p: Params) => updateShopDetails(tx, org, shopDetailsInput(object(p.body ?? {}, "body")))),
});

export function registerShopDetailsRoutes(app: Hono, kit: AdminKit): void {
  const { org, write, read } = kit;
  app.get(`${org}/shop`, read(async (db, orgId) => readShopDetails(db, orgId)));
  app.patch(`${org}/shop`, write("cm.shop.update", async (_o, body) => { shopDetailsInput(body); return { body }; }));
}
