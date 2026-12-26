/**
 * Single authoritative declarative configuration service (`archway.commerce.config.v1`)
 * for Archway Commerce. Both HTTP/Console admin endpoints and `createCommerceConfigAdapter`
 * invoke this module so there is one canonical validation, export, diff, and transactional
 * apply authority backed by PostgreSQL tenant RLS and advisory transaction locks.
 */
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { sanitizeRichText, WriteError } from "../admin/input.ts";
import {
  createRate,
  createZone,
  deleteRate,
  deleteZone,
  updateRate,
  updateZone,
} from "../admin/pricing.ts";
import { rateInput, zoneInput } from "../admin/pricing-input.ts";
import { parseCheckoutBlocks } from "../checkout/blocks.ts";
import type { CheckoutBlock } from "../checkout/blocks.ts";
import { DEFAULT_THEME, parseTheme } from "../checkout/theme.ts";
import type { CheckoutTheme } from "../checkout/theme.ts";
import { POLICY_TYPES, policyInput, setPolicy } from "../content/blog.ts";
import { brandInput, setBrand } from "../content/data.ts";
import { withTx } from "../db/client.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import {
  configApplyReceipts,
  exchangeRates,
  shippingRates,
  shippingZones,
  shopPolicies,
  shops,
} from "../db/schema.ts";
import {
  createMarket,
  deleteMarket,
  parseMarketInput,
  setExchangeRate,
  updateMarket,
} from "../markets/admin.ts";
import { formatRate, parseRate } from "../markets/convert.ts";
import { readMarkets } from "../markets/store.ts";
import type { Market } from "../markets/store.ts";
import { isNotificationHandle, NOTIFICATION_CATALOGUE } from "../notifications/catalogue.ts";
import type { NotificationHandle } from "../notifications/catalogue.ts";
import { COPY_FIELDS, parseCopyField } from "../notifications/copy.ts";
import {
  listNotifications,
  notificationUpdateInput,
  revertNotification,
  updateNotification,
} from "../notifications/service.ts";
import type { NotificationView } from "../notifications/service.ts";
import { readCheckoutBlocks, saveCheckoutBlocks } from "../shop/checkout-blocks.ts";
import { readCheckoutTheme, saveCheckoutTheme } from "../shop/checkout-theme.ts";
import {
  shopDetailsInput,
  UNIT_SYSTEMS,
  updateShopDetails,
  WEIGHT_UNITS,
} from "../shop/details.ts";
import type { Address } from "../shop/details.ts";
import {
  CHECKOUT_SPECS,
  checkoutDefaults,
  checkoutSettingsInput,
  readCheckoutSettings,
  saveCheckoutSettings,
} from "../shop/preferences.ts";
import type { CheckoutSettings } from "../shop/preferences.ts";
import {
  assertConfigSchemaAndVersion,
  assertNoAdapterSecrets,
  ConfigAdapterError,
  isSafeNonEmptyString,
  safeStringEquals,
} from "./config-adapter-kit.ts";
import {
  canonicalJsonStringify,
  compareCodePoints,
  computeConfigContentSha256,
  DEFAULT_SAFETY_MAX_DEPTH,
  FORBIDDEN_OBJECT_KEYS,
  hasLoneSurrogate,
  internalSha256Hex,
  isPlainObject,
  SHA256_HEX_PATTERN,
} from "./config-adapter-kit-internal.ts";

export const COMMERCE_APP_SLUG = "commerce" as const;
export const COMMERCE_CONFIG_V1_SCHEMA_ID = "archway.commerce.config.v1" as const;
export const COMMERCE_CONFIG_V1_SCHEMA_VERSION = "1" as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CURRENCY_CODE_PATTERN = /^[A-Z]{3}$/;
const DECIMAL_RATE_PATTERN = /^\d+(\.\d+)?$/;
const MINOR_AMOUNT_PATTERN = /^\d{1,16}$/;

const POLICY_KIND_TO_TYPE = new Map<string, keyof typeof POLICY_TYPES>(
  (Object.entries(POLICY_TYPES) as Array<[keyof typeof POLICY_TYPES, (typeof POLICY_TYPES)[keyof typeof POLICY_TYPES]]>).map(
    ([type, def]) => [def.kind, type],
  ),
);

const ALLOWED_TOP_KEYS = new Set(["schema", "schema_version", "content_sha256", "resources"]);
const ALLOWED_RESOURCE_KEYS = new Set([
  "shop",
  "brand",
  "checkoutTheme",
  "checkoutSettings",
  "checkoutBlocks",
  "policies",
  "notifications",
  "shippingRates",
  "markets",
  "exchangeRates",
]);

const SHOP_ALLOWED_KEYS = new Set([
  "name",
  "email",
  "contactEmail",
  "ianaTimezone",
  "address",
  "unitSystem",
  "weightUnit",
  "orderNumberFormatPrefix",
  "orderNumberFormatSuffix",
]);

const BRAND_ALLOWED_KEYS = new Set([
  "slogan",
  "shortDescription",
  "logoUrl",
  "squareLogoUrl",
  "coverUrl",
]);

const SHIPPING_RATE_ALLOWED_KEYS = new Set([
  "name",
  "kind",
  "amountMinor",
  "minWeightGrams",
  "maxWeightGrams",
  "minSubtotalMinor",
  "maxSubtotalMinor",
  "freeOverMinor",
  "active",
]);

export interface CommerceConfigV1Shop {
  readonly name: string;
  readonly email: string | null;
  readonly contactEmail: string | null;
  readonly ianaTimezone: string | null;
  readonly address: Address | null;
  readonly unitSystem: (typeof UNIT_SYSTEMS)[number];
  readonly weightUnit: (typeof WEIGHT_UNITS)[number];
  readonly orderNumberFormatPrefix: string;
  readonly orderNumberFormatSuffix: string;
}

export interface CommerceConfigV1Brand {
  readonly slogan: string | null;
  readonly shortDescription: string | null;
  readonly logoUrl: string | null;
  readonly squareLogoUrl: string | null;
  readonly coverUrl: string | null;
}

export interface CommerceConfigV1Policy {
  readonly type: keyof typeof POLICY_TYPES;
  readonly body: string;
}

export interface CommerceConfigV1Notification {
  readonly enabled: boolean;
  readonly subject: string;
  readonly heading: string | null;
  readonly introText: string | null;
  readonly ctaLabel: string | null;
  readonly footerText: string | null;
}

export interface CommerceConfigV1ShippingRate {
  readonly name: string;
  readonly kind: "flat" | "weight" | "price";
  readonly amountMinor: string;
  readonly minWeightGrams: number | null;
  readonly maxWeightGrams: number | null;
  readonly minSubtotalMinor: string | null;
  readonly maxSubtotalMinor: string | null;
  readonly freeOverMinor: string | null;
  readonly active: boolean;
}

export interface CommerceConfigV1ShippingZone {
  readonly name: string;
  readonly countries: readonly string[];
  readonly regions: readonly string[];
  readonly active: boolean;
  readonly rates: readonly CommerceConfigV1ShippingRate[];
}

export interface CommerceConfigV1Market {
  readonly handle: string;
  readonly name: string;
  readonly regions: readonly string[];
  readonly baseCurrency: string;
  readonly roundingEnabled: boolean;
  readonly enabled: boolean;
}

export interface CommerceConfigV1ExchangeRate {
  readonly quoteCurrency: string;
  readonly rate: string;
}

export interface CommerceConfigV1Resources {
  readonly shop: CommerceConfigV1Shop;
  readonly brand: CommerceConfigV1Brand;
  readonly checkoutTheme: CheckoutTheme;
  readonly checkoutSettings: Omit<CheckoutSettings, "version">;
  readonly checkoutBlocks: readonly CheckoutBlock[];
  readonly policies: readonly CommerceConfigV1Policy[];
  readonly notifications: Readonly<Record<string, CommerceConfigV1Notification>>;
  readonly shippingRates: {
    readonly zones: readonly CommerceConfigV1ShippingZone[];
  };
  readonly markets: readonly CommerceConfigV1Market[];
  readonly exchangeRates: readonly CommerceConfigV1ExchangeRate[];
}

export interface CommerceConfigV1ResourcesPartial {
  readonly shop?: Partial<CommerceConfigV1Shop>;
  readonly brand?: Partial<CommerceConfigV1Brand>;
  readonly checkoutTheme?: CheckoutTheme;
  readonly checkoutSettings?: Partial<Omit<CheckoutSettings, "version">>;
  readonly checkoutBlocks?: readonly CheckoutBlock[];
  readonly policies?: readonly CommerceConfigV1Policy[];
  readonly notifications?: Readonly<Record<string, CommerceConfigV1Notification>>;
  readonly shippingRates?: {
    readonly zones: readonly CommerceConfigV1ShippingZone[];
  };
  readonly markets?: readonly CommerceConfigV1Market[];
  readonly exchangeRates?: readonly CommerceConfigV1ExchangeRate[];
}

export interface CommerceConfigV1Envelope {
  readonly schema: typeof COMMERCE_CONFIG_V1_SCHEMA_ID;
  readonly schema_version: typeof COMMERCE_CONFIG_V1_SCHEMA_VERSION;
  readonly content_sha256: string;
  readonly resources: CommerceConfigV1Resources;
}

export interface CommerceConfigV1PartialEnvelope {
  readonly schema: typeof COMMERCE_CONFIG_V1_SCHEMA_ID;
  readonly schema_version: typeof COMMERCE_CONFIG_V1_SCHEMA_VERSION;
  readonly content_sha256: string;
  readonly resources: CommerceConfigV1ResourcesPartial;
}

export type CommerceConfigDocument = CommerceConfigV1Envelope | CommerceConfigV1PartialEnvelope;

export type CommerceConfigResourceType =
  | "shop"
  | "brand"
  | "checkoutTheme"
  | "checkoutSettings"
  | "checkoutBlocks"
  | "policies"
  | "notifications"
  | "shippingZones"
  | "shippingRates"
  | "markets"
  | "exchangeRates";

export interface CommerceConfigV1DiffOperation {
  readonly resource_type: CommerceConfigResourceType;
  readonly key: string;
  readonly action: "create" | "update" | "delete" | "unchanged";
  readonly changed_fields: readonly string[];
  readonly zone_name?: string;
  readonly rate_name?: string;
}

export function shippingRateOperationKey(zoneName: string, rateName: string): string {
  return JSON.stringify([zoneName, rateName]);
}

function operationLookupKey(resourceType: CommerceConfigResourceType, key: string): string {
  return JSON.stringify([resourceType, key]);
}

export interface CommerceConfigV1DiffPlan {
  readonly schema: typeof COMMERCE_CONFIG_V1_SCHEMA_ID;
  readonly schema_version: typeof COMMERCE_CONFIG_V1_SCHEMA_VERSION;
  readonly base_revision: string;
  readonly desired_revision: string;
  readonly base_content_sha256: string;
  readonly desired_content_sha256: string;
  readonly plan_hash: string;
  readonly prune: boolean;
  readonly in_sync: boolean;
  readonly has_changes: boolean;
  readonly summary: {
    readonly create: number;
    readonly update: number;
    readonly delete: number;
    readonly unchanged: number;
  };
  readonly operations: readonly CommerceConfigV1DiffOperation[];
}

export interface CommerceConfigV1ApplyReceipt {
  readonly schema: typeof COMMERCE_CONFIG_V1_SCHEMA_ID;
  readonly schema_version: typeof COMMERCE_CONFIG_V1_SCHEMA_VERSION;
  readonly applied: boolean;
  readonly dry_run: boolean;
  readonly prune: boolean;
  readonly idempotent_replay: boolean;
  readonly before_revision: string;
  readonly after_revision: string;
  readonly before_content_sha256: string;
  readonly after_content_sha256: string;
  readonly plan_hash: string;
  readonly plan: CommerceConfigV1DiffPlan;
  readonly applied_counts: Readonly<Record<string, number>>;
  readonly applied_at: string;
}

