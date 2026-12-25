// Streaming `archway.migration.v1` canonical NDJSON historical backfill importer for Archway Commerce.
//
// Validates streaming NDJSON records exported from warehouse views (`migration_customers_v1.sql` and `migration_orders_v1.sql`),
// enforces monotonic `source_updated_at` watermark protection against fresher live Commerce records, respects `is_deleted`
// tombstones and GDPR-redacted customer records (never resurrecting redacted subjects), and applies accepted drafts silently
// through Archway Commerce's existing governed importer routes via `runImport(..., { liveEvents: false })`.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { parseGid } from "../format.ts";
import { maxMinor, minMinor, minorAsNumber, multiplyMinor, numberAsMinor, positiveMinor, subtractMinor, sumMinor } from "../money/money.ts";
import type { Api, ApiResponse } from "./api.ts";
import { emptyDrafts, parseMinor } from "./model.ts";
import type { AddressDraft, CustomerDraft, MetafieldDraft, OrderDraft } from "./model.ts";
import { addUniqueWarning, normalizeImportedPhone } from "./phone.ts";
import { runImport } from "./run.ts";
import type { RunOptions } from "./run.ts";

export const CANONICAL_CONTRACT_VERSION = "archway.migration.v1" as const;

export const CUSTOMER_SOURCE_SYSTEMS = ["shopify", "klaviyo"] as const;
export type CustomerSourceSystem = (typeof CUSTOMER_SOURCE_SYSTEMS)[number];

export const ORDER_SOURCE_SYSTEMS = ["shopify"] as const;
export type OrderSourceSystem = (typeof ORDER_SOURCE_SYSTEMS)[number];

export const CUSTOMER_RECORD_KEYS = [
  "contract_version",
  "entity_type",
  "source_system",
  "external_id",
  "source_updated_at",
  "source_created_at",
  "is_deleted",
  "email",
  "phone",
  "first_name",
  "last_name",
  "accepts_email_marketing",
  "accepts_sms_marketing",
  "orders_count",
  "total_spent_minor",
  "currency",
  "tags",
  "default_address_json",
  "payload_json",
] as const;

export const ORDER_RECORD_KEYS = [
  "contract_version",
  "entity_type",
  "source_system",
  "external_id",
  "source_updated_at",
  "source_created_at",
  "is_deleted",
  "order_number",
  "order_name",
  "customer_external_id",
  "email",
  "currency",
  "subtotal_minor",
  "tax_minor",
  "shipping_minor",
  "discount_minor",
  "total_minor",
  "financial_status",
  "fulfillment_status",
  "cancelled_at",
  "closed_at",
  "tags",
  "note",
  "payload_json",
] as const;

const CUSTOMER_KEY_SET: ReadonlySet<string> = new Set(CUSTOMER_RECORD_KEYS);
const ORDER_KEY_SET: ReadonlySet<string> = new Set(ORDER_RECORD_KEYS);

const TIMESTAMP_PATTERN =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})(\.[0-9]+)?(Z|[+-][0-9]{2}(?::?[0-9]{2})?)?$/;