export interface CommerceConfigApplyOptions {
  readonly dryRun?: boolean;
  readonly prune?: boolean;
  readonly expectedRevision?: string;
  readonly planHash?: string;
  readonly idempotencyKey?: string;
  readonly actorId?: string;
  readonly actorKind?: "person" | "agent";
  readonly destructiveAuthorization?: { readonly authorized: boolean };
  readonly onPlanned?: (reconstructed: {
    readonly current: CommerceConfigV1Envelope;
    readonly plan: CommerceConfigV1DiffPlan;
  }) => void;
  readonly now?: () => Date;
}

export interface CommerceConfigApplyOutcome {
  readonly receipt: CommerceConfigV1ApplyReceipt;
  readonly effectiveConfig: CommerceConfigV1Envelope;
}

function assertOrgUuid(orgId: string): string {
  if (!isSafeNonEmptyString(orgId) || !UUID_PATTERN.test(orgId)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "Organization id must be a valid UUID.");
  }
  return orgId.toLowerCase();
}

export function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if (value === null || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      deepFreeze(value[i], seen);
    }
  } else {
    for (const key of Object.getOwnPropertyNames(value)) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (desc && desc.get === undefined && desc.set === undefined) {
        deepFreeze(desc.value, seen);
      }
    }
  }
  return Object.freeze(value);
}

export function commerceConfigRevisionFromSha256(contentSha256: string): string {
  return `cfg_${contentSha256.slice(0, 16)}`;
}

export function computeCommerceConfigV1Sha256(
  resources: CommerceConfigV1Resources | CommerceConfigV1ResourcesPartial,
): string {
  return computeConfigContentSha256({
    schema: COMMERCE_CONFIG_V1_SCHEMA_ID,
    schema_version: COMMERCE_CONFIG_V1_SCHEMA_VERSION,
    resources,
  });
}

export function computeCommerceConfigV1PlanHash(input: {
  readonly base_revision: string;
  readonly desired_content_sha256: string;
  readonly prune: boolean;
  readonly operations: readonly CommerceConfigV1DiffOperation[];
}): string {
  return `sha256:${internalSha256Hex(canonicalJsonStringify(input))}`;
}

function assertSafeJsonTree(value: unknown, depth = 0, seen = new Set<object>()): void {
  if (depth > DEFAULT_SAFETY_MAX_DEPTH) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      "Config document exceeds maximum allowed nesting depth.",
    );
  }
  if (typeof value === "string") {
    if (hasLoneSurrogate(value)) {
      throw new ConfigAdapterError(
        "VALIDATION_FAILED",
        "Config document contains invalid Unicode lone surrogate characters.",
      );
    }
    return;
  }
  if (value === null || value === undefined || typeof value !== "object") {
    return;
  }
  if (seen.has(value)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "Config document contains circular references.");
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const desc = Object.getOwnPropertyDescriptor(value, i);
        if (!desc || desc.get !== undefined || desc.set !== undefined) {
          throw new ConfigAdapterError("VALIDATION_FAILED", "Config document contains invalid array entries.");
        }
        assertSafeJsonTree(desc.value, depth + 1, seen);
      }
      return;
    }
    if (!isPlainObject(value)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Config document must contain only plain JSON objects.");
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new ConfigAdapterError("VALIDATION_FAILED", "Config document contains a forbidden object key.");
      }
      if (hasLoneSurrogate(key)) {
        throw new ConfigAdapterError(
          "VALIDATION_FAILED",
          "Config document contains invalid Unicode lone surrogate characters.",
        );
      }
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc || !desc.enumerable || desc.get !== undefined || desc.set !== undefined) {
        throw new ConfigAdapterError("VALIDATION_FAILED", "Config document contains non-enumerable or accessor properties.");
      }
      assertSafeJsonTree(desc.value, depth + 1, seen);
    }
  } finally {
    seen.delete(value);
  }
}

function assertOnlyAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.getOwnPropertyNames(obj)) {
    if (!allowed.has(key)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Config object contains an unknown field.");
    }
  }
}

function defaultCheckoutSettingsBody(): Omit<CheckoutSettings, "version"> {
  const { version: _dropVersion, ...rest } = checkoutDefaults;
  return {
    ...rest,
    emailMarketingPreselectCountries: [...rest.emailMarketingPreselectCountries],
    orderActions: { ...rest.orderActions },
  };
}

function normalizeAddress(addr: Address | null | undefined): Address | null {
  if (addr === null || addr === undefined) return null;
  const out: Record<string, string> = {};
  for (const key of Object.keys(addr).sort(compareCodePoints)) {
    const val = (addr as Record<string, unknown>)[key];
    if (typeof val === "string") {
      out[key] = val;
    }
  }
  return out as Address;
}

function validateAndNormalizeShop(raw: unknown): Partial<CommerceConfigV1Shop> {
  if (!isPlainObject(raw)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.shop must be a plain object.");
  }
  assertOnlyAllowedKeys(raw, SHOP_ALLOWED_KEYS);
  const forValidator: Record<string, unknown> = {};
  let explicitNullEmail = false;
  let explicitNullTimezone = false;
  for (const [k, v] of Object.entries(raw)) {
    if (k === "email" && v === null) {
      explicitNullEmail = true;
      continue;
    }
    if (k === "ianaTimezone" && v === null) {
      explicitNullTimezone = true;
      continue;
    }
    forValidator[k] = v;
  }
  const out: Record<string, unknown> = {};
  if (Object.keys(forValidator).length > 0) {
    try {
      const parsed = shopDetailsInput(forValidator);
      if (parsed.name !== undefined) out.name = parsed.name;
      if (parsed.email !== undefined) out.email = parsed.email;
      if (parsed.contactEmail !== undefined) out.contactEmail = parsed.contactEmail;
      if (parsed.ianaTimezone !== undefined) out.ianaTimezone = parsed.ianaTimezone;
      if (parsed.address !== undefined) out.address = normalizeAddress(parsed.address);
      if (parsed.unitSystem !== undefined) out.unitSystem = parsed.unitSystem;
      if (parsed.weightUnit !== undefined) out.weightUnit = parsed.weightUnit;
      if (parsed.orderNumberFormatPrefix !== undefined) out.orderNumberFormatPrefix = parsed.orderNumberFormatPrefix;
      if (parsed.orderNumberFormatSuffix !== undefined) out.orderNumberFormatSuffix = parsed.orderNumberFormatSuffix;
    } catch {
      throw new ConfigAdapterError("VALIDATION_FAILED", "resources.shop failed validation.");
    }
  }
  if (explicitNullEmail) {
    out.email = null;
  }
  if (explicitNullTimezone) {
    out.ianaTimezone = null;
  }
  return out as Partial<CommerceConfigV1Shop>;
}

function validateAndNormalizeBrand(raw: unknown): Partial<CommerceConfigV1Brand> {
  if (!isPlainObject(raw)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.brand must be a plain object.");
  }
  assertOnlyAllowedKeys(raw, BRAND_ALLOWED_KEYS);
  try {
    const parsed = brandInput(raw);
    const out: Record<string, string | null> = {};
    if (Object.hasOwn(raw, "slogan")) out.slogan = parsed.brandSlogan ?? null;
    if (Object.hasOwn(raw, "shortDescription")) out.shortDescription = parsed.brandShortDescription ?? null;
    if (Object.hasOwn(raw, "logoUrl")) out.logoUrl = parsed.brandLogoUrl ?? null;
    if (Object.hasOwn(raw, "squareLogoUrl")) out.squareLogoUrl = parsed.brandSquareLogoUrl ?? null;
    if (Object.hasOwn(raw, "coverUrl")) out.coverUrl = parsed.brandCoverUrl ?? null;
    return out;
  } catch {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.brand failed validation.");
  }
}

function validateAndNormalizeCheckoutTheme(raw: unknown): CheckoutTheme {
  if (!isPlainObject(raw)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.checkoutTheme must be a plain object.");
  }
  try {
    return parseTheme(raw);
  } catch {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.checkoutTheme failed validation.");
  }
}

function validateAndNormalizeCheckoutSettings(
  raw: unknown,
): Partial<Omit<CheckoutSettings, "version">> {
  if (!isPlainObject(raw)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.checkoutSettings must be a plain object.");
  }
  const allowed = new Set(Object.keys(CHECKOUT_SPECS));
  assertOnlyAllowedKeys(raw, allowed);
  if (Object.keys(raw).length === 0) {
    return {};
  }
  try {
    return checkoutSettingsInput(raw).patch as Partial<Omit<CheckoutSettings, "version">>;
  } catch {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.checkoutSettings failed validation.");
  }
}

function validateAndNormalizeCheckoutBlocks(raw: unknown): readonly CheckoutBlock[] {
  if (!Array.isArray(raw)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.checkoutBlocks must be an array.");
  }
  try {
    return parseCheckoutBlocks(raw);
  } catch {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.checkoutBlocks failed validation.");
  }
}

function validateAndNormalizePolicies(raw: unknown): readonly CommerceConfigV1Policy[] {
  if (!Array.isArray(raw)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.policies must be an array.");
  }
  const seen = new Set<string>();
  const out: CommerceConfigV1Policy[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Each policy entry must be a plain object.");
    }
    let parsed: ReturnType<typeof policyInput>;
    try {
      parsed = policyInput(item);
    } catch {
      throw new ConfigAdapterError("VALIDATION_FAILED", "resources.policies entry failed validation.");
    }
    if (seen.has(parsed.type)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Duplicate policy type in resources.policies.");
    }
    seen.add(parsed.type);
    const trimmed = parsed.bodyHtml.trim();
    if (!trimmed) {
      throw new ConfigAdapterError(
        "VALIDATION_FAILED",
        "resources.policies entries must have non-empty body content; omit the policy and apply with prune to remove it.",
      );
    }
    let sanitized: string;
    try {
      sanitized = sanitizeRichText(parsed.bodyHtml, "page", "body");
    } catch {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Policy body failed sanitization.");
    }
    if (!sanitized.trim()) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Policy body is empty after sanitization.");
    }
    out.push({ type: parsed.type, body: sanitized });
  }
  out.sort((a, b) => compareCodePoints(a.type, b.type));
  return out;
}

function validateAndNormalizeNotifications(
  raw: unknown,
): Readonly<Record<string, CommerceConfigV1Notification>> {
  if (!isPlainObject(raw)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.notifications must be a plain object.");
  }
  const allowedFields = new Set(["enabled", "subject", ...COPY_FIELDS]);
  const out: Record<string, CommerceConfigV1Notification> = {};
  for (const handle of Object.getOwnPropertyNames(raw).sort(compareCodePoints)) {
    if (!isNotificationHandle(handle)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Unknown notification handle in resources.notifications.");
    }
    const spec = NOTIFICATION_CATALOGUE[handle];
    const entry = raw[handle];
    if (!isPlainObject(entry)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Notification entry must be a plain object.");
    }
    assertOnlyAllowedKeys(entry, allowedFields);

    const enabled = entry.enabled === undefined ? spec.defaultEnabled : entry.enabled;
    if (typeof enabled !== "boolean") {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Notification enabled flag must be a boolean.");
    }
    if (!enabled && !spec.canDisable) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Notification cannot be disabled.");
    }

    const rawSubject = entry.subject === undefined ? spec.defaultSubject : entry.subject;
    if (typeof rawSubject !== "string" || rawSubject.includes("\0")) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Notification subject must be a string.");
    }
    const subject = rawSubject.replace(/[\r\n\u2028\u2029]+/g, " ").trim();
    if (!subject || Buffer.byteLength(subject, "utf8") > 2048) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Notification subject is empty or too long.");
    }

    const copyValues: Record<string, string | null> = {
      heading: null,
      introText: null,
      ctaLabel: null,
      footerText: null,
    };
    for (const field of COPY_FIELDS) {
      if (entry[field] === undefined || entry[field] === null) {
        copyValues[field] = null;
        continue;
      }
      if (spec.lockedCopyFields.includes(field) || !spec.copyFields.includes(field)) {
        throw new ConfigAdapterError("VALIDATION_FAILED", "Notification copy field is not editable.");
      }
      try {
        copyValues[field] = parseCopyField(field, entry[field]);
      } catch {
        throw new ConfigAdapterError("VALIDATION_FAILED", "Notification copy field failed validation.");
      }
    }

    // Only retain non-default notification overrides so validate and export converge identically.
    const isDefault =
      enabled === spec.defaultEnabled &&
      subject === spec.defaultSubject &&
      copyValues.heading === null &&
      copyValues.introText === null &&
      copyValues.ctaLabel === null &&
      copyValues.footerText === null;
    if (!isDefault) {
      out[handle] = {
        enabled,
        subject,
        heading: copyValues.heading,
        introText: copyValues.introText,
        ctaLabel: copyValues.ctaLabel,
        footerText: copyValues.footerText,
      };
    }
  }
  return out;
}

function normalizeMinorOrNull(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string" || !MINOR_AMOUNT_PATTERN.test(raw)) {
    throw new ConfigAdapterError(
      "VALIDATION_FAILED",
      "Monetary minor-unit fields must be non-negative integer strings.",
    );
  }
  return BigInt(raw).toString();
}

function validateAndNormalizeShippingRates(raw: unknown): {
  readonly zones: readonly CommerceConfigV1ShippingZone[];
} {
  if (!isPlainObject(raw)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.shippingRates must be a plain object.");
  }
  assertOnlyAllowedKeys(raw, new Set(["zones"]));
  if (!Array.isArray(raw.zones)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.shippingRates.zones must be an array.");
  }
  const seenZones = new Set<string>();
  const zones: CommerceConfigV1ShippingZone[] = [];

  for (const rawZone of raw.zones) {
    if (!isPlainObject(rawZone)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Each shipping zone must be a plain object.");
    }
    assertOnlyAllowedKeys(rawZone, new Set(["name", "countries", "regions", "active", "rates"]));
    let parsedZone: ReturnType<typeof zoneInput>;
    try {
      parsedZone = zoneInput({
        name: rawZone.name,
        countries: rawZone.countries,
        ...(rawZone.regions !== undefined ? { regions: rawZone.regions } : {}),
        ...(rawZone.active !== undefined ? { active: rawZone.active } : {}),
      });
    } catch {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Shipping zone failed validation.");
    }
    if (!parsedZone.name || !parsedZone.countries?.length) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Shipping zone requires name and countries.");
    }
    if (seenZones.has(parsedZone.name)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Duplicate shipping zone name.");
    }
    seenZones.add(parsedZone.name);

    const rawRates = rawZone.rates ?? [];
    if (!Array.isArray(rawRates)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Shipping zone rates must be an array.");
    }
    const seenRates = new Set<string>();
    const rates: CommerceConfigV1ShippingRate[] = [];
    for (const rawRate of rawRates) {
      if (!isPlainObject(rawRate)) {
        throw new ConfigAdapterError("VALIDATION_FAILED", "Each shipping rate must be a plain object.");
      }
      assertOnlyAllowedKeys(rawRate, SHIPPING_RATE_ALLOWED_KEYS);
      const amountMinor = normalizeMinorOrNull(rawRate.amountMinor);
      if (amountMinor === null) {
        throw new ConfigAdapterError("VALIDATION_FAILED", "Shipping rate requires amountMinor as a string.");
      }
      const minSubtotalMinor = normalizeMinorOrNull(rawRate.minSubtotalMinor);
      const maxSubtotalMinor = normalizeMinorOrNull(rawRate.maxSubtotalMinor);
      const freeOverMinor = normalizeMinorOrNull(rawRate.freeOverMinor);

      let parsedRate: ReturnType<typeof rateInput>;
      try {
        parsedRate = rateInput({
          name: rawRate.name,
          kind: rawRate.kind ?? "flat",
          amountMinor,
          minWeightGrams: rawRate.minWeightGrams ?? null,
          maxWeightGrams: rawRate.maxWeightGrams ?? null,
          minSubtotalMinor,
          maxSubtotalMinor,
          freeOverMinor,
          active: rawRate.active ?? true,
        });
      } catch {
        throw new ConfigAdapterError("VALIDATION_FAILED", "Shipping rate failed validation.");
      }
      if (!parsedRate.name || !parsedRate.kind || parsedRate.amountMinor === undefined) {
        throw new ConfigAdapterError("VALIDATION_FAILED", "Shipping rate requires name, kind, and amountMinor.");
      }
      if (seenRates.has(parsedRate.name)) {
        throw new ConfigAdapterError("VALIDATION_FAILED", "Duplicate shipping rate name within zone.");
      }
      seenRates.add(parsedRate.name);

      if (parsedRate.kind === "weight" && parsedRate.minWeightGrams === null && parsedRate.maxWeightGrams === null) {
        throw new ConfigAdapterError("VALIDATION_FAILED", "Weight shipping rate requires minWeightGrams or maxWeightGrams.");
      }
      if (parsedRate.kind === "price" && parsedRate.minSubtotalMinor === null && parsedRate.maxSubtotalMinor === null) {
        throw new ConfigAdapterError("VALIDATION_FAILED", "Price shipping rate requires minSubtotalMinor or maxSubtotalMinor.");
      }
      if (
        parsedRate.minWeightGrams !== null &&
        parsedRate.minWeightGrams !== undefined &&
        parsedRate.maxWeightGrams !== null &&
        parsedRate.maxWeightGrams !== undefined &&
        parsedRate.minWeightGrams > parsedRate.maxWeightGrams
      ) {
        throw new ConfigAdapterError("VALIDATION_FAILED", "Shipping rate minWeightGrams exceeds maxWeightGrams.");
      }
      if (
        parsedRate.minSubtotalMinor !== null &&
        parsedRate.minSubtotalMinor !== undefined &&
        parsedRate.maxSubtotalMinor !== null &&
        parsedRate.maxSubtotalMinor !== undefined &&
        parsedRate.minSubtotalMinor > parsedRate.maxSubtotalMinor
      ) {
        throw new ConfigAdapterError("VALIDATION_FAILED", "Shipping rate minSubtotalMinor exceeds maxSubtotalMinor.");
      }

      rates.push({
        name: parsedRate.name,
        kind: parsedRate.kind,
        amountMinor: parsedRate.amountMinor.toString(),
        minWeightGrams: parsedRate.minWeightGrams ?? null,
        maxWeightGrams: parsedRate.maxWeightGrams ?? null,
        minSubtotalMinor:
          parsedRate.minSubtotalMinor !== null && parsedRate.minSubtotalMinor !== undefined
            ? parsedRate.minSubtotalMinor.toString()
            : null,
        maxSubtotalMinor:
          parsedRate.maxSubtotalMinor !== null && parsedRate.maxSubtotalMinor !== undefined
            ? parsedRate.maxSubtotalMinor.toString()
            : null,
        freeOverMinor:
          parsedRate.freeOverMinor !== null && parsedRate.freeOverMinor !== undefined
            ? parsedRate.freeOverMinor.toString()
            : null,
        active: parsedRate.active ?? true,
      });
    }
    rates.sort((a, b) => compareCodePoints(a.name, b.name));

    const countries = [...new Set(parsedZone.countries)].sort(compareCodePoints);
    const regions = [...new Set(parsedZone.regions ?? [])].sort(compareCodePoints);
    if (regions.some((r) => !countries.includes(r.slice(0, 2)))) {
      throw new ConfigAdapterError(
        "VALIDATION_FAILED",
        "Shipping zone region references a country not listed in countries.",
      );
    }
    zones.push({
      name: parsedZone.name,
      countries,
      regions,
      active: parsedZone.active ?? true,
      rates,
    });
  }
  zones.sort((a, b) => compareCodePoints(a.name, b.name));
  return { zones };
}

function validateAndNormalizeMarkets(raw: unknown): readonly CommerceConfigV1Market[] {
  if (!Array.isArray(raw)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.markets must be an array.");
  }
  const seenHandles = new Set<string>();
  const seenCountries = new Set<string>();
  const out: CommerceConfigV1Market[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Each market must be a plain object.");
    }
    assertOnlyAllowedKeys(
      item,
      new Set(["handle", "name", "regions", "baseCurrency", "roundingEnabled", "enabled"]),
    );
    let parsed: ReturnType<typeof parseMarketInput>;
    try {
      parsed = parseMarketInput(
        {
          handle: item.handle,
          name: item.name,
          regions: item.regions,
          enabled: item.enabled ?? true,
          currencySettings: {
            baseCurrency: item.baseCurrency,
            roundingEnabled: item.roundingEnabled ?? false,
          },
        },
        true,
      );
    } catch {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Market entry failed validation.");
    }
    if (!parsed.handle || !parsed.name || !parsed.currency) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Market requires handle, name, and baseCurrency.");
    }
    if (seenHandles.has(parsed.handle)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Duplicate market handle.");
    }
    seenHandles.add(parsed.handle);
    const regions = [...new Set(parsed.countries ?? [])].sort(compareCodePoints);
    for (const c of regions) {
      if (seenCountries.has(c)) {
        throw new ConfigAdapterError("VALIDATION_FAILED", "A country cannot belong to multiple markets.");
      }
      seenCountries.add(c);
    }
    out.push({
      handle: parsed.handle,
      name: parsed.name,
      regions,
      baseCurrency: parsed.currency,
      roundingEnabled: parsed.rounding === "ends_99",
      enabled: parsed.enabled ?? true,
    });
  }
  out.sort((a, b) => compareCodePoints(a.handle, b.handle));
  return out;
}

function validateAndNormalizeExchangeRates(raw: unknown): readonly CommerceConfigV1ExchangeRate[] {
  if (!Array.isArray(raw)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", "resources.exchangeRates must be an array.");
  }
  const seen = new Set<string>();
  const out: CommerceConfigV1ExchangeRate[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Each exchange rate must be a plain object.");
    }
    assertOnlyAllowedKeys(item, new Set(["quoteCurrency", "rate"]));
    if (typeof item.quoteCurrency !== "string" || typeof item.rate !== "string") {
      throw new ConfigAdapterError(
        "VALIDATION_FAILED",
        "Exchange rate requires quoteCurrency and decimal rate string.",
      );
    }
    const quoteCurrency = item.quoteCurrency.trim().toUpperCase();
    const rateRaw = item.rate.trim();
    if (!CURRENCY_CODE_PATTERN.test(quoteCurrency) || !DECIMAL_RATE_PATTERN.test(rateRaw)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Exchange rate failed validation.");
    }
    let normalizedRate: string;
    try {
      normalizedRate = formatRate(parseRate(rateRaw));
    } catch {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Exchange rate value is out of range.");
    }
    if (seen.has(quoteCurrency)) {
      throw new ConfigAdapterError("VALIDATION_FAILED", "Duplicate exchange rate quoteCurrency.");
    }
    seen.add(quoteCurrency);
    out.push({ quoteCurrency, rate: normalizedRate });
  }
  out.sort((a, b) => compareCodePoints(a.quoteCurrency, b.quoteCurrency));
  return out;
}

/**
 * Synchronously validates and normalizes an `archway.commerce.config.v1` envelope.
 * Throws zero-echo `ConfigAdapterError` on unsupported schema/version, raw secrets,
 * lone Unicode surrogates, or structural/domain validation failures.
 */