const EMAIL_PATTERN = /^[^\s@<>,;"()[\]\\]+@[^\s@<>,;"()[\]\\]+\.[^\s@<>,;"()[\]\\]+$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const COUNTRY_PATTERN = /^[A-Z]{2}$/;
const KNOWN_FINANCIAL_STATUSES: ReadonlySet<string> = new Set([
  "PENDING",
  "AUTHORIZED",
  "PAID",
  "PARTIALLY_PAID",
  "PARTIALLY_REFUNDED",
  "REFUNDED",
  "VOIDED",
  "EXPIRED",
]);

type JsonRecord = Record<string, unknown>;

export type CanonicalCustomerRecord = {
  contract_version: typeof CANONICAL_CONTRACT_VERSION;
  entity_type: "customer";
  source_system: CustomerSourceSystem;
  external_id: string;
  source_updated_at: string | null;
  source_created_at: string | null;
  is_deleted: boolean;
  email: string | null;
  phone: string | null;
  first_name: string | null;
  last_name: string | null;
  accepts_email_marketing: boolean | null;
  accepts_sms_marketing: boolean | null;
  orders_count: number | null;
  total_spent_minor: number | null;
  currency: string | null;
  tags: string | null;
  default_address_json: JsonRecord | null;
  payload_json: JsonRecord | null;
};

export type CanonicalOrderRecord = {
  contract_version: typeof CANONICAL_CONTRACT_VERSION;
  entity_type: "order";
  source_system: OrderSourceSystem;
  external_id: string;
  source_updated_at: string | null;
  source_created_at: string | null;
  is_deleted: boolean;
  order_number: number | null;
  order_name: string | null;
  customer_external_id: string | null;
  email: string | null;
  currency: string | null;
  subtotal_minor: number | null;
  tax_minor: number | null;
  shipping_minor: number | null;
  discount_minor: number | null;
  total_minor: number | null;
  financial_status: string | null;
  fulfillment_status: string | null;
  cancelled_at: string | null;
  closed_at: string | null;
  tags: string | null;
  note: string | null;
  payload_json: JsonRecord | null;
};

export type CanonicalRecord = CanonicalCustomerRecord | CanonicalOrderRecord;

export type CanonicalImportError = {
  line: number;
  kind: string;
  ref: string;
  message: string;
};

export type CanonicalImportSummary = {
  accepted: number;
  created: number;
  updated: number;
  unchanged: number;
  skippedStale: number;
  skippedDeleted: number;
  rejected: number;
  errors: CanonicalImportError[];
};

export type CanonicalNdjsonImportOptions = {
  api: Api;
  /** Number of records per bulk batch (or accepted drafts per legacy `runImport` batch). Defaults to 500. */
  batchSize?: number;
  dryRun?: boolean;
  by?: string;
  /** Fallback 3-letter ISO currency code used when an order omits `currency`. */
  defaultCurrency?: string;
  /** Record a run row in `/imports` per flushed batch (legacy mode). Defaults to false for chunked backfills. */
  record?: boolean;
  /**
   * Use `POST /import/canonical-ndjson` server-side bulk batches (with automatic fallback to legacy per-record REST on 404/405).
   * Defaults to true whenever `api.callRaw` is available, and false for minimal mock `Api` clients that only implement `call`.
   */
  useBulkEndpoint?: boolean;
  onProgress?: RunOptions["onProgress"];
};

const EMAIL_IN_MESSAGE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const E164_PHONE_IN_MESSAGE = /\+[0-9][0-9 ()\-.]{6,18}[0-9]/g;

/** Removes customer email addresses and international phone numbers from diagnostic error messages. */
export function redactCanonicalErrorPii(message: string): string {
  return message.replace(EMAIL_IN_MESSAGE, "[REDACTED_EMAIL]").replace(E164_PHONE_IN_MESSAGE, "[REDACTED_PHONE]");
}

export type ParseLineResult =
  | { ok: true; record: CanonicalRecord }
  | { ok: false; error: CanonicalImportError };

class ValidationFailure extends Error {}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): JsonRecord[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function nonEmptyText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeExternalId(value: unknown): string | null {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  const raw = nonEmptyText(value);
  if (!raw) return null;
  const gid = parseGid(raw);
  return gid ? gid.id : raw;
}

/**
 * Validates and normalizes `archway.migration.v1` `nullableTimestamp` values
 * (BigQuery / Postgres / DuckDB SQL timestamps and ISO-8601 strings) into canonical UTC ISO-8601.
 */
export function normalizeCanonicalTimestamp(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") {
    throw new ValidationFailure(`${field} must be a timestamp string or null`);
  }
  const match = TIMESTAMP_PATTERN.exec(value);
  if (!match) {
    throw new ValidationFailure(`${field} is not a valid archway.migration.v1 timestamp`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fracRaw = match[7] ?? "";
  const tzRaw = match[8];

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new ValidationFailure(`${field} contains an out-of-range calendar or clock component`);
  }
  // Confirm real calendar date (rejects e.g. Feb 30 or Apr 31 without JS Date rollover).
  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year
    || checkDate.getUTCMonth() !== month - 1
    || checkDate.getUTCDate() !== day
  ) {
    throw new ValidationFailure(`${field} is not a valid calendar date`);
  }

  let normalizedTz = "Z";
  if (tzRaw && tzRaw !== "Z") {
    const sign = tzRaw[0]!;
    const digits = tzRaw.slice(1).replace(":", "");
    const tzHours = Number(digits.slice(0, 2));
    const tzMinutes = digits.length === 4 ? Number(digits.slice(2, 4)) : 0;
    if (tzHours > 23 || tzMinutes > 59) {
      throw new ValidationFailure(`${field} contains an out-of-range timezone offset`);
    }
    normalizedTz = `${sign}${String(tzHours).padStart(2, "0")}:${String(tzMinutes).padStart(2, "0")}`;
  }

  // Keep up to millisecond precision for consistent cross-engine ISO-8601 output.
  const fracMs = fracRaw ? `.${fracRaw.slice(1, 4).padEnd(3, "0")}` : ".000";
  const isoInput = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}${fracMs}${normalizedTz}`;
  const epochMs = Date.parse(isoInput);
  if (!Number.isFinite(epochMs)) {
    throw new ValidationFailure(`${field} could not be parsed as a valid timestamp`);
  }
  return new Date(epochMs).toISOString();
}

function parseOptionalTimestamp(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  try {
    return normalizeCanonicalTimestamp(value, "timestamp");
  } catch {
    if (typeof value === "string") {
      const ms = Date.parse(value);
      if (Number.isFinite(ms)) return new Date(ms).toISOString();
    }
    return null;
  }
}

function readNullableString(value: unknown, field: string): string | null {
  if (value === null) return null;
  if (typeof value !== "string") throw new ValidationFailure(`${field} must be a string or null`);
  return value;
}

function readNullableInteger(value: unknown, field: string): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new ValidationFailure(`${field} must be a safe integer or null`);
  }
  return value;
}

function readNullableBoolean(value: unknown, field: string): boolean | null {
  if (value === null) return null;
  if (typeof value !== "boolean") throw new ValidationFailure(`${field} must be a boolean or null`);
  return value;
}

function readNullableJsonObject(value: unknown, field: string): JsonRecord | null {
  if (value === null) return null;
  if (isRecord(value)) return value;
  if (typeof value === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new ValidationFailure(`${field} string must contain valid JSON`);
    }
    if (!isRecord(parsed)) {
      throw new ValidationFailure(`${field} JSON string must decode to a JSON object`);
    }
    return parsed;
  }
  throw new ValidationFailure(`${field} must be a JSON object, JSON object string, or null`);
}

function assertExactKeys(raw: JsonRecord, requiredKeys: readonly string[], allowedKeys: ReadonlySet<string>, label: string): void {
  const missing: string[] = [];
  for (const key of requiredKeys) {
    if (!Object.hasOwn(raw, key)) missing.push(key);
  }
  const extra: string[] = [];
  for (const key of Object.keys(raw)) {
    if (!allowedKeys.has(key)) extra.push(key);
  }
  if (missing.length > 0 && extra.length > 0) {
    throw new ValidationFailure(`${label} missing required key(s) [${missing.join(", ")}] and has unknown key(s) [${extra.join(", ")}]`);
  }
  if (missing.length > 0) {
    throw new ValidationFailure(`${label} missing required key(s): ${missing.join(", ")}`);
  }
  if (extra.length > 0) {
    throw new ValidationFailure(`${label} has unknown key(s) forbidden by additionalProperties=false: ${extra.join(", ")}`);
  }
}

function safeRecordRef(raw: unknown, lineNumber: number): string {
  if (isRecord(raw)) {
    const ext = nonEmptyText(raw.external_id);
    const sys = nonEmptyText(raw.source_system);
    if (ext) return sys ? `${sys}:${ext}` : ext;
  }
  return `line ${lineNumber}`;
}

/**
 * Validates and parses a decoded JSON value against the authoritative `archway.migration.v1` schema.
 * Never throws; returns `{ ok: false, error }` with 1-based line/item number on any schema violation.
 */
export function parseCanonicalRecordValue(parsed: unknown, lineNumber: number): ParseLineResult {
  if (!isRecord(parsed)) {
    return {
      ok: false,
      error: { line: lineNumber, kind: "source", ref: `line ${lineNumber}`, message: "NDJSON line must be a JSON object" },
    };
  }

  const ref = safeRecordRef(parsed, lineNumber);
  const rawEntity = typeof parsed.entity_type === "string" ? parsed.entity_type : "source";
  const kind = rawEntity === "customer" || rawEntity === "order" ? rawEntity : "source";

  try {
    if (parsed.contract_version !== CANONICAL_CONTRACT_VERSION) {
      throw new ValidationFailure(
        `contract_version must be "${CANONICAL_CONTRACT_VERSION}", got ${JSON.stringify(parsed.contract_version ?? null)}`,
      );
    }

    if (parsed.entity_type !== "customer" && parsed.entity_type !== "order") {
      throw new ValidationFailure(
        `unsupported entity_type ${JSON.stringify(parsed.entity_type ?? null)}; expected "customer" or "order"`,
      );
    }

    if (parsed.entity_type === "customer") {
      assertExactKeys(parsed, CUSTOMER_RECORD_KEYS, CUSTOMER_KEY_SET, "customerRecord");
      if (parsed.source_system !== "shopify" && parsed.source_system !== "klaviyo") {
        throw new ValidationFailure(
          `customer source_system must be "shopify" or "klaviyo", got ${JSON.stringify(parsed.source_system)}`,
        );
      }
      const externalId = nonEmptyText(parsed.external_id);
      if (!externalId) throw new ValidationFailure("external_id must be a non-empty string");
      if (typeof parsed.is_deleted !== "boolean") throw new ValidationFailure("is_deleted must be a boolean");

      const record: CanonicalCustomerRecord = {
        contract_version: CANONICAL_CONTRACT_VERSION,
        entity_type: "customer",
        source_system: parsed.source_system,
        external_id: externalId,
        source_updated_at: normalizeCanonicalTimestamp(parsed.source_updated_at, "source_updated_at"),
        source_created_at: normalizeCanonicalTimestamp(parsed.source_created_at, "source_created_at"),
        is_deleted: parsed.is_deleted,
        email: readNullableString(parsed.email, "email"),
        phone: readNullableString(parsed.phone, "phone"),
        first_name: readNullableString(parsed.first_name, "first_name"),
        last_name: readNullableString(parsed.last_name, "last_name"),
        accepts_email_marketing: readNullableBoolean(parsed.accepts_email_marketing, "accepts_email_marketing"),
        accepts_sms_marketing: readNullableBoolean(parsed.accepts_sms_marketing, "accepts_sms_marketing"),
        orders_count: readNullableInteger(parsed.orders_count, "orders_count"),
        total_spent_minor: readNullableInteger(parsed.total_spent_minor, "total_spent_minor"),
        currency: readNullableString(parsed.currency, "currency"),
        tags: readNullableString(parsed.tags, "tags"),
        default_address_json: readNullableJsonObject(parsed.default_address_json, "default_address_json"),
        payload_json: readNullableJsonObject(parsed.payload_json, "payload_json"),
      };
      return { ok: true, record };
    }

    assertExactKeys(parsed, ORDER_RECORD_KEYS, ORDER_KEY_SET, "orderRecord");
    if (parsed.source_system !== "shopify") {
      throw new ValidationFailure(
        `order source_system must be "shopify", got ${JSON.stringify(parsed.source_system)}`,
      );
    }
    const externalId = nonEmptyText(parsed.external_id);
    if (!externalId) throw new ValidationFailure("external_id must be a non-empty string");
    if (typeof parsed.is_deleted !== "boolean") throw new ValidationFailure("is_deleted must be a boolean");

    const record: CanonicalOrderRecord = {
      contract_version: CANONICAL_CONTRACT_VERSION,
      entity_type: "order",
      source_system: "shopify",
      external_id: externalId,
      source_updated_at: normalizeCanonicalTimestamp(parsed.source_updated_at, "source_updated_at"),
      source_created_at: normalizeCanonicalTimestamp(parsed.source_created_at, "source_created_at"),
      is_deleted: parsed.is_deleted,
      order_number: readNullableInteger(parsed.order_number, "order_number"),
      order_name: readNullableString(parsed.order_name, "order_name"),
      customer_external_id: readNullableString(parsed.customer_external_id, "customer_external_id"),
      email: readNullableString(parsed.email, "email"),
      currency: readNullableString(parsed.currency, "currency"),
      subtotal_minor: readNullableInteger(parsed.subtotal_minor, "subtotal_minor"),
      tax_minor: readNullableInteger(parsed.tax_minor, "tax_minor"),
      shipping_minor: readNullableInteger(parsed.shipping_minor, "shipping_minor"),
      discount_minor: readNullableInteger(parsed.discount_minor, "discount_minor"),
      total_minor: readNullableInteger(parsed.total_minor, "total_minor"),
      financial_status: readNullableString(parsed.financial_status, "financial_status"),
      fulfillment_status: readNullableString(parsed.fulfillment_status, "fulfillment_status"),
      cancelled_at: normalizeCanonicalTimestamp(parsed.cancelled_at, "cancelled_at"),
      closed_at: normalizeCanonicalTimestamp(parsed.closed_at, "closed_at"),
      tags: readNullableString(parsed.tags, "tags"),
      note: readNullableString(parsed.note, "note"),
      payload_json: readNullableJsonObject(parsed.payload_json, "payload_json"),
    };
    return { ok: true, record };
  } catch (error) {
    const message = redactCanonicalErrorPii(error instanceof Error ? error.message : String(error));
    return { ok: false, error: { line: lineNumber, kind, ref, message } };
  }
}

/**
 * Validates and parses a single non-empty NDJSON line against the authoritative `archway.migration.v1` JSON schema.
 * Never throws; returns `{ ok: false, error }` with 1-based line number on any schema or JSON violation.
 */
export function parseCanonicalNdjsonLine(rawLine: string, lineNumber: number): ParseLineResult {
  const cleaned = lineNumber === 1 ? rawLine.replace(/^\uFEFF/, "") : rawLine;
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return {
      ok: false,
      error: { line: lineNumber, kind: "source", ref: `line ${lineNumber}`, message: "line is not valid JSON" },
    };
  }
  return parseCanonicalRecordValue(parsed, lineNumber);
}

// ---- Canonical record -> Commerce Drafts -------------------------------------------------------

function parseTags(raw: string | null): string[] | undefined {
  if (raw === null) return undefined;
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function parseAddress(raw: unknown): AddressDraft | null {
  if (!isRecord(raw)) return null;
  const address1 = nonEmptyText(raw.address1);
  const countryRaw = nonEmptyText(raw.country_code ?? raw.countryCode ?? raw.countryCodeV2);
  if (!address1 || !countryRaw) return null;
  const countryCode = countryRaw.toUpperCase();
  if (!COUNTRY_PATTERN.test(countryCode)) return null;
  return {
    address1,
    address2: nonEmptyText(raw.address2),
    city: nonEmptyText(raw.city),
    company: nonEmptyText(raw.company),
    countryCode,
    firstName: nonEmptyText(raw.first_name ?? raw.firstName),
    lastName: nonEmptyText(raw.last_name ?? raw.lastName),
    phone: nonEmptyText(raw.phone),
    provinceCode: nonEmptyText(raw.province_code ?? raw.provinceCode ?? raw.zoneCode),
    zip: nonEmptyText(raw.zip),
  };
}

function parseCustomerAddress(raw: unknown, warnings: string[]): AddressDraft | null {
  const draft = parseAddress(raw);
  if (!draft) return null;
  const phone = normalizeImportedPhone(draft.phone, draft.countryCode);
  if (phone.dropped) addUniqueWarning(warnings, "omitted invalid address phone number");
  return { ...draft, phone: phone.phone };
}

function parseMetafields(raw: unknown): MetafieldDraft[] {
  return asArray(raw).flatMap((entry) => {
    const namespace = nonEmptyText(entry.namespace);
    const key = nonEmptyText(entry.key);
    if (!namespace || !key || entry.value === undefined || entry.value === null) return [];
    const value = typeof entry.value === "string" ? entry.value : JSON.stringify(entry.value);
    return [{ namespace, key, type: nonEmptyText(entry.type) ?? "single_line_text_field", value }];
  });
}

function shopDecimal(value: unknown, fallback?: unknown): string | null {
  if (isRecord(value)) {
    const inner = isRecord(value.shop_money) ? value.shop_money : isRecord(value.shopMoney) ? value.shopMoney : value;
    const amt = inner.amount;
    if (typeof amt === "number" && Number.isFinite(amt)) return String(amt);
    const textAmt = nonEmptyText(amt);
    if (textAmt !== null) return textAmt;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  const direct = nonEmptyText(value);
  if (direct !== null) return direct;
  if (fallback !== undefined) return shopDecimal(fallback);
  return null;
}

function readMinorFromField(
  obj: JsonRecord,
  minorKeys: readonly string[],
  decimalKeys: readonly string[],
  currency: string,
): number | undefined {
  for (const key of minorKeys) {
    const val = obj[key];
    if (typeof val === "number" && Number.isSafeInteger(val)) return val;
  }
  for (const key of decimalKeys) {
    const dec = shopDecimal(obj[key]);
    if (dec !== null) return parseMinor(dec, currency);
  }
  return undefined;
}

function sumSafeMinor(values: readonly number[]): number {
  return minorAsNumber(sumMinor(values.map((v) => numberAsMinor(v))));
}

function validateEmail(raw: string | null): string | null {
  const trimmed = nonEmptyText(raw)?.toLowerCase() ?? null;
  if (!trimmed) return null;
  if (!EMAIL_PATTERN.test(trimmed) || trimmed.length > 254) {
    throw new ValidationFailure("email is not a valid email address");
  }
  return trimmed;
}

/**
 * Converts a validated `CanonicalCustomerRecord` into a Commerce `CustomerDraft`.
 * Throws `ValidationFailure` if required Commerce fields (such as a valid email) are absent.
 */
export function canonicalCustomerToDraft(record: CanonicalCustomerRecord): CustomerDraft {
  const email = validateEmail(record.email);
  if (!email) {
    throw new ValidationFailure("customer record requires a valid email address for Commerce import");
  }

  const normalizedId = normalizeExternalId(record.external_id);
  const sourceId = record.source_system === "shopify" ? normalizedId : null;
  const ref = record.source_system === "shopify" && normalizedId
    ? normalizedId
    : `${record.source_system}:${record.external_id}`;
  const payload = record.payload_json ?? {};
  const warnings: string[] = [];

  const rawAddressInputs: AddressDraft[] = [];
  if (record.default_address_json) {
    const parsedDefault = parseCustomerAddress(record.default_address_json, warnings);
    if (parsedDefault) rawAddressInputs.push(parsedDefault);
    else warnings.push("default_address_json omitted address1 or valid 2-letter country_code and was skipped");
  }
  for (const extraAddr of asArray(payload.addresses)) {
    const parsedExtra = parseCustomerAddress(extraAddr, warnings);
    if (parsedExtra) rawAddressInputs.push(parsedExtra);
  }
  const addresses: AddressDraft[] = [];
  const seenAddr = new Set<string>();
  for (const addr of rawAddressInputs) {
    const key = JSON.stringify(addr);
    if (!seenAddr.has(key)) {
      seenAddr.add(key);
      addresses.push(addr);
    }
  }
  const defaultCountry =
    nonEmptyText(
      record.default_address_json?.country_code
        ?? record.default_address_json?.countryCode
        ?? record.default_address_json?.countryCodeV2,
    )?.toUpperCase()
    ?? addresses[0]?.countryCode
    ?? null;
  const phoneResult = normalizeImportedPhone(nonEmptyText(record.phone), defaultCountry);
  if (phoneResult.dropped) addUniqueWarning(warnings, "omitted invalid customer phone number");

  const emailConsentObj = isRecord(payload.email_marketing_consent) ? payload.email_marketing_consent : null;
  const rawEmailState = nonEmptyText(
    payload.email_marketing_consent_state ?? emailConsentObj?.state ?? emailConsentObj?.marketingState,
  )?.toUpperCase();
  const emailConsentAt = parseOptionalTimestamp(
    payload.email_marketing_consent_updated_at
      ?? emailConsentObj?.consent_updated_at
      ?? emailConsentObj?.consentUpdatedAt
      ?? emailConsentObj?.opt_in_level_updated_at
      ?? record.source_updated_at
      ?? record.source_created_at,
  );

  let consent: CustomerDraft["consent"] = null;
  if (rawEmailState === "SUBSCRIBED" || rawEmailState === "UNSUBSCRIBED" || rawEmailState === "NOT_SUBSCRIBED") {
    consent = { marketingState: rawEmailState, consentUpdatedAt: emailConsentAt };
  } else if (rawEmailState === "NEVER_SUBSCRIBED") {
    consent = { marketingState: "NOT_SUBSCRIBED", consentUpdatedAt: emailConsentAt };
  } else if (record.accepts_email_marketing === true) {
    consent = { marketingState: "SUBSCRIBED", consentUpdatedAt: emailConsentAt };
  } else if (record.accepts_email_marketing === false) {
    consent = { marketingState: "UNSUBSCRIBED", consentUpdatedAt: emailConsentAt };
  }

  const smsConsentObj = isRecord(payload.sms_marketing_consent) ? payload.sms_marketing_consent : null;
  const rawSmsState = nonEmptyText(
    payload.sms_marketing_consent_state ?? smsConsentObj?.state ?? smsConsentObj?.marketingState,
  )?.toUpperCase();
  const smsConsentAt = parseOptionalTimestamp(
    payload.sms_marketing_consent_updated_at
      ?? smsConsentObj?.consent_updated_at
      ?? smsConsentObj?.consentUpdatedAt
      ?? record.source_updated_at
      ?? record.source_created_at,
  );

  let smsConsent: CustomerDraft["smsConsent"] = null;
  if (rawSmsState === "SUBSCRIBED" || rawSmsState === "UNSUBSCRIBED" || rawSmsState === "PENDING") {
    smsConsent = { marketingState: rawSmsState, consentUpdatedAt: smsConsentAt };
  } else if (record.accepts_sms_marketing === true) {
    smsConsent = { marketingState: "SUBSCRIBED", consentUpdatedAt: smsConsentAt };
  } else if (record.accepts_sms_marketing === false) {
    smsConsent = { marketingState: "UNSUBSCRIBED", consentUpdatedAt: smsConsentAt };
  }

  let note: string | null | undefined;
  if (Object.hasOwn(payload, "note")) {
    note = nonEmptyText(payload.note);
  }

  const taxExempt = typeof payload.tax_exempt === "boolean"
    ? payload.tax_exempt
    : typeof payload.taxExempt === "boolean"
      ? payload.taxExempt
      : undefined;

  const metafields = parseMetafields(payload.metafields);

  return {
    ref,
    sourceId,
    email,
    firstName: nonEmptyText(record.first_name),
    lastName: nonEmptyText(record.last_name),
    phone: phoneResult.phone,
    addresses,
    tags: parseTags(record.tags),
    ...(note !== undefined ? { note } : {}),
    ...(taxExempt !== undefined ? { taxExempt } : {}),
    smsConsent,
    consent,
    ...(metafields.length ? { metafields } : {}),
    warnings,
  };
}

function mapFulfillmentStatus(value: unknown): "success" | "cancelled" | "failure" {
  const upper = String(value ?? "SUCCESS").toUpperCase();
  if (upper === "CANCELLED") return "cancelled";
  if (upper === "FAILURE" || upper === "ERROR") return "failure";
  return "success";
}

function mapRestockType(value: unknown): "RETURN" | "CANCEL" | "NO_RESTOCK" {
  const upper = String(value ?? "NO_RESTOCK").toUpperCase();
  if (upper === "RETURN") return "RETURN";
  if (upper === "CANCEL") return "CANCEL";
  return "NO_RESTOCK";
}

/**
 * Converts a validated `CanonicalOrderRecord` into a Commerce `OrderDraft` compatible with `POST /orders/import`.
 * Supports both enriched `payload_json.line_items`/`refunds`/`fulfillments`/`shipping_address`/`billing_address`
 * and warehouse summary rows from `migration_orders_v1.sql` (synthesizing a summary line item reconciled in minor units).
 */
export function canonicalOrderToDraft(record: CanonicalOrderRecord, defaultCurrency?: string): OrderDraft {
  const sourceId = normalizeExternalId(record.external_id);
  if (!sourceId) {
    throw new ValidationFailure("order record requires a non-empty external_id");
  }

  const currencyRaw = nonEmptyText(record.currency ?? defaultCurrency)?.toUpperCase();
  if (!currencyRaw || !CURRENCY_PATTERN.test(currencyRaw)) {
    throw new ValidationFailure("order record requires a valid 3-letter ISO currency code");
  }

  if (record.total_minor === null || record.total_minor < 0) {
    throw new ValidationFailure("order record requires a non-negative integer total_minor");
  }
  if (record.subtotal_minor !== null && record.subtotal_minor < 0) {
    throw new ValidationFailure("order subtotal_minor must be non-negative");
  }
  if (record.tax_minor !== null && record.tax_minor < 0) {
    throw new ValidationFailure("order tax_minor must be non-negative");
  }
  if (record.shipping_minor !== null && record.shipping_minor < 0) {
    throw new ValidationFailure("order shipping_minor must be non-negative");
  }
  if (record.discount_minor !== null && record.discount_minor < 0) {
    throw new ValidationFailure("order discount_minor must be non-negative");
  }

  const payload = record.payload_json ?? {};
  const warnings: string[] = [];

  const processedAt = parseOptionalTimestamp(payload.processed_at)
    ?? record.source_created_at
    ?? record.source_updated_at;
  if (!processedAt) {
    throw new ValidationFailure("order record requires processed_at, source_created_at, or source_updated_at");
  }

  const financialRaw = nonEmptyText(record.financial_status)?.toUpperCase().replace(/[\s-]+/g, "_") ?? "PENDING";
  if (!KNOWN_FINANCIAL_STATUSES.has(financialRaw)) {
    throw new ValidationFailure(`unsupported order financial_status "${financialRaw}"`);
  }

  const email = validateEmail(record.email);
  const taxesIncluded = typeof payload.taxes_included === "boolean"
    ? payload.taxes_included
    : typeof payload.taxesIncluded === "boolean"
      ? payload.taxesIncluded
      : undefined;

  const totalBig = numberAsMinor(record.total_minor);
  const taxBig = record.tax_minor !== null && record.tax_minor >= 0 ? numberAsMinor(record.tax_minor) : 0n;
  const shippingBig = record.shipping_minor !== null && record.shipping_minor >= 0 ? numberAsMinor(record.shipping_minor) : 0n;
  const discountBig = record.discount_minor !== null && record.discount_minor >= 0 ? numberAsMinor(record.discount_minor) : 0n;

  const mapTaxLines = (raw: unknown) =>
    asArray(raw).map((tax) => ({
      title: typeof tax.title === "string" ? tax.title : "",
      rate: typeof tax.rate === "number" && Number.isFinite(tax.rate) ? tax.rate : null,
      amountMinor: readMinorFromField(tax, ["amount_minor", "amountMinor"], ["price_set", "priceSet", "price"], currencyRaw) ?? 0,
    }));

  const rawLines = asArray(payload.line_items ?? payload.lineItems);
  const indexOfLine = new Map<string, number>();

  let lineItems: Array<Record<string, unknown>>;
  if (rawLines.length > 0) {
    let hasExplicitAllocations = false;
    const lineGrossParts: bigint[] = [];
    const lineDiscountParts: bigint[] = [];
    lineItems = rawLines.map((line, index) => {
      const lineId = normalizeExternalId(line.id ?? line.source_id ?? line.sourceId);
      if (lineId) indexOfLine.set(lineId, index);
      const taxes = mapTaxLines(line.tax_lines ?? line.taxLines);
      const qtyRaw = typeof line.quantity === "number" && Number.isInteger(line.quantity) && line.quantity > 0 ? line.quantity : 1;
      const unitPrice = readMinorFromField(
        line,
        ["price_minor", "priceMinor", "unit_price_minor", "unitPriceMinor", "original_unit_price_minor"],
        ["price_set", "original_unit_price_set", "price"],
        currencyRaw,
      ) ?? 0;
      if (unitPrice < 0) throw new ValidationFailure(`line_items[${index}] priceMinor must be non-negative`);
      lineGrossParts.push(multiplyMinor(numberAsMinor(unitPrice), BigInt(qtyRaw)));

      const allocations = asArray(line.discount_allocations ?? line.discountAllocations);
      if (allocations.length > 0) hasExplicitAllocations = true;
      const lineDiscount = readMinorFromField(
        line,
        ["discount_minor", "discountMinor", "total_discount_minor"],
        ["total_discount_set", "total_discount"],
        currencyRaw,
      ) ?? (allocations.length > 0
        ? sumSafeMinor(allocations.map((alloc) =>
          readMinorFromField(alloc, ["amount_minor", "amountMinor"], ["amount_set", "allocatedAmountSet", "amount"], currencyRaw) ?? 0))
        : undefined);
      if (lineDiscount !== undefined && lineDiscount < 0) {
        throw new ValidationFailure(`line_items[${index}] discountMinor must be non-negative`);
      }
      if (lineDiscount !== undefined) lineDiscountParts.push(numberAsMinor(lineDiscount));

      const explicitTax = readMinorFromField(line, ["tax_minor", "taxMinor"], [], currencyRaw);
      const taxTotal = explicitTax ?? (taxes.length > 0 ? sumSafeMinor(taxes.map((t) => t.amountMinor)) : undefined);
      const giftCard = typeof line.gift_card === "boolean"
        ? line.gift_card
        : typeof line.isGiftCard === "boolean"
          ? line.isGiftCard
          : undefined;

      return {
        title: nonEmptyText(line.title ?? line.name) ?? "Item",
        variantTitle: nonEmptyText(line.variant_title ?? line.variantTitle),
        sku: nonEmptyText(line.sku),
        quantity: qtyRaw,
        priceMinor: unitPrice,
        ...(lineDiscount !== undefined ? { discountMinor: lineDiscount } : {}),
        ...(taxes.length > 0 ? { taxLines: taxes } : {}),
        ...(taxTotal !== undefined ? { taxMinor: taxTotal } : {}),
        requiresShipping: line.requires_shipping !== false && line.requiresShipping !== false,
        ...(lineId ? { sourceId: lineId } : {}),
        ...(giftCard !== undefined ? { isGiftCard: giftCard } : {}),
      };
    });

    // Warehouse exports from Shopify REST often emit `line_items[].discount_minor: 0` when a discount code was applied at the order level
    // (leaving `subtotal_minor < sum(price * qty)`). When the order totals reconcile and no explicit per-line discount allocations were supplied,
    // omit the placeholder zero line discounts so Commerce's order importer can verify `subtotalMinor` and allocate merchandise discounts across lines.
    if (!hasExplicitAllocations && record.subtotal_minor !== null) {
      const listedGoodsBig = sumMinor(lineGrossParts);
      const sumLineDiscountsBig = sumMinor(lineDiscountParts);
      const subtotalBig = numberAsMinor(record.subtotal_minor);
      if (sumLineDiscountsBig === 0n && listedGoodsBig > subtotalBig) {
        const impliedMerchDiscountBig = subtractMinor(listedGoodsBig, subtotalBig);
        if (impliedMerchDiscountBig <= discountBig) {
          const impliedOffShippingBig = subtractMinor(discountBig, impliedMerchDiscountBig);
          const shippingCandidates = [shippingBig, subtractMinor(shippingBig, impliedOffShippingBig)].filter((c) => c >= 0n);
          const taxCandidates = taxesIncluded === true ? [0n] : taxesIncluded === false ? [taxBig] : [0n, taxBig];
          const totalsReconcile = shippingCandidates.some((s) => taxCandidates.some((t) => sumMinor([subtotalBig, s, t]) === totalBig));
          if (totalsReconcile) {
            lineItems = lineItems.map((item) => {
              const { discountMinor: _omitted, ...rest } = item;
              return rest;
            });
          }
        }
      }
    }
  } else {
    // Warehouse summary rows from `migration_orders_v1.sql` carry order-level totals without individual line items.
    // Synthesize one summary line item whose gross minor amount satisfies Commerce's `orderMoney` invariants.
    const maxGross = positiveMinor(subtractMinor(sumMinor([totalBig, discountBig]), shippingBig));
    const expectedGross = taxesIncluded === true
      ? maxGross
      : positiveMinor(subtractMinor(maxGross, taxBig));
    const payloadLineTotal = typeof payload.line_items_total_minor === "number"
      && Number.isSafeInteger(payload.line_items_total_minor)
      && payload.line_items_total_minor >= 0
      ? numberAsMinor(payload.line_items_total_minor)
      : null;

    const syntheticGross = payloadLineTotal !== null && payloadLineTotal <= maxGross && payloadLineTotal >= discountBig
      ? payloadLineTotal
      : maxMinor(expectedGross, minMinor(discountBig, maxGross));

    const label = record.order_name ? `Historical order ${record.order_name} summary` : `Historical order ${sourceId} summary`;
    lineItems = [{
      title: label,
      variantTitle: null,
      sku: null,
      quantity: 1,
      priceMinor: minorAsNumber(syntheticGross),
      ...(taxesIncluded === true && taxBig > 0n ? { taxMinor: minorAsNumber(taxBig) } : {}),
      requiresShipping: shippingBig > 0n,
      sourceId: `${sourceId}:summary`,
    }];
    warnings.push("canonical order record had no line_items array; synthesized summary line item from aggregate totals");
  }

  const rawFulfillments = asArray(payload.fulfillments);
  const fulfillments = rawFulfillments.flatMap((f, idx) => {
    const fId = normalizeExternalId(f.id ?? f.source_id ?? f.sourceId) ?? `${sourceId}:fulfillment:${idx + 1}`;
    const rawItems = asArray(f.line_items ?? f.lineItems);
    const items = rawItems.flatMap((li) => {
      const explicitIdx = typeof li.lineIndex === "number" && Number.isInteger(li.lineIndex) ? li.lineIndex : undefined;
      const mappedIdx = explicitIdx ?? indexOfLine.get(normalizeExternalId(li.line_item_id ?? li.id) ?? "");
      if (mappedIdx === undefined || mappedIdx < 0 || mappedIdx >= lineItems.length) return [];
      const quantity = typeof li.quantity === "number" && Number.isInteger(li.quantity) && li.quantity > 0 ? li.quantity : 1;
      return [{ lineIndex: mappedIdx, quantity }];
    });
    return [{
      sourceId: fId,
      status: mapFulfillmentStatus(f.status),
      trackingCompany: nonEmptyText(f.tracking_company ?? f.trackingCompany),
      trackingNumber: nonEmptyText(f.tracking_number ?? f.trackingNumber),
      trackingUrl: nonEmptyText(f.tracking_url ?? f.trackingUrl),
      createdAt: parseOptionalTimestamp(f.created_at ?? f.createdAt) ?? undefined,
      lineItems: items,
    }];
  });

  const rawRefunds = asArray(payload.refunds);
  let refunds = rawRefunds.flatMap((r, idx) => {
    const rId = normalizeExternalId(r.id ?? r.source_id ?? r.sourceId) ?? `${sourceId}:refund:${idx + 1}`;
    const refundLineItems = asArray(r.refund_line_items ?? r.line_items ?? r.lineItems).flatMap((rl) => {
      const explicitIdx = typeof rl.lineIndex === "number" && Number.isInteger(rl.lineIndex) ? rl.lineIndex : undefined;
      const lineRefId = normalizeExternalId(
        rl.line_item_id ?? (isRecord(rl.line_item) ? rl.line_item.id : undefined),
      );
      const mappedIdx = explicitIdx ?? (lineRefId ? indexOfLine.get(lineRefId) : undefined);
      if (mappedIdx === undefined || mappedIdx < 0 || mappedIdx >= lineItems.length) return [];
      const quantity = typeof rl.quantity === "number" && Number.isInteger(rl.quantity) && rl.quantity >= 0 ? rl.quantity : 0;
      return [{
        lineIndex: mappedIdx,
        quantity,
        subtotalMinor: readMinorFromField(rl, ["subtotal_minor", "subtotalMinor"], ["subtotal_set", "subtotal"], currencyRaw) ?? 0,
        taxMinor: readMinorFromField(rl, ["tax_minor", "taxMinor", "total_tax_minor"], ["total_tax_set", "total_tax"], currencyRaw) ?? 0,
        restockType: mapRestockType(rl.restock_type ?? rl.restockType),
      }];
    });

    const explicitAmount = readMinorFromField(
      r,
      ["amount_minor", "amountMinor", "total_refunded_minor"],
      ["total_refunded_set", "totalRefundedSet", "amount"],
      currencyRaw,
    );
    const txRefunds = asArray(r.transactions).filter(
      (tx) => String(tx.kind ?? "refund").toLowerCase() === "refund" && String(tx.status ?? "success").toLowerCase() === "success",
    );
    const derivedAmount = explicitAmount
      ?? (txRefunds.length > 0
        ? sumSafeMinor(txRefunds.map((tx) => readMinorFromField(tx, ["amount_minor", "amountMinor"], ["amount_set", "amount"], currencyRaw) ?? 0))
        : sumSafeMinor(refundLineItems.flatMap((rl) => [rl.subtotalMinor, rl.taxMinor])));
    if (derivedAmount < 0) throw new ValidationFailure(`refunds[${idx}] amountMinor must be non-negative`);

    const shippingRefundMinor = readMinorFromField(r, ["shipping_minor", "shippingMinor"], ["shipping"], currencyRaw);
    const shippingRefundTaxMinor = readMinorFromField(r, ["shipping_tax_minor", "shippingTaxMinor"], [], currencyRaw);

    return [{
      sourceId: rId,
      amountMinor: derivedAmount,
      note: nonEmptyText(r.note),
      createdAt: parseOptionalTimestamp(r.created_at ?? r.createdAt) ?? undefined,
      ...(refundLineItems.length > 0 ? { lineItems: refundLineItems } : {}),
      ...(shippingRefundMinor !== undefined ? { shippingMinor: shippingRefundMinor } : {}),
      ...(shippingRefundTaxMinor !== undefined ? { shippingTaxMinor: shippingRefundTaxMinor } : {}),
    }];
  });

  if (
    refunds.length === 0
    && typeof payload.total_refunded_minor === "number"
    && Number.isSafeInteger(payload.total_refunded_minor)
    && payload.total_refunded_minor > 0
    && (financialRaw === "REFUNDED" || financialRaw === "PARTIALLY_REFUNDED" || financialRaw === "PAID")
  ) {
    const summaryRefund = numberAsMinor(payload.total_refunded_minor);
    if (summaryRefund <= totalBig) {
      refunds = [{
        sourceId: `${sourceId}:refund-summary`,
        amountMinor: minorAsNumber(summaryRefund),
        note: "Historical refund summary",
        createdAt: record.source_updated_at ?? processedAt,
      }];
      warnings.push("canonical order record had total_refunded_minor without refunds array; synthesized summary refund");
    }
  }

  const shippingLines = asArray(payload.shipping_lines ?? payload.shippingLines).map((ship) => ({
    title: typeof ship.title === "string" ? ship.title : "",
    priceMinor: readMinorFromField(ship, ["price_minor", "priceMinor"], ["price_set", "originalPriceSet", "price"], currencyRaw) ?? 0,
    discountedPriceMinor: readMinorFromField(ship, ["discounted_price_minor", "discountedPriceMinor"], ["discounted_price_set", "discountedPriceSet", "discounted_price"], currencyRaw),
    taxLines: mapTaxLines(ship.tax_lines ?? ship.taxLines),
  }));

  const discountCodes = Array.isArray(payload.discount_codes ?? payload.discountCodes)
    ? ((payload.discount_codes ?? payload.discountCodes) as unknown[])
      .map((entry) => (typeof entry === "string" ? entry.trim() : isRecord(entry) ? nonEmptyText(entry.code) ?? "" : ""))
      .filter(Boolean)
    : [];

  const presentmentCurrencyRaw = nonEmptyText(payload.presentment_currency ?? payload.presentmentCurrency)?.toUpperCase();
  const presentmentCurrency = presentmentCurrencyRaw && CURRENCY_PATTERN.test(presentmentCurrencyRaw)
    ? presentmentCurrencyRaw
    : undefined;
  const presentmentTotalMinor = typeof payload.presentment_total_minor === "number"
    && Number.isSafeInteger(payload.presentment_total_minor)
    && payload.presentment_total_minor >= 0
    ? payload.presentment_total_minor
    : undefined;

  const orderTaxLines = mapTaxLines(payload.tax_lines ?? payload.taxLines);

  const body: Record<string, unknown> = {
    sourceIdentifier: sourceId,
    ...(nonEmptyText(record.order_name) ? { name: nonEmptyText(record.order_name) } : {}),
    email,
    phone: nonEmptyText(payload.phone),
    currency: currencyRaw,
    processedAt,
    financialStatus: financialRaw,
    ...(taxesIncluded !== undefined ? { taxesIncluded } : {}),
    ...(nonEmptyText(record.fulfillment_status) ? { fulfillmentStatus: nonEmptyText(record.fulfillment_status)!.toUpperCase() } : {}),
    cancelledAt: record.cancelled_at,
    closedAt: record.closed_at,
    note: nonEmptyText(record.note),
    tags: parseTags(record.tags) ?? [],
    lineItems,
    fulfillments,
    refunds,
    totalMinor: record.total_minor,
    ...(record.subtotal_minor !== null ? { subtotalMinor: record.subtotal_minor } : {}),
    shippingMinor: minorAsNumber(shippingBig),
    taxMinor: minorAsNumber(taxBig),
    discountMinor: minorAsNumber(discountBig),
    ...(shippingLines[0]?.title ? { shippingTitle: shippingLines[0].title } : {}),
    ...(shippingLines.length > 0 ? { shippingLines } : {}),
    ...(orderTaxLines.length > 0 ? { taxLines: orderTaxLines } : {}),
    ...(discountCodes.length > 0 ? { discountCodes } : {}),
    ...(presentmentCurrency ? { presentmentCurrency } : {}),
    ...(presentmentTotalMinor !== undefined ? { presentmentTotalMinor } : {}),
    shippingAddress: parseAddress(payload.shipping_address ?? payload.shippingAddress),
    billingAddress: parseAddress(payload.billing_address ?? payload.billingAddress),
    ...(nonEmptyText(payload.source_name ?? payload.sourceName) ? { sourceName: nonEmptyText(payload.source_name ?? payload.sourceName) } : {}),
  };

  const MAX_INT32 = 2_147_483_647;
  if (record.order_number !== null && record.order_number > 0 && record.order_number <= MAX_INT32) {
    body.number = record.order_number;
  } else {
    const digits = /\d+/.exec(record.order_name ?? "");
    const parsedNum = digits ? Number(digits[0]) : 0;
    if (Number.isInteger(parsedNum) && parsedNum > 0 && parsedNum <= MAX_INT32) body.number = parsedNum;
  }

  const metafields = parseMetafields(payload.metafields);
  return {
    ref: nonEmptyText(record.order_name) ?? sourceId,
    body,
    ...(metafields.length ? { metafields } : {}),
    warnings,
  };
}

// ---- Monotonic watermark & GDPR / deletion checks ----------------------------------------------

export function parseEpochMs(value: unknown): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value !== "string" || !value.trim()) return null;
  const normalized = parseOptionalTimestamp(value);
  if (!normalized) return null;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function maxTimestampMs(values: readonly unknown[]): number | null {
  let max: number | null = null;
  for (const val of values) {
    const ms = parseEpochMs(val);
    if (ms !== null && (max === null || ms > max)) max = ms;
  }
  return max;
}

function responseError(res: ApiResponse, method: string, path: string): Error {
  const detail = isRecord(res.json) && typeof res.json.error === "string" ? res.json.error : `HTTP ${res.status}`;
  return new Error(`${method} ${path}: ${detail}`);
}

async function inspectExistingCustomer(
  api: Api,
  sourceId: string | null,
  email: string,
): Promise<{ exists: boolean; redacted: boolean; watermarkMs: number | null }> {
  let bySource: JsonRecord | null = null;
  if (sourceId) {
    const res = await api.call("GET", `/imports/customer?sourceId=${encodeURIComponent(sourceId)}`);
    if (res.status !== 200) throw new Error(`Customer lookup failed (HTTP ${res.status})`);
    bySource = isRecord(res.json?.customer) ? res.json.customer : null;
  }

  const emailRes = await api.call("GET", `/customers?email=${encodeURIComponent(email)}`);
  if (emailRes.status !== 200) throw new Error(`Customer lookup failed (HTTP ${emailRes.status})`);
  const byEmail: JsonRecord | null = isRecord(emailRes.json?.customer) ? emailRes.json.customer : null;

  const found = byEmail?.redacted === true ? byEmail : bySource ?? byEmail;
  if (!found) return { exists: false, redacted: false, watermarkMs: null };
  if (found.redacted === true) return { exists: true, redacted: true, watermarkMs: null };

  const timestamps: unknown[] = [
    found.sourceUpdatedAt,
    found.source_updated_at,
    found.updatedAt,
    found.updated_at,
    found.marketingConsentAt,
    isRecord(found.emailMarketingConsent) ? found.emailMarketingConsent.consentUpdatedAt : null,
    isRecord(found.smsMarketingConsent) ? found.smsMarketingConsent.consentUpdatedAt : null,
  ];

  const hasExplicitUpdated = found.sourceUpdatedAt !== undefined
    || found.source_updated_at !== undefined
    || found.updatedAt !== undefined
    || found.updated_at !== undefined;

  if (!hasExplicitUpdated && typeof found.id === "string" && found.id.length > 0) {
    const detailRes = await api.call("GET", `/customers/${encodeURIComponent(found.id)}`);
    if (detailRes.status === 200 && isRecord(detailRes.json)) {
      if (detailRes.json.redacted === true) return { exists: true, redacted: true, watermarkMs: null };
      timestamps.push(
        detailRes.json.sourceUpdatedAt,
        detailRes.json.source_updated_at,
        detailRes.json.updatedAt,
        detailRes.json.updated_at,
        isRecord(detailRes.json.emailMarketingConsent) ? detailRes.json.emailMarketingConsent.consentUpdatedAt : null,
        isRecord(detailRes.json.smsMarketingConsent) ? detailRes.json.smsMarketingConsent.consentUpdatedAt : null,
      );
    } else if (detailRes.status !== 404) {
      throw new Error(`Customer detail lookup failed (HTTP ${detailRes.status})`);
    }
  }

  return { exists: true, redacted: false, watermarkMs: maxTimestampMs(timestamps) };
}

async function inspectExistingOrder(
  api: Api,
  sourceId: string,
  email: string | null,
): Promise<{ exists: boolean; redactedCustomer: boolean; watermarkMs: number | null }> {
  const res = await api.call("GET", `/orders-by-source/${encodeURIComponent(sourceId)}`);
  if (res.status !== 200) throw responseError(res, "GET", `/orders-by-source/${sourceId}`);
  const found: JsonRecord | null = isRecord(res.json?.order) ? res.json.order : null;

  if (!found) {
    if (email) {
      const custRes = await api.call("GET", `/customers?email=${encodeURIComponent(email)}`);
      if (custRes.status !== 200) throw new Error(`Customer lookup failed (HTTP ${custRes.status})`);
      if (isRecord(custRes.json?.customer) && custRes.json.customer.redacted === true) {
        return { exists: false, redactedCustomer: true, watermarkMs: null };
      }
    }
    return { exists: false, redactedCustomer: false, watermarkMs: null };
  }

  const bodyObj = isRecord(found.body) ? found.body : null;
  const timestamps: unknown[] = [
    found.sourceUpdatedAt,
    found.source_updated_at,
    found.updatedAt,
    found.updated_at,
    found.placedAt,
    found.created,
    bodyObj?.sourceUpdatedAt,
    bodyObj?.updatedAt,
  ];

  const hasExplicitUpdated = found.sourceUpdatedAt !== undefined
    || found.source_updated_at !== undefined
    || found.updatedAt !== undefined
    || found.updated_at !== undefined;

  if (!hasExplicitUpdated && typeof found.id === "string" && found.id.length > 0) {
    const detailRes = await api.call("GET", `/orders/${encodeURIComponent(found.id)}`);
    if (detailRes.status === 200 && isRecord(detailRes.json)) {
      const orderObj = isRecord(detailRes.json.order) ? detailRes.json.order : detailRes.json;
      timestamps.push(
        orderObj.sourceUpdatedAt,
        orderObj.source_updated_at,
        orderObj.updatedAt,
        orderObj.updated_at,
        orderObj.placedAt,
        orderObj.created,
      );
    } else if (detailRes.status !== 404) {
      throw responseError(detailRes, "GET", `/orders/${found.id}`);
    }
  }

  return { exists: true, redactedCustomer: false, watermarkMs: maxTimestampMs(timestamps) };
}

// ---- Streaming line iterator & batch runner ----------------------------------------------------

function isReadableStream(value: unknown): value is NodeJS.ReadableStream {
  return typeof value === "object" && value !== null && typeof (value as { pipe?: unknown }).pipe === "function";
}

async function* iterateLines(
  input: string | Iterable<string> | AsyncIterable<string> | NodeJS.ReadableStream,
): AsyncGenerator<string> {
  if (typeof input === "string") {
    for (const line of input.split(/\r?\n/)) yield line;
    return;
  }
  if (isReadableStream(input)) {
    const rl = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of rl) yield line;
    } finally {
      rl.close();
    }
    return;
  }
  if (Symbol.asyncIterator in input) {
    for await (const line of input) yield line;
    return;
  }
  for (const line of input) yield line;
}

type PendingBatch = {
  customers: Array<{ line: number; draft: CustomerDraft }>;
  orders: Array<{ line: number; draft: OrderDraft }>;
};

const MAX_BULK_RECORDS_PER_REQUEST = 1000;
const MAX_BULK_PAYLOAD_BYTES = Math.floor(9.5 * 1024 * 1024);

function buildBulkImportPath(dryRun: boolean, defaultCurrency?: string): string {
  const params = new URLSearchParams();
  if (dryRun) params.set("dryRun", "1");
  if (defaultCurrency) params.set("defaultCurrency", defaultCurrency);
  const query = params.toString();
  return query ? `/import/canonical-ndjson?${query}` : "/import/canonical-ndjson";
}

function accumulateBulkResponse(
  summary: CanonicalImportSummary,
  body: unknown,
  lineNumbers: readonly number[],
): void {
  if (!isRecord(body)) throw new Error("POST /import/canonical-ndjson returned a non-object response");
  summary.accepted += typeof body.accepted === "number" ? body.accepted : 0;
  summary.created += typeof body.created === "number" ? body.created : 0;
  summary.updated += typeof body.updated === "number" ? body.updated : 0;
  summary.unchanged += typeof body.unchanged === "number" ? body.unchanged : 0;
  summary.skippedStale += typeof body.skippedStale === "number" ? body.skippedStale : 0;
  summary.skippedDeleted += typeof body.skippedDeleted === "number" ? body.skippedDeleted : 0;
  summary.rejected += typeof body.rejected === "number" ? body.rejected : 0;
  if (Array.isArray(body.errors)) {
    for (const rawErr of body.errors) {
      if (!isRecord(rawErr)) continue;
      const batchLine = typeof rawErr.line === "number" && Number.isInteger(rawErr.line) ? rawErr.line : 0;
      const originalLine = batchLine >= 1 && batchLine <= lineNumbers.length ? lineNumbers[batchLine - 1]! : batchLine;
      summary.errors.push({
        line: originalLine,
        kind: typeof rawErr.kind === "string" ? rawErr.kind : "source",
        ref: typeof rawErr.ref === "string" ? rawErr.ref : `line ${originalLine}`,
        message: redactCanonicalErrorPii(typeof rawErr.message === "string" ? rawErr.message : "bulk import error"),
      });
    }
  }
}

/**
 * Streams `archway.migration.v1` NDJSON lines, validates schema conformance, enforces monotonic
 * `source_updated_at` watermark protection and GDPR/deleted skip rules, and posts batches to
 * `POST /import/canonical-ndjson` (falling back gracefully to legacy per-record REST on 404/405).
 */
export async function importCanonicalNdjson(
  input: string | Iterable<string> | AsyncIterable<string> | NodeJS.ReadableStream,
  options: CanonicalNdjsonImportOptions,
): Promise<CanonicalImportSummary> {
  const batchSize = options.batchSize ?? 500;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("batchSize must be a positive integer");
  }
  const defaultCurrency = options.defaultCurrency?.trim().toUpperCase();
  if (defaultCurrency !== undefined && !CURRENCY_PATTERN.test(defaultCurrency)) {
    throw new Error("defaultCurrency must be a 3-letter ISO currency code");
  }

  const dryRun = options.dryRun === true;
  const by = options.by?.trim() || "canonical-ndjson-backfill";
  const recordRun = options.record === true;
  let bulkEnabled = options.useBulkEndpoint !== undefined
    ? options.useBulkEndpoint
    : typeof options.api.callRaw === "function";
  const bulkBatchLimit = Math.min(batchSize, MAX_BULK_RECORDS_PER_REQUEST);
  const bulkPath = buildBulkImportPath(dryRun, defaultCurrency);

  const summary: CanonicalImportSummary = {
    accepted: 0,
    created: 0,
    updated: 0,
    unchanged: 0,
    skippedStale: 0,
    skippedDeleted: 0,
    rejected: 0,
    errors: [],
  };

  // Tracks highest accepted timestamp per entity key across the stream to prevent out-of-order regressions within a file.
  const inRunWatermarks = new Map<string, number>();

  let batch: PendingBatch = { customers: [], orders: [] };
  const batchCount = () => batch.customers.length + batch.orders.length;

  const flushLegacyBatch = async () => {
    if (batchCount() === 0) return;
    const current = batch;
    batch = { customers: [], orders: [] };

    const drafts = emptyDrafts();
    for (const entry of current.customers) drafts.customers.push(entry.draft);
    for (const entry of current.orders) drafts.orders.push(entry.draft);

    const report = await runImport(drafts, {
      api: options.api,
      dryRun,
      by,
      shopCurrency: defaultCurrency,
      format: "bulk_jsonl",
      record: recordRun,
      liveEvents: false,
      onProgress: options.onProgress,
    });

    const customerLineByRef = new Map<string, number>();
    for (const entry of current.customers) customerLineByRef.set(entry.draft.ref, entry.line);

    let customerIdx = 0;
    let orderIdx = 0;
    for (const item of report.items) {
      if (item.kind === "customer") {
        const meta = current.customers[customerIdx++];
        const line = meta?.line ?? 0;
        if (item.action === "create") summary.created++;
        else if (item.action === "update") summary.updated++;
        else if (item.action === "unchanged") summary.unchanged++;
        else if (item.action === "skip") {
          if ((item.detail ?? "").toLowerCase().includes("redacted")) summary.skippedDeleted++;
          else summary.skippedStale++;
        } else if (item.action === "error") {
          summary.errors.push({ line, kind: "customer", ref: item.ref, message: redactCanonicalErrorPii(item.detail ?? "customer import failed") });
        }
      } else if (item.kind === "order") {
        const meta = current.orders[orderIdx++];
        const line = meta?.line ?? 0;
        if (item.action === "create") summary.created++;
        else if (item.action === "update") summary.updated++;
        else if (item.action === "unchanged") summary.unchanged++;
        else if (item.action === "skip") {
          if ((item.detail ?? "").toLowerCase().includes("redacted")) summary.skippedDeleted++;
          else summary.skippedStale++;
        } else if (item.action === "error") {
          summary.errors.push({ line, kind: "order", ref: item.ref, message: redactCanonicalErrorPii(item.detail ?? "order import failed") });
        }
      } else if (item.action === "error") {
        const line = customerLineByRef.get(item.ref) ?? 0;
        summary.errors.push({ line, kind: item.kind, ref: item.ref, message: redactCanonicalErrorPii(item.detail ?? "import item failed") });
      }
    }
  };

  const processLegacyLine = async (rawLine: string, lineNumber: number) => {
    const parsed = parseCanonicalNdjsonLine(rawLine, lineNumber);
    if (!parsed.ok) {
      summary.rejected++;
      summary.errors.push(parsed.error);
      return;
    }

    const record = parsed.record;

    // Respect explicit tombstones before requiring Commerce-specific active fields (e.g. email).
    if (record.is_deleted) {
      summary.accepted++;
      summary.skippedDeleted++;
      return;
    }

    const incomingMs = parseEpochMs(record.source_updated_at) ?? parseEpochMs(record.source_created_at);

    if (record.entity_type === "customer") {
      let draft: CustomerDraft;
      try {
        draft = canonicalCustomerToDraft(record);
      } catch (error) {
        summary.rejected++;
        summary.errors.push({
          line: lineNumber,
          kind: "customer",
          ref: `${record.source_system}:${record.external_id}`,
          message: redactCanonicalErrorPii(error instanceof Error ? error.message : String(error)),
        });
        return;
      }

      summary.accepted++;

      const keys = [`customer:email:${draft.email}`];
      if (draft.sourceId) keys.push(`customer:shopify:${draft.sourceId}`);
      const seenMs = maxTimestampMs(keys.map((k) => {
        const v = inRunWatermarks.get(k);
        return v !== undefined ? new Date(v) : null;
      }));

      let existing: { exists: boolean; redacted: boolean; watermarkMs: number | null };
      try {
        existing = await inspectExistingCustomer(options.api, draft.sourceId, draft.email);
      } catch (error) {
        summary.errors.push({
          line: lineNumber,
          kind: "customer",
          ref: draft.ref,
          message: redactCanonicalErrorPii(error instanceof Error ? error.message : String(error)),
        });
        return;
      }

      if (existing.redacted) {
        summary.skippedDeleted++;
        return;
      }

      const watermarkMs = maxTimestampMs([
        existing.watermarkMs !== null ? new Date(existing.watermarkMs) : null,
        seenMs !== null ? new Date(seenMs) : null,
      ]);

      if (incomingMs !== null && watermarkMs !== null && watermarkMs > incomingMs) {
        summary.skippedStale++;
        return;
      }

      if (incomingMs !== null) {
        for (const k of keys) {
          const prev = inRunWatermarks.get(k);
          if (prev === undefined || incomingMs > prev) inRunWatermarks.set(k, incomingMs);
        }
      }

      batch.customers.push({ line: lineNumber, draft });
    } else {
      let draft: OrderDraft;
      try {
        draft = canonicalOrderToDraft(record, defaultCurrency);
      } catch (error) {
        summary.rejected++;
        summary.errors.push({
          line: lineNumber,
          kind: "order",
          ref: `${record.source_system}:${record.external_id}`,
          message: redactCanonicalErrorPii(error instanceof Error ? error.message : String(error)),
        });
        return;
      }

      summary.accepted++;

      const sourceId = String(draft.body.sourceIdentifier);
      const orderKey = `order:shopify:${sourceId}`;
      const seenRaw = inRunWatermarks.get(orderKey);
      const seenMs = seenRaw !== undefined ? seenRaw : null;
      const orderEmail = typeof draft.body.email === "string" ? draft.body.email : null;

      let existing: { exists: boolean; redactedCustomer: boolean; watermarkMs: number | null };
      try {
        existing = await inspectExistingOrder(options.api, sourceId, orderEmail);
      } catch (error) {
        summary.errors.push({
          line: lineNumber,
          kind: "order",
          ref: draft.ref,
          message: redactCanonicalErrorPii(error instanceof Error ? error.message : String(error)),
        });
        return;
      }

      if (existing.redactedCustomer) {
        summary.skippedDeleted++;
        return;
      }

      const watermarkMs = maxTimestampMs([
        existing.watermarkMs !== null ? new Date(existing.watermarkMs) : null,
        seenMs !== null ? new Date(seenMs) : null,
      ]);

      if (incomingMs !== null && watermarkMs !== null && watermarkMs > incomingMs) {
        summary.skippedStale++;
        return;
      }

      if (incomingMs !== null && (seenRaw === undefined || incomingMs > seenRaw)) {
        inRunWatermarks.set(orderKey, incomingMs);
      }

      batch.orders.push({ line: lineNumber, draft });
    }

    if (batchCount() >= batchSize) {
      await flushLegacyBatch();
    }
  };

  let bulkLines: Array<{ line: number; raw: string }> = [];
  let bulkBytes = 0;

  const flushBulkBatch = async () => {
    if (bulkLines.length === 0) return;
    const current = bulkLines;
    bulkLines = [];
    bulkBytes = 0;

    const lineNumbers = current.map((entry) => entry.line);
    let res: ApiResponse;
    if (typeof options.api.callRaw === "function") {
      const payload = current.map((entry) => entry.raw).join("\n");
      res = await options.api.callRaw("POST", bulkPath, payload, "application/x-ndjson");
    } else {
      const records = current.map((entry) => {
        try { return JSON.parse(entry.raw); } catch { return entry.raw; }
      });
      res = await options.api.call("POST", bulkPath, { records });
    }

    if (res.status === 404 || res.status === 405) {
      bulkEnabled = false;
      for (const entry of current) {
        await processLegacyLine(entry.raw, entry.line);
      }
      return;
    }

    if (res.status !== 200) {
      const err = responseError(res, "POST", bulkPath);
      throw new Error(redactCanonicalErrorPii(err.message));
    }

    accumulateBulkResponse(summary, res.json, lineNumbers);
  };

  let lineNumber = 0;
  for await (const rawLine of iterateLines(input)) {
    lineNumber++;
    if (!rawLine.trim()) continue;
    const cleaned = lineNumber === 1 ? rawLine.replace(/^\uFEFF/, "") : rawLine;

    if (bulkEnabled) {
      const lineBytes = Buffer.byteLength(cleaned, "utf8") + (bulkLines.length > 0 ? 1 : 0);
      if (bulkLines.length > 0 && (bulkLines.length >= bulkBatchLimit || bulkBytes + lineBytes > MAX_BULK_PAYLOAD_BYTES)) {
        await flushBulkBatch();
      }
      if (bulkEnabled) {
        bulkLines.push({ line: lineNumber, raw: cleaned });
        bulkBytes += Buffer.byteLength(cleaned, "utf8") + (bulkLines.length > 1 ? 1 : 0);
        if (bulkLines.length >= bulkBatchLimit || bulkBytes >= MAX_BULK_PAYLOAD_BYTES) {
          await flushBulkBatch();
        }
        continue;
      }
    }

    await processLegacyLine(cleaned, lineNumber);
  }

  if (bulkEnabled) {
    await flushBulkBatch();
  }
  await flushLegacyBatch();
  return summary;
}

/**
 * Convenience wrapper that streams an `archway.migration.v1` NDJSON file from disk line-by-line
 * without buffering the entire file into memory.
 */
export async function importCanonicalNdjsonFile(
  filePath: string,
  options: CanonicalNdjsonImportOptions,
): Promise<CanonicalImportSummary> {
  const stream = createReadStream(filePath, { encoding: "utf8" });
  return importCanonicalNdjson(stream, options);
}