export function validateCommerceConfigV1(input: unknown): CommerceConfigDocument {
  assertConfigSchemaAndVersion(input, {
    schema: COMMERCE_CONFIG_V1_SCHEMA_ID,
    configVersion: COMMERCE_CONFIG_V1_SCHEMA_VERSION,
  });
  assertSafeJsonTree(input);
  assertNoAdapterSecrets(input);

  const obj = input as Record<string, unknown>;
  assertOnlyAllowedKeys(obj, ALLOWED_TOP_KEYS);

  if (obj.content_sha256 !== undefined) {
    if (typeof obj.content_sha256 !== "string" || !SHA256_HEX_PATTERN.test(obj.content_sha256)) {
      throw new ConfigAdapterError(
        "VALIDATION_FAILED",
        "content_sha256 must be a 64-character lowercase hex SHA-256 digest.",
      );
    }
  }

  if (!isPlainObject(obj.resources)) {
    throw new ConfigAdapterError("VALIDATION_FAILED", 'Config input requires a plain object "resources" field.');
  }
  const rawResources = obj.resources;
  assertOnlyAllowedKeys(rawResources, ALLOWED_RESOURCE_KEYS);

  const normalizedResources: Record<string, unknown> = {};
  if (rawResources.shop !== undefined) {
    normalizedResources.shop = validateAndNormalizeShop(rawResources.shop);
  }
  if (rawResources.brand !== undefined) {
    normalizedResources.brand = validateAndNormalizeBrand(rawResources.brand);
  }
  if (rawResources.checkoutTheme !== undefined) {
    normalizedResources.checkoutTheme = validateAndNormalizeCheckoutTheme(rawResources.checkoutTheme);
  }
  if (rawResources.checkoutSettings !== undefined) {
    normalizedResources.checkoutSettings = validateAndNormalizeCheckoutSettings(
      rawResources.checkoutSettings,
    );
  }
  if (rawResources.checkoutBlocks !== undefined) {
    normalizedResources.checkoutBlocks = validateAndNormalizeCheckoutBlocks(
      rawResources.checkoutBlocks,
    );
  }
  if (rawResources.policies !== undefined) {
    normalizedResources.policies = validateAndNormalizePolicies(rawResources.policies);
  }
  if (rawResources.notifications !== undefined) {
    normalizedResources.notifications = validateAndNormalizeNotifications(
      rawResources.notifications,
    );
  }
  if (rawResources.shippingRates !== undefined) {
    normalizedResources.shippingRates = validateAndNormalizeShippingRates(
      rawResources.shippingRates,
    );
  }
  if (rawResources.markets !== undefined) {
    normalizedResources.markets = validateAndNormalizeMarkets(rawResources.markets);
  }
  if (rawResources.exchangeRates !== undefined) {
    normalizedResources.exchangeRates = validateAndNormalizeExchangeRates(
      rawResources.exchangeRates,
    );
  }

  const typedResources = normalizedResources as CommerceConfigV1ResourcesPartial;
  const contentSha256 = computeCommerceConfigV1Sha256(typedResources);

  return {
    schema: COMMERCE_CONFIG_V1_SCHEMA_ID,
    schema_version: COMMERCE_CONFIG_V1_SCHEMA_VERSION,
    content_sha256: contentSha256,
    resources: typedResources,
  };
}

export function buildCommerceConfigV1Envelope(
  resources: CommerceConfigV1Resources,
): CommerceConfigV1Envelope {
  return {
    schema: COMMERCE_CONFIG_V1_SCHEMA_ID,
    schema_version: COMMERCE_CONFIG_V1_SCHEMA_VERSION,
    content_sha256: computeCommerceConfigV1Sha256(resources),
    resources,
  };
}

interface LoadedShopConfigState {
  readonly shopCurrency: string;
  readonly shopDetailsVersion: number;
  readonly checkoutThemeVersion: number;
  readonly checkoutSettingsVersion: number;
  readonly checkoutBlocksVersion: number;
  readonly notificationsByHandle: ReadonlyMap<string, NotificationView>;
  readonly zonesByName: ReadonlyMap<
    string,
    {
      readonly id: string;
      readonly version: number;
      readonly ratesByName: ReadonlyMap<string, { readonly id: string; readonly version: number }>;
    }
  >;
  readonly marketsByHandle: ReadonlyMap<string, Market>;
  readonly envelope: CommerceConfigV1Envelope;
}

async function loadShopConfigState(
  q: Queryable,
  orgId: string,
  lockShop = false,
): Promise<LoadedShopConfigState> {
  const shopQuery = q.select().from(shops).where(eq(shops.orgId, orgId));
  const [shopRow] = lockShop ? await shopQuery.for("update") : await shopQuery;
  if (!shopRow) {
    throw new WriteError(404, "Shop not found");
  }

  const themeView = await readCheckoutTheme(q, orgId);
  const settingsView = await readCheckoutSettings(q, orgId);
  const blocksView = await readCheckoutBlocks(q, orgId);
  const policyRows = await q.select().from(shopPolicies).where(eq(shopPolicies.orgId, orgId));
  const notificationViews = await listNotifications(q, orgId);
  const zoneRows = await q
    .select()
    .from(shippingZones)
    .where(eq(shippingZones.orgId, orgId))
    .orderBy(asc(shippingZones.position), asc(shippingZones.id));
  const rateRows = await q
    .select()
    .from(shippingRates)
    .where(eq(shippingRates.orgId, orgId))
    .orderBy(asc(shippingRates.position), asc(shippingRates.id));
  const marketRows = await readMarkets(q, orgId);
  const exchangeRows = await q
    .select()
    .from(exchangeRates)
    .where(and(eq(exchangeRates.orgId, orgId), eq(exchangeRates.baseCurrency, shopRow.currency)))
    .orderBy(desc(exchangeRates.fetchedAt));

  const { version: _settingsVersion, ...cleanSettings } = settingsView;
  const normalizedSettings: Omit<CheckoutSettings, "version"> = {
    ...defaultCheckoutSettingsBody(),
    ...cleanSettings,
    emailMarketingPreselectCountries: [...cleanSettings.emailMarketingPreselectCountries].sort(
      compareCodePoints,
    ),
    orderActions: { ...cleanSettings.orderActions },
  };

  const policies: CommerceConfigV1Policy[] = [];
  for (const row of policyRows) {
    const type = POLICY_KIND_TO_TYPE.get(row.kind);
    if (!type || !row.bodyHtml.trim()) continue;
    policies.push({ type, body: row.bodyHtml });
  }
  policies.sort((a, b) => compareCodePoints(a.type, b.type));

  const notificationsByHandle = new Map<string, NotificationView>();
  const notifications: Record<string, CommerceConfigV1Notification> = {};
  for (const view of notificationViews) {
    notificationsByHandle.set(view.handle, view);
    const spec = NOTIFICATION_CATALOGUE[view.handle];
    const isDefault =
      view.enabled === spec.defaultEnabled &&
      view.subject === spec.defaultSubject &&
      view.copy.heading === null &&
      view.copy.introText === null &&
      view.copy.ctaLabel === null &&
      view.copy.footerText === null;
    if (!isDefault) {
      notifications[view.handle] = {
        enabled: view.enabled,
        subject: view.subject,
        heading: view.copy.heading,
        introText: view.copy.introText,
        ctaLabel: view.copy.ctaLabel,
        footerText: view.copy.footerText,
      };
    }
  }
  const sortedNotifications: Record<string, CommerceConfigV1Notification> = {};
  for (const k of Object.keys(notifications).sort(compareCodePoints)) {
    sortedNotifications[k] = notifications[k]!;
  }

  const ratesByZoneId = new Map<string, (typeof rateRows)[number][]>();
  for (const r of rateRows) {
    if (!r.zoneId) continue;
    const list = ratesByZoneId.get(r.zoneId) ?? [];
    list.push(r);
    ratesByZoneId.set(r.zoneId, list);
  }

  const zonesByName = new Map<
    string,
    {
      readonly id: string;
      readonly version: number;
      readonly ratesByName: ReadonlyMap<string, { readonly id: string; readonly version: number }>;
    }
  >();
  const zones: CommerceConfigV1ShippingZone[] = [];
  for (const z of zoneRows) {
    const zRates = ratesByZoneId.get(z.id) ?? [];
    const rateLookup = new Map<string, { readonly id: string; readonly version: number }>();
    const exportedRates: CommerceConfigV1ShippingRate[] = [];
    for (const r of zRates) {
      if (r.kind === "pickup") continue;
      rateLookup.set(r.name, { id: r.id, version: r.version });
      exportedRates.push({
        name: r.name,
        kind: r.kind,
        amountMinor: r.amountMinor.toString(),
        minWeightGrams: r.minWeightGrams,
        maxWeightGrams: r.maxWeightGrams,
        minSubtotalMinor: r.minSubtotalMinor === null ? null : r.minSubtotalMinor.toString(),
        maxSubtotalMinor: r.maxSubtotalMinor === null ? null : r.maxSubtotalMinor.toString(),
        freeOverMinor: r.freeOverMinor === null ? null : r.freeOverMinor.toString(),
        active: r.active,
      });
    }
    exportedRates.sort((a, b) => compareCodePoints(a.name, b.name));
    zonesByName.set(z.name, { id: z.id, version: z.version, ratesByName: rateLookup });
    zones.push({
      name: z.name,
      countries: [...z.countries].sort(compareCodePoints),
      regions: [...z.regions].sort(compareCodePoints),
      active: z.active,
      rates: exportedRates,
    });
  }
  zones.sort((a, b) => compareCodePoints(a.name, b.name));

  const marketsByHandle = new Map<string, Market>();
  const exportedMarkets: CommerceConfigV1Market[] = [];
  for (const m of marketRows) {
    marketsByHandle.set(m.handle, m);
    exportedMarkets.push({
      handle: m.handle,
      name: m.name,
      regions: [...m.countries].sort(compareCodePoints),
      baseCurrency: m.currency.trim(),
      roundingEnabled: m.rounding === "ends_99",
      enabled: m.enabled,
    });
  }
  exportedMarkets.sort((a, b) => compareCodePoints(a.handle, b.handle));

  const latestByQuote = new Map<string, string>();
  for (const row of exchangeRows) {
    const quote = row.quoteCurrency.trim();
    if (!latestByQuote.has(quote)) {
      latestByQuote.set(quote, formatRate(parseRate(row.rate)));
    }
  }
  const exportedExchangeRates: CommerceConfigV1ExchangeRate[] = [...latestByQuote.entries()]
    .sort(([a], [b]) => compareCodePoints(a, b))
    .map(([quoteCurrency, rate]) => ({ quoteCurrency, rate }));

  const resources: CommerceConfigV1Resources = {
    shop: {
      name: shopRow.name,
      email: shopRow.email,
      contactEmail: shopRow.contactEmail,
      ianaTimezone: shopRow.ianaTimezone,
      address: normalizeAddress((shopRow.address as Address | null) ?? null),
      unitSystem: shopRow.unitSystem as (typeof UNIT_SYSTEMS)[number],
      weightUnit: shopRow.weightUnit as (typeof WEIGHT_UNITS)[number],
      orderNumberFormatPrefix: shopRow.orderNumberFormatPrefix,
      orderNumberFormatSuffix: shopRow.orderNumberFormatSuffix,
    },
    brand: {
      slogan: shopRow.brandSlogan,
      shortDescription: shopRow.brandShortDescription,
      logoUrl: shopRow.brandLogoUrl,
      squareLogoUrl: shopRow.brandSquareLogoUrl,
      coverUrl: shopRow.brandCoverUrl,
    },
    checkoutTheme: themeView.theme ?? DEFAULT_THEME,
    checkoutSettings: normalizedSettings,
    checkoutBlocks: blocksView.blocks,
    policies,
    notifications: sortedNotifications,
    shippingRates: { zones },
    markets: exportedMarkets,
    exchangeRates: exportedExchangeRates,
  };

  const envelope = buildCommerceConfigV1Envelope(resources);
  assertNoAdapterSecrets(envelope);

  return {
    shopCurrency: shopRow.currency.trim(),
    shopDetailsVersion: shopRow.detailsVersion,
    checkoutThemeVersion: themeView.version,
    checkoutSettingsVersion: settingsView.version,
    checkoutBlocksVersion: blocksView.version,
    notificationsByHandle,
    zonesByName,
    marketsByHandle,
    envelope,
  };
}

function diffRecordFields(
  current: Record<string, unknown>,
  desired: Record<string, unknown>,
): string[] {
  const keys = new Set([...Object.keys(current), ...Object.keys(desired)]);
  const changed: string[] = [];
  for (const key of [...keys].sort(compareCodePoints)) {
    if (canonicalJsonStringify(current[key] ?? null) !== canonicalJsonStringify(desired[key] ?? null)) {
      changed.push(key);
    }
  }
  return changed;
}

function validateEffectiveCurrencyConsistency(
  shopCurrency: string | undefined,
  effectiveMarkets: readonly CommerceConfigV1Market[],
  effectiveExchangeRates: readonly CommerceConfigV1ExchangeRate[],
): void {
  if (!shopCurrency) return;
  const effectiveQuotes = new Set<string>();
  for (const rate of effectiveExchangeRates) {
    if (rate.quoteCurrency === shopCurrency) {
      throw new ConfigAdapterError(
        "VALIDATION_FAILED",
        "Exchange rate quoteCurrency cannot match the shop base currency.",
      );
    }
    effectiveQuotes.add(rate.quoteCurrency);
  }
  for (const market of effectiveMarkets) {
    if (market.baseCurrency !== shopCurrency && !effectiveQuotes.has(market.baseCurrency)) {
      throw new ConfigAdapterError(
        "VALIDATION_FAILED",
        "Retained foreign-currency market requires a matching stored exchange rate.",
      );
    }
  }
}

export function diffCommerceConfigV1(
  currentFull: CommerceConfigV1Envelope,
  desiredDoc: CommerceConfigDocument,
  options: { readonly prune?: boolean; readonly shopCurrency?: string } = {},
): CommerceConfigV1DiffPlan {
  const prune = options.prune === true;
  const cur = currentFull.resources;
  const des = desiredDoc.resources;
  const operations: CommerceConfigV1DiffOperation[] = [];

  // 1. shop
  const effectiveShop: CommerceConfigV1Shop = des.shop
    ? { ...cur.shop, ...des.shop }
    : cur.shop;
  if (des.shop !== undefined) {
    const changed = diffRecordFields(
      cur.shop as unknown as Record<string, unknown>,
      effectiveShop as unknown as Record<string, unknown>,
    );
    operations.push({
      resource_type: "shop",
      key: "shop",
      action: changed.length === 0 ? "unchanged" : "update",
      changed_fields: changed,
    });
  }

  // 2. brand
  const effectiveBrand: CommerceConfigV1Brand = des.brand
    ? { ...cur.brand, ...des.brand }
    : cur.brand;
  if (des.brand !== undefined) {
    const changed = diffRecordFields(
      cur.brand as unknown as Record<string, unknown>,
      effectiveBrand as unknown as Record<string, unknown>,
    );
    operations.push({
      resource_type: "brand",
      key: "brand",
      action: changed.length === 0 ? "unchanged" : "update",
      changed_fields: changed,
    });
  }

  // 3. checkoutTheme
  const effectiveTheme: CheckoutTheme = des.checkoutTheme ?? cur.checkoutTheme;
  if (des.checkoutTheme !== undefined) {
    const changed = diffRecordFields(
      cur.checkoutTheme as unknown as Record<string, unknown>,
      effectiveTheme as unknown as Record<string, unknown>,
    );
    operations.push({
      resource_type: "checkoutTheme",
      key: "checkoutTheme",
      action: changed.length === 0 ? "unchanged" : "update",
      changed_fields: changed,
    });
  }

  // 4. checkoutSettings
  const effectiveSettings: Omit<CheckoutSettings, "version"> = des.checkoutSettings
    ? { ...cur.checkoutSettings, ...des.checkoutSettings }
    : cur.checkoutSettings;
  if (des.checkoutSettings !== undefined) {
    const changed = diffRecordFields(
      cur.checkoutSettings as unknown as Record<string, unknown>,
      effectiveSettings as unknown as Record<string, unknown>,
    );
    operations.push({
      resource_type: "checkoutSettings",
      key: "checkoutSettings",
      action: changed.length === 0 ? "unchanged" : "update",
      changed_fields: changed,
    });
  }

  // 5. checkoutBlocks (per-block create/update/delete accounting with prune semantics)
  let effectiveBlocks: readonly CheckoutBlock[] = cur.checkoutBlocks;
  if (des.checkoutBlocks !== undefined) {
    const curBlockById = new Map(cur.checkoutBlocks.map((b, idx) => [b.id, { block: b, idx }]));
    const desBlockIds = new Set<string>();
    const mergedBlocks: CheckoutBlock[] = [];
    for (let idx = 0; idx < des.checkoutBlocks.length; idx += 1) {
      const dbBlock = des.checkoutBlocks[idx]!;
      desBlockIds.add(dbBlock.id);
      mergedBlocks.push(dbBlock);
      const existing = curBlockById.get(dbBlock.id);
      if (!existing) {
        operations.push({
          resource_type: "checkoutBlocks",
          key: dbBlock.id,
          action: "create",
          changed_fields: Object.keys(dbBlock as unknown as Record<string, unknown>).sort(
            compareCodePoints,
          ),
        });
      } else {
        const changed = diffRecordFields(
          existing.block as unknown as Record<string, unknown>,
          dbBlock as unknown as Record<string, unknown>,
        );
        if (changed.length === 0 && existing.idx !== idx) {
          changed.push("position");
        }
        operations.push({
          resource_type: "checkoutBlocks",
          key: dbBlock.id,
          action: changed.length === 0 ? "unchanged" : "update",
          changed_fields: changed,
        });
      }
    }
    for (const existingBlock of cur.checkoutBlocks) {
      if (!desBlockIds.has(existingBlock.id)) {
        if (prune) {
          operations.push({
            resource_type: "checkoutBlocks",
            key: existingBlock.id,
            action: "delete",
            changed_fields: Object.keys(existingBlock as unknown as Record<string, unknown>).sort(
              compareCodePoints,
            ),
          });
        } else {
          mergedBlocks.push(existingBlock);
        }
      }
    }
    if (mergedBlocks.length > 10) {
      throw new ConfigAdapterError(
        "VALIDATION_FAILED",
        "Merged checkoutBlocks exceeds the maximum of 10 placements.",
      );
    }
    effectiveBlocks = mergedBlocks;
  }

  // 6. policies
  let effectivePolicies: readonly CommerceConfigV1Policy[] = cur.policies;
  if (des.policies !== undefined) {
    const curMap = new Map(cur.policies.map((p) => [p.type, p]));
    const desKeys = new Set<string>();
    const kept: CommerceConfigV1Policy[] = [];
    for (const p of des.policies) {
      desKeys.add(p.type);
      kept.push(p);
      const existing = curMap.get(p.type);
      if (!existing) {
        operations.push({
          resource_type: "policies",
          key: p.type,
          action: "create",
          changed_fields: ["body", "type"],
        });
      } else {
        const changed = diffRecordFields(
          existing as unknown as Record<string, unknown>,
          p as unknown as Record<string, unknown>,
        );
        operations.push({
          resource_type: "policies",
          key: p.type,
          action: changed.length === 0 ? "unchanged" : "update",
          changed_fields: changed,
        });
      }
    }
    for (const existing of cur.policies) {
      if (!desKeys.has(existing.type)) {
        if (prune) {
          operations.push({
            resource_type: "policies",
            key: existing.type,
            action: "delete",
            changed_fields: ["body", "type"],
          });
        } else {
          kept.push(existing);
        }
      }
    }
    kept.sort((a, b) => compareCodePoints(a.type, b.type));
    effectivePolicies = kept;
  }

  // 7. notifications
  let effectiveNotifications: Readonly<Record<string, CommerceConfigV1Notification>> =
    cur.notifications;
  if (des.notifications !== undefined) {
    const nextMap: Record<string, CommerceConfigV1Notification> = {};
    const desHandles = new Set(Object.keys(des.notifications));
    for (const handle of Object.keys(des.notifications).sort(compareCodePoints)) {
      const target = des.notifications[handle]!;
      nextMap[handle] = target;
      const existing = cur.notifications[handle];
      if (!existing) {
        operations.push({
          resource_type: "notifications",
          key: handle,
          action: "create",
          changed_fields: Object.keys(target).sort(compareCodePoints),
        });
      } else {
        const changed = diffRecordFields(
          existing as unknown as Record<string, unknown>,
          target as unknown as Record<string, unknown>,
        );
        operations.push({
          resource_type: "notifications",
          key: handle,
          action: changed.length === 0 ? "unchanged" : "update",
          changed_fields: changed,
        });
      }
    }
    for (const handle of Object.keys(cur.notifications).sort(compareCodePoints)) {
      if (!desHandles.has(handle)) {
        if (prune) {
          operations.push({
            resource_type: "notifications",
            key: handle,
            action: "delete",
            changed_fields: ["ctaLabel", "enabled", "footerText", "heading", "introText", "subject"],
          });
        } else {
          nextMap[handle] = cur.notifications[handle]!;
        }
      }
    }
    const sortedNext: Record<string, CommerceConfigV1Notification> = {};
    for (const k of Object.keys(nextMap).sort(compareCodePoints)) {
      sortedNext[k] = nextMap[k]!;
    }
    effectiveNotifications = sortedNext;
  }

  // 8. shippingRates (zones + nested rates with injective structured keys)
  let effectiveZones: readonly CommerceConfigV1ShippingZone[] = cur.shippingRates.zones;
  if (des.shippingRates !== undefined) {
    const curZones = new Map(cur.shippingRates.zones.map((z) => [z.name, z]));
    const desZoneNames = new Set<string>();
    const nextZones: CommerceConfigV1ShippingZone[] = [];

    for (const dz of des.shippingRates.zones) {
      desZoneNames.add(dz.name);
      const cz = curZones.get(dz.name);
      if (!cz) {
        operations.push({
          resource_type: "shippingZones",
          key: dz.name,
          action: "create",
          changed_fields: ["active", "countries", "name", "regions"],
        });
        for (const dr of dz.rates) {
          operations.push({
            resource_type: "shippingRates",
            key: shippingRateOperationKey(dz.name, dr.name),
            zone_name: dz.name,
            rate_name: dr.name,
            action: "create",
            changed_fields: Object.keys(dr).sort(compareCodePoints),
          });
        }
        nextZones.push(dz);
      } else {
        const zChanged = diffRecordFields(
          { active: cz.active, countries: cz.countries, name: cz.name, regions: cz.regions },
          { active: dz.active, countries: dz.countries, name: dz.name, regions: dz.regions },
        );
        operations.push({
          resource_type: "shippingZones",
          key: dz.name,
          action: zChanged.length === 0 ? "unchanged" : "update",
          changed_fields: zChanged,
        });

        const curRates = new Map(cz.rates.map((r) => [r.name, r]));
        const desRateNames = new Set<string>();
        const keptRates: CommerceConfigV1ShippingRate[] = [];
        for (const dr of dz.rates) {
          desRateNames.add(dr.name);
          keptRates.push(dr);
          const cr = curRates.get(dr.name);
          if (!cr) {
            operations.push({
              resource_type: "shippingRates",
              key: shippingRateOperationKey(dz.name, dr.name),
              zone_name: dz.name,
              rate_name: dr.name,
              action: "create",
              changed_fields: Object.keys(dr).sort(compareCodePoints),
            });
          } else {
            const rChanged = diffRecordFields(
              cr as unknown as Record<string, unknown>,
              dr as unknown as Record<string, unknown>,
            );
            operations.push({
              resource_type: "shippingRates",
              key: shippingRateOperationKey(dz.name, dr.name),
              zone_name: dz.name,
              rate_name: dr.name,
              action: rChanged.length === 0 ? "unchanged" : "update",
              changed_fields: rChanged,
            });
          }
        }
        for (const cr of cz.rates) {
          if (!desRateNames.has(cr.name)) {
            if (prune) {
              operations.push({
                resource_type: "shippingRates",
                key: shippingRateOperationKey(dz.name, cr.name),
                zone_name: dz.name,
                rate_name: cr.name,
                action: "delete",
                changed_fields: Object.keys(cr).sort(compareCodePoints),
              });
            } else {
              keptRates.push(cr);
            }
          }
        }
        keptRates.sort((a, b) => compareCodePoints(a.name, b.name));
        nextZones.push({ ...dz, rates: keptRates });
      }
    }

    for (const cz of cur.shippingRates.zones) {
      if (!desZoneNames.has(cz.name)) {
        if (prune) {
          operations.push({
            resource_type: "shippingZones",
            key: cz.name,
            action: "delete",
            changed_fields: ["active", "countries", "name", "regions"],
          });
        } else {
          nextZones.push(cz);
        }
      }
    }
    nextZones.sort((a, b) => compareCodePoints(a.name, b.name));
    effectiveZones = nextZones;
  }

  // 9. markets
  let effectiveMarkets: readonly CommerceConfigV1Market[] = cur.markets;
  if (des.markets !== undefined) {
    const curMarkets = new Map(cur.markets.map((m) => [m.handle, m]));
    const desHandles = new Set<string>();
    const kept: CommerceConfigV1Market[] = [];
    for (const dm of des.markets) {
      desHandles.add(dm.handle);
      kept.push(dm);
      const cm = curMarkets.get(dm.handle);
      if (!cm) {
        operations.push({
          resource_type: "markets",
          key: dm.handle,
          action: "create",
          changed_fields: Object.keys(dm).sort(compareCodePoints),
        });
      } else {
        const changed = diffRecordFields(
          cm as unknown as Record<string, unknown>,
          dm as unknown as Record<string, unknown>,
        );
        operations.push({
          resource_type: "markets",
          key: dm.handle,
          action: changed.length === 0 ? "unchanged" : "update",
          changed_fields: changed,
        });
      }
    }
    for (const cm of cur.markets) {
      if (!desHandles.has(cm.handle)) {
        if (prune) {
          operations.push({
            resource_type: "markets",
            key: cm.handle,
            action: "delete",
            changed_fields: Object.keys(cm).sort(compareCodePoints),
          });
        } else {
          kept.push(cm);
        }
      }
    }
    kept.sort((a, b) => compareCodePoints(a.handle, b.handle));
    effectiveMarkets = kept;
  }

  // 10. exchangeRates
  let effectiveExchangeRates: readonly CommerceConfigV1ExchangeRate[] = cur.exchangeRates;
  if (des.exchangeRates !== undefined) {
    const curRates = new Map(cur.exchangeRates.map((r) => [r.quoteCurrency, r]));
    const desQuotes = new Set<string>();
    const kept: CommerceConfigV1ExchangeRate[] = [];
    for (const dr of des.exchangeRates) {
      desQuotes.add(dr.quoteCurrency);
      kept.push(dr);
      const cr = curRates.get(dr.quoteCurrency);
      if (!cr) {
        operations.push({
          resource_type: "exchangeRates",
          key: dr.quoteCurrency,
          action: "create",
          changed_fields: ["quoteCurrency", "rate"],
        });
      } else {
        const changed = diffRecordFields(
          cr as unknown as Record<string, unknown>,
          dr as unknown as Record<string, unknown>,
        );
        operations.push({
          resource_type: "exchangeRates",
          key: dr.quoteCurrency,
          action: changed.length === 0 ? "unchanged" : "update",
          changed_fields: changed,
        });
      }
    }
    for (const cr of cur.exchangeRates) {
      if (!desQuotes.has(cr.quoteCurrency)) {
        if (prune) {
          operations.push({
            resource_type: "exchangeRates",
            key: cr.quoteCurrency,
            action: "delete",
            changed_fields: ["quoteCurrency", "rate"],
          });
        } else {
          kept.push(cr);
        }
      }
    }
    kept.sort((a, b) => compareCodePoints(a.quoteCurrency, b.quoteCurrency));
    effectiveExchangeRates = kept;
  }

  // Cross-domain consistency check before execution: reject exchange-rate deletions or omissions that leave any retained foreign-currency market without a stored rate.
  validateEffectiveCurrencyConsistency(
    options.shopCurrency,
    effectiveMarkets,
    effectiveExchangeRates,
  );

  let create = 0;
  let update = 0;
  let del = 0;
  let unchanged = 0;
  for (const op of operations) {
    if (op.action === "create") create += 1;
    else if (op.action === "update") update += 1;
    else if (op.action === "delete") del += 1;
    else unchanged += 1;
  }

  const effectiveEnvelope = buildCommerceConfigV1Envelope({
    shop: effectiveShop,
    brand: effectiveBrand,
    checkoutTheme: effectiveTheme,
    checkoutSettings: effectiveSettings,
    checkoutBlocks: effectiveBlocks,
    policies: effectivePolicies,
    notifications: effectiveNotifications,
    shippingRates: { zones: effectiveZones },
    markets: effectiveMarkets,
    exchangeRates: effectiveExchangeRates,
  });

  const baseRevision = commerceConfigRevisionFromSha256(currentFull.content_sha256);
  const desiredRevision = commerceConfigRevisionFromSha256(effectiveEnvelope.content_sha256);
  const hasChanges = create > 0 || update > 0 || del > 0;
  const planHash = computeCommerceConfigV1PlanHash({
    base_revision: baseRevision,
    desired_content_sha256: effectiveEnvelope.content_sha256,
    prune,
    operations,
  });

  const plan: CommerceConfigV1DiffPlan = {
    schema: COMMERCE_CONFIG_V1_SCHEMA_ID,
    schema_version: COMMERCE_CONFIG_V1_SCHEMA_VERSION,
    base_revision: baseRevision,
    desired_revision: desiredRevision,
    base_content_sha256: currentFull.content_sha256,
    desired_content_sha256: effectiveEnvelope.content_sha256,
    plan_hash: planHash,
    prune,
    in_sync: !hasChanges && currentFull.content_sha256 === effectiveEnvelope.content_sha256,
    has_changes: hasChanges,
    summary: { create, update, delete: del, unchanged },
    operations,
  };
  assertNoAdapterSecrets(plan);
  return plan;
}

export async function exportCommerceConfigV1(
  db: Db,
  rawOrgId: string,
  now: () => Date = () => new Date(),
): Promise<{
  readonly revision: string;
  readonly config: CommerceConfigV1Envelope;
  readonly exported_at: string;
}> {
  const orgId = assertOrgUuid(rawOrgId);
  const loaded = await withTx(db, (tx) => loadShopConfigState(tx, orgId, false), { orgId });
  assertNoAdapterSecrets(loaded.envelope);
  return {
    revision: commerceConfigRevisionFromSha256(loaded.envelope.content_sha256),
    config: loaded.envelope,
    exported_at: now().toISOString(),
  };
}

export async function planCommerceConfigV1(
  db: Db,
  rawOrgId: string,
  desiredRaw: unknown,
  options: { readonly prune?: boolean } = {},
): Promise<{
  readonly normalized: CommerceConfigDocument;
  readonly current: CommerceConfigV1Envelope;
  readonly plan: CommerceConfigV1DiffPlan;
}> {
  const orgId = assertOrgUuid(rawOrgId);
  const prune = options.prune === true;
  const normalized = deepFreeze(structuredClone(validateCommerceConfigV1(desiredRaw)));
  const loaded = await withTx(db, (tx) => loadShopConfigState(tx, orgId, false), { orgId });
  assertNoAdapterSecrets(loaded.envelope);
  const plan = diffCommerceConfigV1(loaded.envelope, normalized, {
    prune,
    shopCurrency: loaded.shopCurrency,
  });
  assertNoAdapterSecrets(plan);
  return { normalized, current: loaded.envelope, plan };
}

interface CapturedCommerceApplySnapshot {
  readonly orgId: string;
  readonly dryRun: boolean;
  readonly prune: boolean;
  readonly actorId: string;
  readonly actorKind: "person" | "agent";
  readonly destructiveAuthorized: boolean;
  readonly expectedRevision: string | undefined;
  readonly planHash: string | undefined;
  readonly idempotencyKey: string | undefined;
  readonly onPlanned: CommerceConfigApplyOptions["onPlanned"];
  readonly nowFn: () => Date;
  readonly normalized: CommerceConfigDocument;
  readonly requestFingerprintSha256: string;
}

function captureCommerceApplySnapshot(
  rawOrgId: string,
  desiredRaw: unknown,
  options: CommerceConfigApplyOptions = {},
): CapturedCommerceApplySnapshot {
  const orgId = assertOrgUuid(rawOrgId);
  const dryRun = options.dryRun === true;
  const prune = options.prune === true;
  const actorId = options.actorId ?? "admin_api";
  const explicitActorKind: "person" | "agent" | undefined =
    options.actorKind === "person" || options.actorKind === "agent" ? options.actorKind : undefined;
  const actorKind: "person" | "agent" = explicitActorKind === "person" ? "person" : "agent";
  const destructiveAuthorized =
    explicitActorKind === "person" && options.destructiveAuthorization?.authorized === true;
  const onPlanned = options.onPlanned;
  const nowFn = options.now ?? (() => new Date());

  const rawExpectedRevision = options.expectedRevision;
  const expectedRevision = rawExpectedRevision?.trim();
  if (rawExpectedRevision !== undefined && !isSafeNonEmptyString(expectedRevision)) {
    throw new ConfigAdapterError(
      "STALE_PLAN",
      "expectedRevision must be a non-empty revision string when provided.",
    );
  }
  const rawPlanHash = options.planHash;
  const planHash = rawPlanHash?.trim();
  if (rawPlanHash !== undefined && !isSafeNonEmptyString(planHash)) {
    throw new ConfigAdapterError(
      "STALE_PLAN",
      "planHash must be a non-empty SHA-256 hash when provided.",
    );
  }
  const rawIdempotencyKey = options.idempotencyKey;
  const idempotencyKey = rawIdempotencyKey?.trim();
  if (rawIdempotencyKey !== undefined) {
    if (!isSafeNonEmptyString(idempotencyKey) || idempotencyKey.length > 256) {
      throw new ConfigAdapterError(
        "VALIDATION_FAILED",
        "idempotencyKey must be a non-empty string of at most 256 characters.",
      );
    }
  }

  assertNoAdapterSecrets({
    actorId,
    actorKind,
    ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
  });

  const normalized = deepFreeze(structuredClone(validateCommerceConfigV1(desiredRaw)));

  const requestFingerprintSha256 = internalSha256Hex(
    canonicalJsonStringify({
      org_id: orgId,
      actor_id: actorId,
      actor_kind: actorKind,
      desired_input_sha256: normalized.content_sha256,
      prune,
      expected_revision: expectedRevision ?? null,
      plan_hash: planHash ?? null,
    }),
  );

  return Object.freeze({
    orgId,
    dryRun,
    prune,
    actorId,
    actorKind,
    destructiveAuthorized,
    expectedRevision,
    planHash,
    idempotencyKey,
    onPlanned,
    nowFn,
    normalized,
    requestFingerprintSha256,
  });
}

async function applyCommerceConfigSnapshotInTx(
  tx: Tx,
  snapshot: CapturedCommerceApplySnapshot,
): Promise<CommerceConfigApplyOutcome> {
  const {
    orgId,
    dryRun,
    prune,
    actorId,
    actorKind,
    destructiveAuthorized,
    expectedRevision,
    planHash,
    idempotencyKey,
    onPlanned,
    nowFn,
    normalized,
    requestFingerprintSha256,
  } = snapshot;

  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${`archway:commerce:config_apply:${orgId}`}, 0))`,
  );

  const idempotencyKeySha256 = idempotencyKey ? internalSha256Hex(idempotencyKey) : null;
  if (idempotencyKeySha256) {
    const [prior] = await tx
      .select()
      .from(configApplyReceipts)
      .where(
        and(
          eq(configApplyReceipts.orgId, orgId),
          eq(configApplyReceipts.idempotencyKeySha256, idempotencyKeySha256),
        ),
      );
    if (prior) {
      if (!dryRun && safeStringEquals(prior.requestFingerprintSha256, requestFingerprintSha256)) {
        const storedReceiptRaw: unknown = prior.receiptJson;
        const storedPlanRaw = isPlainObject(storedReceiptRaw) ? storedReceiptRaw.plan : undefined;
        const storedSummaryRaw = isPlainObject(storedPlanRaw) ? storedPlanRaw.summary : undefined;
        const storedOpsRaw =
          isPlainObject(storedPlanRaw) && Array.isArray(storedPlanRaw.operations)
            ? storedPlanRaw.operations
            : undefined;
        const storedDeleteCount = isPlainObject(storedSummaryRaw)
          ? storedSummaryRaw.delete
          : undefined;
        if (
          typeof prior.destructiveCount !== "number" ||
          !Number.isSafeInteger(prior.destructiveCount) ||
          prior.destructiveCount < 0 ||
          typeof storedDeleteCount !== "number" ||
          !Number.isSafeInteger(storedDeleteCount) ||
          storedDeleteCount < 0 ||
          storedDeleteCount !== prior.destructiveCount ||
          !storedOpsRaw
        ) {
          throw new ConfigAdapterError(
            "IDEMPOTENCY_CONFLICT",
            "Stored idempotency receipt has missing or inconsistent destructive metadata.",
          );
        }
        let countedDeletes = 0;
        for (const op of storedOpsRaw) {
          if (!isPlainObject(op) || typeof op.action !== "string") {
            throw new ConfigAdapterError(
              "IDEMPOTENCY_CONFLICT",
              "Stored idempotency receipt has malformed plan operations.",
            );
          }
          if (op.action === "delete") countedDeletes += 1;
        }
        if (countedDeletes !== storedDeleteCount) {
          throw new ConfigAdapterError(
            "IDEMPOTENCY_CONFLICT",
            "Stored idempotency receipt destructive count does not match plan operations.",
          );
        }
        if (storedDeleteCount > 0 && !destructiveAuthorized) {
          throw new ConfigAdapterError(
            "DESTRUCTIVE_NOT_AUTHORIZED",
            "Destructive config apply requires an authorized person principal with explicit confirmation.",
          );
        }
        const storedReceipt = storedReceiptRaw as unknown as CommerceConfigV1ApplyReceipt;
        const storedEffectiveRaw: unknown = prior.effectiveConfig;
        if (
          !isPlainObject(storedEffectiveRaw) ||
          !isPlainObject(storedEffectiveRaw.resources) ||
          typeof storedEffectiveRaw.content_sha256 !== "string"
        ) {
          throw new ConfigAdapterError(
            "IDEMPOTENCY_CONFLICT",
            "Stored idempotency receipt is missing a valid effective configuration snapshot.",
          );
        }
        const computedStoredSha = computeCommerceConfigV1Sha256(
          storedEffectiveRaw.resources as unknown as CommerceConfigV1Resources,
        );
        if (
          !safeStringEquals(storedEffectiveRaw.content_sha256, prior.afterContentSha256) ||
          !safeStringEquals(computedStoredSha, prior.afterContentSha256)
        ) {
          throw new ConfigAdapterError(
            "IDEMPOTENCY_CONFLICT",
            "Stored idempotency receipt snapshot does not match recorded content digest.",
          );
        }
        const storedEffectiveConfig = storedEffectiveRaw as unknown as CommerceConfigV1Envelope;
        const replayedReceipt: CommerceConfigV1ApplyReceipt = {
          ...storedReceipt,
          idempotent_replay: true,
        };
        assertNoAdapterSecrets(storedEffectiveConfig);
        assertNoAdapterSecrets(replayedReceipt);
        return {
          receipt: replayedReceipt,
          effectiveConfig: storedEffectiveConfig,
        };
      }
      throw new ConfigAdapterError(
        "IDEMPOTENCY_CONFLICT",
        "Idempotency key was already used with a different configuration apply payload.",
      );
    }
  }

  const beforeState = await loadShopConfigState(tx, orgId, !dryRun);
  const beforeSnapshot = beforeState.envelope;
  const beforeRevision = commerceConfigRevisionFromSha256(beforeSnapshot.content_sha256);

  const plan = diffCommerceConfigV1(beforeSnapshot, normalized, {
    prune,
    shopCurrency: beforeState.shopCurrency,
  });

  // Scan authoritative beforeSnapshot & plan BEFORE exposing anything to onPlanned observer,
  // and pass ONLY a detached, deeply-frozen clone so observer code cannot mutate authoritative state.
  assertNoAdapterSecrets(beforeSnapshot);
  assertNoAdapterSecrets(plan);
  onPlanned?.(deepFreeze(structuredClone({ current: beforeSnapshot, plan })));

  if (expectedRevision !== undefined && !safeStringEquals(expectedRevision, beforeRevision)) {
    throw new ConfigAdapterError(
      "STALE_PLAN",
      "Plan observedRevision does not match the current tenant revision.",
      { details: { reason: "REVISION_CONFLICT" } },
    );
  }

  if (planHash !== undefined && !safeStringEquals(planHash, plan.plan_hash)) {
    throw new ConfigAdapterError(
      "STALE_PLAN",
      "Plan planHash does not match the recomputed plan for current state.",
      { details: { reason: "PLAN_HASH_CONFLICT" } },
    );
  }

  const appliedAt = nowFn().toISOString();
  if (dryRun) {
    const dryRunReceipt: CommerceConfigV1ApplyReceipt = {
      schema: COMMERCE_CONFIG_V1_SCHEMA_ID,
      schema_version: COMMERCE_CONFIG_V1_SCHEMA_VERSION,
      applied: false,
      dry_run: true,
      prune,
      idempotent_replay: false,
      before_revision: beforeRevision,
      after_revision: beforeRevision,
      before_content_sha256: beforeSnapshot.content_sha256,
      after_content_sha256: beforeSnapshot.content_sha256,
      plan_hash: plan.plan_hash,
      plan,
      applied_counts: {},
      applied_at: appliedAt,
    };
    assertNoAdapterSecrets(beforeSnapshot);
    assertNoAdapterSecrets(dryRunReceipt);
    return {
      receipt: dryRunReceipt,
      effectiveConfig: beforeSnapshot,
    };
  }

  if (!plan.has_changes) {
    const beforeComputedSha = computeCommerceConfigV1Sha256(beforeSnapshot.resources);
    if (
      !safeStringEquals(beforeComputedSha, beforeSnapshot.content_sha256) ||
      !safeStringEquals(beforeSnapshot.content_sha256, plan.desired_content_sha256)
    ) {
      throw new ConfigAdapterError(
        "STALE_PLAN",
        "Effective configuration digest does not match planned digest.",
      );
    }
    const noopReceipt: CommerceConfigV1ApplyReceipt = {
      schema: COMMERCE_CONFIG_V1_SCHEMA_ID,
      schema_version: COMMERCE_CONFIG_V1_SCHEMA_VERSION,
      applied: false,
      dry_run: false,
      prune,
      idempotent_replay: false,
      before_revision: beforeRevision,
      after_revision: beforeRevision,
      before_content_sha256: beforeSnapshot.content_sha256,
      after_content_sha256: beforeSnapshot.content_sha256,
      plan_hash: plan.plan_hash,
      plan,
      applied_counts: {},
      applied_at: appliedAt,
    };
    assertNoAdapterSecrets(beforeSnapshot);
    assertNoAdapterSecrets(noopReceipt);
    if (idempotencyKeySha256) {
      await tx.insert(configApplyReceipts).values({
        orgId,
        idempotencyKeySha256,
        requestFingerprintSha256,
        actorId,
        actorKind,
        planHash: plan.plan_hash,
        beforeRevision,
        afterRevision: beforeRevision,
        afterContentSha256: beforeSnapshot.content_sha256,
        destructiveCount: 0,
        applied: false,
        receiptJson: noopReceipt as unknown as Record<string, unknown>,
        effectiveConfig: beforeSnapshot as unknown as Record<string, unknown>,
      });
    }
    return { receipt: noopReceipt, effectiveConfig: beforeSnapshot };
  }

  if (plan.summary.delete > 0 && !destructiveAuthorized) {
    throw new ConfigAdapterError(
      "DESTRUCTIVE_NOT_AUTHORIZED",
      "Destructive config apply requires an authorized person principal with explicit confirmation.",
      {
        details: {
          destructiveCount: plan.summary.delete,
        },
      },
    );
  }

  const des = normalized.resources;
  const actionByOp = new Map(
    plan.operations.map((op) => [operationLookupKey(op.resource_type, op.key), op.action]),
  );
  const appliedCounts: Record<string, number> = {};
  const bump = (section: string) => {
    appliedCounts[section] = (appliedCounts[section] ?? 0) + 1;
  };

  // 1. shop details
  if (des.shop && actionByOp.get(operationLookupKey("shop", "shop")) === "update") {
    const curShop = beforeSnapshot.resources.shop;
    const nextShop = { ...curShop, ...des.shop };
    const patchForService: Record<string, unknown> = {};
    let clearEmail = false;
    let clearTimezone = false;
    for (const key of Object.keys(des.shop) as Array<keyof CommerceConfigV1Shop>) {
      if (
        canonicalJsonStringify(curShop[key] ?? null) ===
        canonicalJsonStringify(nextShop[key] ?? null)
      ) {
        continue;
      }
      if (key === "email" && nextShop.email === null) {
        clearEmail = true;
        continue;
      }
      if (key === "ianaTimezone" && nextShop.ianaTimezone === null) {
        clearTimezone = true;
        continue;
      }
      patchForService[key] = nextShop[key];
    }
    if (Object.keys(patchForService).length > 0) {
      await updateShopDetails(
        tx,
        orgId,
        shopDetailsInput({ ...patchForService, expectedVersion: beforeState.shopDetailsVersion }),
      );
    }
    if (clearEmail || clearTimezone) {
      await tx
        .update(shops)
        .set({
          ...(clearEmail ? { email: null } : {}),
          ...(clearTimezone ? { ianaTimezone: null } : {}),
          detailsVersion: sql`${shops.detailsVersion} + 1`,
        })
        .where(eq(shops.orgId, orgId));
    }
    bump("shop");
  }

  // 2. brand
  if (des.brand && actionByOp.get(operationLookupKey("brand", "brand")) === "update") {
    const mergedBrand = { ...beforeSnapshot.resources.brand, ...des.brand };
    await setBrand(tx, orgId, brandInput(mergedBrand as unknown as Record<string, unknown>));
    bump("brand");
  }

  // 3. checkoutTheme
  if (
    des.checkoutTheme &&
    actionByOp.get(operationLookupKey("checkoutTheme", "checkoutTheme")) === "update"
  ) {
    await saveCheckoutTheme(tx, orgId, {
      theme: des.checkoutTheme,
      expectedVersion: beforeState.checkoutThemeVersion,
    });
    bump("checkoutTheme");
  }

  // 4. checkoutSettings
  if (
    des.checkoutSettings &&
    actionByOp.get(operationLookupKey("checkoutSettings", "checkoutSettings")) === "update"
  ) {
    const curSettings = beforeSnapshot.resources.checkoutSettings;
    const patch: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(des.checkoutSettings)) {
      if (
        canonicalJsonStringify((curSettings as Record<string, unknown>)[k] ?? null) !==
        canonicalJsonStringify(v ?? null)
      ) {
        patch[k] = v;
      }
    }
    if (Object.keys(patch).length > 0) {
      await saveCheckoutSettings(tx, orgId, {
        ...patch,
        expectedVersion: beforeState.checkoutSettingsVersion,
      });
      bump("checkoutSettings");
    }
  }

  // 5. checkoutBlocks (respects prune semantics; preserves unmanaged blocks when prune=false)
  if (des.checkoutBlocks !== undefined) {
    const hasBlockDelta = plan.operations.some(
      (op) => op.resource_type === "checkoutBlocks" && op.action !== "unchanged",
    );
    if (hasBlockDelta) {
      const desIds = new Set(des.checkoutBlocks.map((b) => b.id));
      const mergedBlocks: CheckoutBlock[] = [...des.checkoutBlocks];
      if (!prune) {
        for (const existingBlock of beforeSnapshot.resources.checkoutBlocks) {
          if (!desIds.has(existingBlock.id)) {
            mergedBlocks.push(existingBlock);
          }
        }
      }
      await saveCheckoutBlocks(tx, orgId, mergedBlocks, beforeState.checkoutBlocksVersion);
      bump("checkoutBlocks");
      if (prune) {
        for (const op of plan.operations) {
          if (op.resource_type === "checkoutBlocks" && op.action === "delete") {
            bump("pruned");
          }
        }
      }
    }
  }

  // 6. policies (upserts + opt-in deletes)
  if (des.policies !== undefined) {
    for (const p of des.policies) {
      const action = actionByOp.get(operationLookupKey("policies", p.type));
      if (action === "create" || action === "update") {
        await setPolicy(tx, orgId, { type: p.type, bodyHtml: p.body });
        bump("policies");
      }
    }
    if (prune) {
      for (const op of plan.operations) {
        if (op.resource_type === "policies" && op.action === "delete") {
          await setPolicy(tx, orgId, {
            type: op.key as keyof typeof POLICY_TYPES,
            bodyHtml: "",
          });
          bump("pruned");
        }
      }
    }
  }

  // 7. notifications (upserts + opt-in reverts)
  if (des.notifications !== undefined) {
    const emptyPolicy = { prefixes: [] as readonly string[] };
    for (const [handle, cfg] of Object.entries(des.notifications)) {
      const action = actionByOp.get(operationLookupKey("notifications", handle));
      if (action === "create" || action === "update") {
        const h = handle as NotificationHandle;
        const spec = NOTIFICATION_CATALOGUE[h];
        const payload: Record<string, unknown> = {
          subject: cfg.subject,
          ...(spec.canDisable ? { enabled: cfg.enabled } : {}),
        };
        for (const f of COPY_FIELDS) {
          if (spec.copyFields.includes(f) && !spec.lockedCopyFields.includes(f)) {
            payload[f] = cfg[f];
          }
        }
        const parsedInput = notificationUpdateInput(h, payload, emptyPolicy);
        const existing = beforeState.notificationsByHandle.get(h);
        await updateNotification(tx, orgId, h, parsedInput, actorId, existing?.version);
        bump("notifications");
      }
    }
    if (prune) {
      for (const op of plan.operations) {
        if (op.resource_type === "notifications" && op.action === "delete") {
          const h = op.key as NotificationHandle;
          const spec = NOTIFICATION_CATALOGUE[h];
          const existing = beforeState.notificationsByHandle.get(h);
          let ver = existing?.version;
          if (spec.canDisable && existing && existing.enabled !== spec.defaultEnabled) {
            const updated = await updateNotification(
              tx,
              orgId,
              h,
              { enabled: spec.defaultEnabled },
              actorId,
              ver,
            );
            ver = updated.notification.version;
          }
          await revertNotification(tx, orgId, h, actorId, ver);
          bump("pruned");
        }
      }
    }
  }

  // 8. shippingRates (zones + rates with injective structured keys)
  if (des.shippingRates !== undefined) {
    for (const dz of des.shippingRates.zones) {
      const zAction = actionByOp.get(operationLookupKey("shippingZones", dz.name));
      let zoneId: string;
      if (zAction === "create") {
        const created = await createZone(tx, orgId, {
          name: dz.name,
          position: undefined,
          countries: [...dz.countries],
          regions: [...dz.regions],
          active: dz.active,
          profileId: undefined,
        });
        zoneId = created.id;
        bump("shippingZones");
      } else {
        const existing = beforeState.zonesByName.get(dz.name)!;
        zoneId = existing.id;
        if (zAction === "update") {
          await updateZone(tx, orgId, existing.id, existing.version, {
            name: dz.name,
            position: undefined,
            countries: [...dz.countries],
            regions: [...dz.regions],
            active: dz.active,
            profileId: undefined,
          });
          bump("shippingZones");
        }
      }

      const existingRates = beforeState.zonesByName.get(dz.name)?.ratesByName;
      for (const dr of dz.rates) {
        const rAction = actionByOp.get(
          operationLookupKey("shippingRates", shippingRateOperationKey(dz.name, dr.name)),
        );
        if (rAction === "create") {
          await createRate(tx, orgId, zoneId, {
            name: dr.name,
            kind: dr.kind,
            amountMinor: BigInt(dr.amountMinor),
            minWeightGrams: dr.minWeightGrams,
            maxWeightGrams: dr.maxWeightGrams,
            minSubtotalMinor: dr.minSubtotalMinor === null ? null : BigInt(dr.minSubtotalMinor),
            maxSubtotalMinor: dr.maxSubtotalMinor === null ? null : BigInt(dr.maxSubtotalMinor),
            freeOverMinor: dr.freeOverMinor === null ? null : BigInt(dr.freeOverMinor),
            position: undefined,
            active: dr.active,
          });
          bump("shippingRates");
        } else if (rAction === "update") {
          const existingRate = existingRates?.get(dr.name);
          if (existingRate) {
            await updateRate(tx, orgId, existingRate.id, existingRate.version, {
              name: dr.name,
              kind: dr.kind,
              amountMinor: BigInt(dr.amountMinor),
              minWeightGrams: dr.minWeightGrams,
              maxWeightGrams: dr.maxWeightGrams,
              minSubtotalMinor: dr.minSubtotalMinor === null ? null : BigInt(dr.minSubtotalMinor),
              maxSubtotalMinor: dr.maxSubtotalMinor === null ? null : BigInt(dr.maxSubtotalMinor),
              freeOverMinor: dr.freeOverMinor === null ? null : BigInt(dr.freeOverMinor),
              position: undefined,
              active: dr.active,
            });
            bump("shippingRates");
          }
        }
      }

      if (prune && existingRates) {
        for (const op of plan.operations) {
          if (
            op.resource_type === "shippingRates" &&
            op.action === "delete" &&
            op.zone_name === dz.name &&
            op.rate_name !== undefined
          ) {
            const existingRate = existingRates.get(op.rate_name);
            if (existingRate) {
              await deleteRate(tx, orgId, existingRate.id, existingRate.version);
              bump("pruned");
            }
          }
        }
      }
    }

    if (prune) {
      for (const op of plan.operations) {
        if (op.resource_type === "shippingZones" && op.action === "delete") {
          const existing = beforeState.zonesByName.get(op.key);
          if (existing) {
            await deleteZone(tx, orgId, existing.id, existing.version);
            bump("pruned");
          }
        }
      }
    }
  }

  // 9. exchangeRates creates/updates BEFORE markets (markets in foreign currencies need stored rates)
  if (des.exchangeRates !== undefined) {
    for (const dr of des.exchangeRates) {
      const action = actionByOp.get(operationLookupKey("exchangeRates", dr.quoteCurrency));
      if (action === "create" || action === "update") {
        if (dr.quoteCurrency === beforeState.shopCurrency) {
          throw new ConfigAdapterError(
            "VALIDATION_FAILED",
            "Exchange rate quoteCurrency cannot match the shop base currency.",
          );
        }
        await setExchangeRate(tx, orgId, dr.quoteCurrency, dr.rate, "manual");
        bump("exchangeRates");
      }
    }
  }

  // 10. markets (delete pruned markets before creating/updating so country claims don't collide)
  if (des.markets !== undefined) {
    if (prune) {
      for (const op of plan.operations) {
        if (op.resource_type === "markets" && op.action === "delete") {
          const existing = beforeState.marketsByHandle.get(op.key);
          if (existing) {
            try {
              await deleteMarket(tx, orgId, existing.id, existing.version);
            } catch {
              throw new ConfigAdapterError("STALE_PLAN", "Cannot prune primary or in-use market.");
            }
            bump("pruned");
          }
        }
      }
    }
    for (const dm of des.markets) {
      const action = actionByOp.get(operationLookupKey("markets", dm.handle));
      if (action === "create") {
        try {
          await createMarket(tx, orgId, {
            handle: dm.handle,
            name: dm.name,
            countries: [...dm.regions],
            currency: dm.baseCurrency,
            rounding: dm.roundingEnabled ? "ends_99" : "none",
            enabled: dm.enabled,
          });
        } catch {
          throw new ConfigAdapterError("VALIDATION_FAILED", "Failed to create market.");
        }
        bump("markets");
      } else if (action === "update") {
        const existing = beforeState.marketsByHandle.get(dm.handle);
        if (existing) {
          try {
            await updateMarket(tx, orgId, existing.id, existing.version, {
              handle: dm.handle,
              name: dm.name,
              countries: [...dm.regions],
              currency: dm.baseCurrency,
              rounding: dm.roundingEnabled ? "ends_99" : "none",
              enabled: dm.enabled,
            });
          } catch {
            throw new ConfigAdapterError("VALIDATION_FAILED", "Failed to update market.");
          }
          bump("markets");
        }
      }
    }
  }

  // 11. exchangeRates deletes AFTER markets (effective consistency already verified before mutations)
  if (prune && des.exchangeRates !== undefined) {
    for (const op of plan.operations) {
      if (op.resource_type === "exchangeRates" && op.action === "delete") {
        await tx
          .delete(exchangeRates)
          .where(
            and(
              eq(exchangeRates.orgId, orgId),
              eq(exchangeRates.baseCurrency, beforeState.shopCurrency),
              eq(exchangeRates.quoteCurrency, op.key),
            ),
          );
        bump("pruned");
      }
    }
  }

  const afterState = await loadShopConfigState(tx, orgId, false);
  const afterSnapshot = afterState.envelope;
  const afterComputedSha = computeCommerceConfigV1Sha256(afterSnapshot.resources);

  // Verify post-apply canonical digest integrity and convergence before inserting receipts or committing.
  if (
    !safeStringEquals(afterComputedSha, afterSnapshot.content_sha256) ||
    !safeStringEquals(afterSnapshot.content_sha256, plan.desired_content_sha256)
  ) {
    throw new ConfigAdapterError(
      "STALE_PLAN",
      "Post-apply effective configuration did not converge to the planned digest.",
    );
  }

  const afterRevision = commerceConfigRevisionFromSha256(afterSnapshot.content_sha256);

  const receipt: CommerceConfigV1ApplyReceipt = {
    schema: COMMERCE_CONFIG_V1_SCHEMA_ID,
    schema_version: COMMERCE_CONFIG_V1_SCHEMA_VERSION,
    applied: true,
    dry_run: false,
    prune,
    idempotent_replay: false,
    before_revision: beforeRevision,
    after_revision: afterRevision,
    before_content_sha256: beforeSnapshot.content_sha256,
    after_content_sha256: afterSnapshot.content_sha256,
    plan_hash: plan.plan_hash,
    plan,
    applied_counts: appliedCounts,
    applied_at: appliedAt,
  };

  assertNoAdapterSecrets(afterSnapshot);
  assertNoAdapterSecrets(receipt);

  if (idempotencyKeySha256) {
    await tx.insert(configApplyReceipts).values({
      orgId,
      idempotencyKeySha256,
      requestFingerprintSha256,
      actorId,
      actorKind,
      planHash: plan.plan_hash,
      beforeRevision,
      afterRevision,
      afterContentSha256: afterSnapshot.content_sha256,
      destructiveCount: plan.summary.delete,
      applied: true,
      receiptJson: receipt as unknown as Record<string, unknown>,
      effectiveConfig: afterSnapshot as unknown as Record<string, unknown>,
    });
  }

  return { receipt, effectiveConfig: afterSnapshot };
}

/**
 * Executes a validated declarative configuration apply inside an existing tenant-scoped
 * transaction (`tx`), holding the shop advisory lock so callers (such as governed executors)
 * can atomically commit domain mutations, idempotency receipts, and governance ledger writes
 * in a single PostgreSQL transaction.
 */
export async function applyCommerceConfigInTx(
  tx: Tx,
  rawOrgId: string,
  desiredRaw: unknown,
  options: CommerceConfigApplyOptions = {},
): Promise<CommerceConfigApplyOutcome> {
  const snapshot = captureCommerceApplySnapshot(rawOrgId, desiredRaw, options);
  return applyCommerceConfigSnapshotInTx(tx, snapshot);
}

export async function applyCommerceConfigV1(
  db: Db,
  rawOrgId: string,
  desiredRaw: unknown,
  options: CommerceConfigApplyOptions = {},
): Promise<CommerceConfigApplyOutcome> {
  const snapshot = captureCommerceApplySnapshot(rawOrgId, desiredRaw, options);
  return withTx(
    db,
    (tx) => applyCommerceConfigSnapshotInTx(tx, snapshot),
    { orgId: snapshot.orgId },
  );
}
