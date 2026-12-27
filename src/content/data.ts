// Custom data: metafield definitions and values, metaobject definitions and entries, and the files references can point at.
// Reads serve the Storefront API; writes serve the admin API and run in the caller's transaction.
import { randomUUIDv7 } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { keyedDigest } from "../shop/secrets.ts";
import { and, asc, eq, gt, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Queryable, Tx } from "../db/client.ts";
import * as cm from "../db/schema.ts";
import type { FieldDefinition, MetafieldOwnerType } from "../db/schema.ts";
import { allocateLegacyIds, requireVersion, summary } from "../admin/catalog.ts";
import { queueEvent, queueProduct } from "../admin/events.ts";
import { userError, WriteError } from "../admin/input.ts";
import { gid, parseGid } from "../format.ts";
import { array, bool, handle as readHandle, nullableStr, object, oneOf, optStr, str } from "./input.ts";
import { validateSectionFields } from "./sections/validation.ts";
import { fileKindOf } from "../storage/port.ts";
import { queueContentEvent, slugify } from "./common.ts";
import { isReferenceType, normalizeValue, parseReferenceGid, parseType, referencedGids, REFERENCE_TARGETS } from "./values.ts";
import { canVerifyValidations, checkValidationInput, regexBudget, validationProblem, type RegexBudget } from "./validations.ts";
import { carriedOrderValue, orderValueStub } from "./order-metafield-values.ts";
import { definitionCategoryIds, definitionConstraints } from "./definition-constraints.ts";
import { standardTemplate, standardTemplateByKey, type StandardMetafieldTemplate } from "./standard-metafields.ts";

// Order values are not written through the generic admin routes: their params, buyer's text included, would be stored in governance history.
// Checkout writes them, and so does Admin GraphQL metafieldsSet, whose request keeps only a stub of each value (governedMetafieldInputs, order-metafield-values.ts).
// Customer metafields use the same stubbed transport on both Admin REST and GraphQL so customer values never enter governance history.
const WRITABLE_OWNERS = ["PRODUCT", "PRODUCTVARIANT", "COLLECTION", "PAGE", "ARTICLE", "BLOG", "SHOP", "LOCATION", "MARKET"] as const;
const REST_SENSITIVE_OWNERS = [...WRITABLE_OWNERS, "CUSTOMER"] as const;
export const PRIVATE_METAFIELD_OWNERS = ["ORDER", "CUSTOMER"] as const;
export const OWNER_TYPES = [...WRITABLE_OWNERS, "ORDER", "CUSTOMER"] as const;
export type MetafieldDefinition = typeof cm.metafieldDefinitions.$inferSelect;
export type MetafieldRow = typeof cm.metafields.$inferSelect;
export type MetaobjectDefinition = typeof cm.metaobjectDefinitions.$inferSelect;
export type MetaobjectRow = typeof cm.metaobjects.$inferSelect;
export type FileRow = typeof cm.files.$inferSelect;

// ---- storefront reads -----------------------------------------------------------------------------

export const definitionKey = (ownerType: string, namespace: string, key: string) => `${ownerType}:${namespace}.${key}`;

/** One statement for the requested definition keys. Omit keys for shop-wide reads. */
export async function readMetafieldDefinitions(db: Queryable, orgId: string, keys?: Pick<MetafieldRow, "ownerType" | "namespace" | "key">[]): Promise<Map<string, MetafieldDefinition>> {
  const d = cm.metafieldDefinitions;
  const selected = keys?.map((k) => and(eq(d.ownerType, k.ownerType), eq(d.namespace, k.namespace), eq(d.key, k.key)));
  const rows = await db.select().from(d).where(and(eq(d.orgId, orgId), selected ? or(...selected) ?? sql`false` : undefined));
  return new Map(rows.map((r) => [definitionKey(r.ownerType, r.namespace, r.key), r]));
}

/** The stored metafields of several resources, in one statement. `owners` is `ownerType|ownerId`. */
export async function readMetafieldRows(db: Queryable, orgId: string, owners: string[]): Promise<Map<string, MetafieldRow[]>> {
  const out = new Map<string, MetafieldRow[]>();
  if (!owners.length) return out;
  const byType = new Map<string, string[]>();
  for (const o of owners) { const [type, id] = o.split("|"); byType.set(type, [...(byType.get(type) ?? []), id]); }
  const t = cm.metafields;
  const rows = await db.select().from(t).where(and(eq(t.orgId, orgId), or(...[...byType].map(([type, ids]) => and(eq(t.ownerType, type as MetafieldOwnerType), inArray(t.ownerId, ids))))));
  for (const r of rows) { const k = `${r.ownerType}|${r.ownerId}`; out.set(k, [...(out.get(k) ?? []), r]); }
  return out;
}

export async function readMetaobjectDefinitions(db: Queryable, orgId: string): Promise<MetaobjectDefinition[]> {
  return db.select().from(cm.metaobjectDefinitions).where(eq(cm.metaobjectDefinitions.orgId, orgId)).orderBy(asc(cm.metaobjectDefinitions.legacyId));
}

/** Entries by type, by type and handle, or by legacy ids. `all` also returns drafts (admin). */
export async function readMetaobjects(db: Queryable, orgId: string, by: { type?: string; handle?: string; legacyIds?: string[]; all?: boolean }): Promise<{ row: MetaobjectRow; definition: MetaobjectDefinition }[]> {
  const o = cm.metaobjects, d = cm.metaobjectDefinitions;
  const where: (SQL | undefined)[] = [eq(o.orgId, orgId)];
  if (!by.all) where.push(eq(o.status, "active"), eq(d.storefrontAccess, true));
  if (by.type != null) where.push(eq(d.type, by.type));
  if (by.handle != null) where.push(eq(o.handle, by.handle));
  if (by.legacyIds) { if (!by.legacyIds.length) return []; where.push(inArray(sql`${o.legacyId}::text`, by.legacyIds)); }
  const rows = await db.select({ row: o, definition: d }).from(o).innerJoin(d, and(eq(d.orgId, o.orgId), eq(d.id, o.definitionId))).where(and(...where)).orderBy(asc(o.legacyId));
  return rows;
}

export async function readFiles(db: Queryable, orgId: string, legacyIds: string[]): Promise<FileRow[]> {
  if (!legacyIds.length) return [];
  return db.select().from(cm.files).where(and(eq(cm.files.orgId, orgId), inArray(sql`${cm.files.legacyId}::text`, legacyIds)));
}

// ---- admin input ----------------------------------------------------------------------------------

const MAX_NAME = 255;
/** Shopify's TOO_SHORT, TOO_LONG and INVALID_CHARACTER for a namespace or key; `at` is the path into the request the userError names. */
const keyPart = (value: unknown, field: string, at: (string | number)[] = [field]) => {
  const v = str(value, field, { max: 1000 });
  if (v.length < 2) throw userError(400, at, `${field} must be at least 2 characters`, "TOO_SHORT");
  if (v.length > 64) throw userError(400, at, `${field} must be at most 64 characters`, "TOO_LONG");
  if (!/^[A-Za-z0-9_-]+$/.test(v)) throw userError(400, at, `${field} can use letters, digits, hyphens and underscores only`, "INVALID_CHARACTER");
  return v;
};

function checkType(type: unknown, field = "type"): string {
  const t = str(type, field, { max: 64 });
  if (!parseType(t)) throw new WriteError(400, `${field}: unknown type ${t}`);
  return t;
}

/** The access a definition gives the Storefront API: Shopify's `access.storefront`, or this engine's older `storefrontAccess` boolean. */
function storefrontAccessInput(body: Record<string, unknown>, at: string[]): boolean | undefined {
  const legacy = bool(body.storefrontAccess, "storefrontAccess");
  if (body.access === undefined) return legacy;
  const access = object(body.access, "access");
  for (const key of Object.keys(access)) {
    if (key === "admin" && access.admin == null) continue;
    if (key === "admin") throw userError(400, [...at, "access", "admin"], "Admin access is set by the app that owns a definition, not for a merchant's own", "ADMIN_ACCESS_INPUT_NOT_ALLOWED");
    if (key !== "storefront" && key !== "customerAccount") throw userError(400, [...at, "access", key], `access.${key} is not supported`, "INVALID_INPUT_COMBINATION");
  }
  if (access.storefront === undefined) return legacy;
  if (access.storefront === null && body.standardTemplateId !== undefined) return false;
  const level = oneOf(access.storefront, "access.storefront", ["NONE", "PUBLIC_READ"] as const);
  if (legacy !== undefined && legacy !== (level === "PUBLIC_READ")) throw userError(400, [...at, "access", "storefront"], "access.storefront and storefrontAccess disagree", "INVALID_INPUT_COMBINATION");
  return level === "PUBLIC_READ";
}

function definitionCapabilities(body: Record<string, unknown>, at: string[]) {
  const caps = body.capabilities == null ? {} : object(body.capabilities, "capabilities");
  for (const key of Object.keys(caps)) {
    if (key !== "uniqueValues" && key !== "cartToOrderCopyable") throw userError(400, [...at, "capabilities", key], `The ${key} capability is not available on this store`, "INVALID_CAPABILITY");
  }
  function setting(key: string) {
    if (caps[key] == null) return undefined;
    const value = object(caps[key], `capabilities.${key}`);
    if (typeof value.enabled !== "boolean" || Object.keys(value).length !== 1) {
      throw userError(400, [...at, "capabilities", key], "Supply only a boolean enabled setting.", "INVALID_CAPABILITY");
    }
    return value.enabled;
  }
  const uniqueValues = setting("uniqueValues");
  const copy = caps.cartToOrderCopyable;
  const enabled = typeof copy === "boolean" ? copy : setting("cartToOrderCopyable");
  const direct = bool(body.cartToOrderCopyable, "cartToOrderCopyable");
  if (direct !== undefined && enabled !== undefined && enabled !== direct) {
    throw userError(400, [...at, "capabilities", "cartToOrderCopyable"], "The copy settings disagree", "INVALID_INPUT_COMBINATION");
  }
  return { uniqueValues, cartToOrderCopyable: direct ?? enabled };
}

function customerAccountAccessInput(body: Record<string, unknown>) {
  const access = body.access === undefined ? undefined : object(body.access, "access");
  return access?.customerAccount == null ? undefined : oneOf(access.customerAccount, "access.customerAccount", ["NONE", "READ", "READ_WRITE"]);
}

function checkDefinitionCapabilities(owner: MetafieldOwnerType, type: string, input: Partial<ReturnType<typeof metafieldDefinitionInput>>) {
  if (input.customerAccountAccess && input.customerAccountAccess !== "NONE"
    && (owner !== "CUSTOMER" || !parseType(type) || isReferenceType(type) || input.namespace?.startsWith("app--") || input.namespace?.startsWith("$app"))) {
    throw userError(400, ["definition", "access", "customerAccount"], "Account access requires a merchant customer field without references.", "INVALID_INPUT_COMBINATION");
  }
  if (owner === "ORDER" || owner === "CUSTOMER") {
    if (input.storefrontAccess) {
      throw userError(
        400,
        ["definition", "access", "storefront"],
        owner === "ORDER" ? "Order metafields are private" : "Customer metafields are private",
        "INVALID_INPUT_COMBINATION",
      );
    }
    if (owner === "ORDER" && input.uniqueValues) {
      throw userError(400, ["definition", "capabilities", "uniqueValues"], "Order metafield values can repeat across orders", "INVALID_CAPABILITY");
    }
  }
  if (input.cartToOrderCopyable && (owner !== "ORDER" || isReferenceType(type))) {
    throw userError(400, ["definition", "capabilities", "cartToOrderCopyable"], "Only non-reference order metafields can be copied from a cart", "INVALID_CAPABILITY");
  }
}

const activationFields = ["ownerType", "standardTemplateId", "pin", "access", "capabilities"];
const definitionFields = [
  "ownerType", "namespace", "key", "name", "description", "type", "validations", "constraints", "constraintsUpdates",
  "pin", "access", "capabilities", "storefrontAccess", "cartToOrderCopyable", "expectedVersion",
];

export function metafieldDefinitionInput(body: Record<string, unknown>) {
  const at = ["definition"];
  const standardTemplateId = optStr(body.standardTemplateId, "standardTemplateId", { max: 64 });
  const fields = standardTemplateId === undefined ? definitionFields : activationFields;
  for (const key of Object.keys(body)) {
    if (!fields.includes(key)) throw userError(400, [...at, key], `${key} is not supported for this definition.`, "INVALID_INPUT_COMBINATION");
  }
  return {
    standardTemplateId,
    ownerType: body.ownerType === undefined ? undefined : oneOf(body.ownerType, "ownerType", OWNER_TYPES),
    namespace: body.namespace === undefined ? undefined : keyPart(body.namespace, "namespace", [...at, "namespace"]),
    key: body.key === undefined ? undefined : keyPart(body.key, "key", [...at, "key"]),
    name: optStr(body.name, "name", { max: MAX_NAME }),
    description: nullableStr(body.description, "description", { max: 2000, empty: true }),
    type: body.type === undefined ? undefined : checkType(body.type),
    /** Checked against the type where the definition is written, because an update does not name the type. */
    validations: body.validations as unknown,
    constraints: definitionConstraints(body),
    storefrontAccess: storefrontAccessInput(body, at),
    customerAccountAccess: customerAccountAccessInput(body),
    ...definitionCapabilities(body, at),
    pin: bool(body.pin, "pin"),
  };
}

/** A metafield's owner id, namespace, key and type, checked the same for every owner type. */
const metafieldFields = (body: Record<string, unknown>, at: string) => ({
  ownerId: str(body.ownerId, `${at}.ownerId`, { max: 64 }),
  namespace: keyPart(body.namespace, `${at}.namespace`),
  key: keyPart(body.key, `${at}.key`),
  type: body.type === undefined ? undefined : checkType(body.type, `${at}.type`),
});

export function metafieldInput(raw: unknown, at: string) {
  const body = object(raw, at);
  return { ownerType: oneOf(body.ownerType, `${at}.ownerType`, WRITABLE_OWNERS), ...metafieldFields(body, at), value: body.value };
}
export type MetafieldInput = ReturnType<typeof metafieldInput>;
/** A metafield to set: one the admin routes write, or a private order/customer metafield. */
export type MetafieldSetInput = Omit<MetafieldInput, "ownerType"> & {
  ownerType: MetafieldInput["ownerType"] | "ORDER" | "CUSTOMER";
  compareDigest?: string | null;
};

export function metafieldDigest(orgId: string, row: { id: string; type: string; value: string }) {
  return keyedDigest(orgId, "metafield-compare", [row.id, row.type, row.value]);
}

function precondition(m: Record<string, unknown>, index: number) {
  const digest = m.compareDigest;
  if (digest === undefined) return {};
  if (digest !== null && (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest))) {
    throw userError(400, ["metafields", index, "compareDigest"], "Invalid compare digest", "INVALID_COMPARE_DIGEST");
  }
  return { compareDigest: digest };
}

export function accountMetafieldInput(ownerId: string, raw: Record<string, unknown>, i: number): MetafieldSetInput & { ownerType: "CUSTOMER" } {
  const at = ["metafields", i];
  if (raw.type != null && (typeof raw.type !== "string" || !parseType(raw.type))) {
    throw userError(400, [...at, "type"], "Unsupported metafield type.", "INVALID_TYPE");
  }
  return {
    ownerType: "CUSTOMER", ownerId, type: raw.type ?? undefined, value: raw.value,
    key: keyPart(raw.key, "key", [...at, "key"]), namespace: keyPart(raw.namespace, "namespace", [...at, "namespace"]),
    ...precondition(raw, i),
  };
}

export type MetafieldDeleteInput = Omit<MetafieldInput, "ownerType" | "value" | "type"> & { ownerType: MetafieldInput["ownerType"] | "CUSTOMER" };
/** The `metafields` array of a set or delete request (at most 25 identifiers). */
export const metafieldInputs = (body: Record<string, unknown>) => (array(body.metafields, "metafields", 25) ?? []).map((m, i) => metafieldInput(m, `metafields[${i}]`));

export function restDeleteMetafieldInputs(body: Record<string, unknown>): MetafieldDeleteInput[] {
  return (array(body.metafields, "metafields", 25) ?? []).map((raw, i) => {
    const at = `metafields[${i}]`;
    const m = object(raw, at);
    return { ownerType: oneOf(m.ownerType, `${at}.ownerType`, REST_SENSITIVE_OWNERS), ...metafieldFields(m, at) };
  });
}

/**
 * The params of a cm.metafield.set request from Admin REST (which allows CUSTOMER with stubbing, and still refuses ORDER)
 * or Admin GraphQL (which allows both ORDER and CUSTOMER with stubbing).
 */
export function governedMetafieldParams(orgId: string, body: Record<string, unknown>, opts: { allowOrder?: boolean } = { allowOrder: true }) {
  const orderValues: string[] = [];
  const metafields = (array(body.metafields, "metafields", 25) ?? []).map((raw, i) => {
    const at = `metafields[${i}]`;
    const m = object(raw, at);
    const isPrivate = m.ownerType === "CUSTOMER" || (opts.allowOrder !== false && m.ownerType === "ORDER");
    if (!isPrivate) return { ...metafieldInput(m, at), ...precondition(m, i) };
    const value = str(m.value, `${at}.value`, { max: 5_000_000, empty: true });
    orderValues.push(value);
    return { ownerType: m.ownerType as "ORDER" | "CUSTOMER", ...metafieldFields(m, at), ...precondition(m, i), ...orderValueStub(orgId, value) };
  });
  return { body: { metafields }, orderValues };
}

/**
 * The `metafields` of a stored cm.metafield.set request. An order or customer entry holds no value, only its stub: the value is the one the running call carries for that digest.
 * A request run by anyone else (approved later, or replayed by hand) has none and is refused before anything is written.
 */
export function governedMetafieldInputs(orgId: string, body: Record<string, unknown>): MetafieldSetInput[] {
  return (array(body.metafields, "metafields", 25) ?? []).map((raw, i) => {
    const at = `metafields[${i}]`;
    const m = object(raw, at);
    if (m.ownerType !== "ORDER" && m.ownerType !== "CUSTOMER") return { ...metafieldInput(m, at), ...precondition(m, i) };
    const value = carriedOrderValue(orgId, m.valueDigest);
    if (value === undefined) {
      throw userError(409, ["metafields", i, "value"], `${at}.value was not kept with the request (private metafield values are never stored): send the call again`, "INVALID");
    }
    return { ownerType: m.ownerType, ...metafieldFields(m, at), ...precondition(m, i), value };
  });
}

// Definition eligibility and query predicates must agree, including for older stored definitions.
export function metaobjectFilterKind(type: string) {
  switch (type) {
    case "single_line_text_field": case "multi_line_text_field": case "color": case "url": return "text";
    case "list.single_line_text_field": return "list";
    case "number_integer": case "number_decimal": return "number";
    case "boolean": case "date": case "date_time": return type;
    default: return null;
  }
}

export function checkFieldFilter(type: string, path: (string | number)[]) {
  if (!metaobjectFilterKind(type)) {
    throw userError(400, [...path, "capabilities", "adminFilterable", "enabled"], `Filtering is unavailable for ${type}`, "FIELD_TYPE_INVALID");
  }
}

export function fieldDefinitionsInput(value: unknown, at = "fieldDefinitions"): FieldDefinition[] | undefined {
  const list = array(value, at, 40);
  if (!list) return undefined;
  const seen = new Set<string>();
  return list.map((raw, i) => {
    const f = object(raw, `${at}[${i}]`);
    const path = ["definition", at, i];
    const key = keyPart(f.key, `${at}[${i}].key`, [...path, "key"]);
    if (seen.has(key)) throw userError(400, [...path, "key"], `${at}: duplicate key ${key}`, "DUPLICATE_FIELD_INPUT");
    seen.add(key);
    const type = checkType(f.type, `${at}[${i}].type`);
    const description = nullableStr(f.description, `${at}[${i}].description`, { max: 2000, empty: true });
    const caps = f.capabilities == null ? {} : object(f.capabilities, `${at}[${i}].capabilities`);
    let capabilities: FieldDefinition["capabilities"];
    if (caps.adminFilterable != null) {
      const field = `${at}[${i}].capabilities.adminFilterable`;
      const enabled = bool(object(caps.adminFilterable, field).enabled, `${field}.enabled`);
      if (enabled === undefined) throw userError(400, [...path, "capabilities", "adminFilterable", "enabled"], "Specify whether filtering is enabled", "BLANK");
      if (enabled) checkFieldFilter(type, path);
      capabilities = { adminFilterable: { enabled } };
    }
    return {
      key, name: str(f.name ?? key, `${at}[${i}].name`, { max: MAX_NAME }), type, ...(description ? { description } : {}),
      ...(capabilities && { capabilities }),
      required: bool(f.required, `${at}[${i}].required`) ?? false, validations: checkValidationInput(type, f.validations, [...path, "validations"]) ?? [],
    };
  });
}

/** Shopify's `access.storefront` and `capabilities.publishable` of a metaobject definition; `storefrontAccess` still works. */
export function metaobjectDefinitionInput(body: Record<string, unknown>) {
  const type = body.type === undefined ? undefined : str(body.type, "type", { max: 64 });
  if (type !== undefined && !/^[a-z0-9][a-z0-9_-]{1,63}$/.test(type)) throw userError(400, ["definition", "type"], "type must be lowercase letters, digits, hyphens or underscores", "INVALID");
  let storefrontAccess = bool(body.storefrontAccess, "storefrontAccess");
  if (body.access !== undefined) {
    const access = object(body.access, "access");
    for (const key of Object.keys(access)) {
      if (key === "admin") throw userError(400, ["definition", "access", "admin"], "Admin access is set by the app that owns a definition, not for a merchant's own", "ADMIN_ACCESS_INPUT_NOT_ALLOWED");
      if (key !== "storefront") throw userError(400, ["definition", "access", key], `access.${key} is not supported`, "INVALID");
    }
    if (access.storefront !== undefined) storefrontAccess = oneOf(access.storefront, "access.storefront", ["NONE", "PUBLIC_READ"] as const) === "PUBLIC_READ";
  }
  let publishable: boolean | undefined;
  if (body.capabilities !== undefined) {
    const capabilities = object(body.capabilities, "capabilities");
    for (const key of Object.keys(capabilities)) {
      if (key !== "publishable") throw userError(400, ["definition", "capabilities", key], `The ${key} capability is not available on this store`, "INVALID_CAPABILITY");
    }
    if (capabilities.publishable !== undefined) publishable = bool(object(capabilities.publishable, "capabilities.publishable").enabled, "capabilities.publishable.enabled");
  }
  return {
    type, name: optStr(body.name, "name", { max: MAX_NAME }), description: nullableStr(body.description, "description", { max: 2000, empty: true }),
    displayNameKey: nullableStr(body.displayNameKey, "displayNameKey", { max: 64 }), fieldDefinitions: fieldDefinitionsInput(body.fieldDefinitions),
    storefrontAccess, publishable,
  };
}

export function metaobjectInput(body: Record<string, unknown>) {
  const values = body.values == null ? undefined : object(body.values, "values");
  if (values && body.fields !== undefined) throw userError(400, ["metaobject", "values"], "Use either fields or values", "INVALID");
  let fields: Record<string, unknown> | undefined;
  if (Array.isArray(body.fields)) {
    fields = Object.create(null) as Record<string, unknown>;
    for (const [i, item] of (array(body.fields, "fields", 250) ?? []).entries()) {
      const field = object(item, `fields[${i}]`);
      const key = str(field.key, `fields[${i}].key`, { max: 64 });
      if (Object.hasOwn(fields, key)) throw new WriteError(400, `fields[${i}].key occurs twice`);
      fields[key] = str(field.value, `fields[${i}].value`, { max: 200_000, empty: true });
    }
  } else if (body.fields !== undefined) {
    fields = object(body.fields, "fields");
  }
  let status = body.status === undefined ? undefined : oneOf(body.status, "status", ["active", "draft"] as const);
  if (body.capabilities !== undefined) {
    const capabilities = object(body.capabilities, "capabilities");
    const publishable = object(capabilities.publishable, "capabilities.publishable");
    if (status !== undefined) throw new WriteError(400, "Set either status or capabilities.publishable.status");
    status = oneOf(publishable.status, "capabilities.publishable.status", ["ACTIVE", "DRAFT"] as const) === "ACTIVE" ? "active" : "draft";
  }
  return {
    type: optStr(body.type, "type", { max: 64 }), handle: body.handle === undefined ? undefined : readHandle(body.handle),
    ...(values && { values }), ...(body.capabilities !== undefined && { usesPublishable: true }),
    fields: fields ? Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v === null ? null : (typeof v === "string" ? v : (() => { throw new WriteError(400, `fields.${k} must be text (lists are JSON text)`); })())])) : undefined,
    status,
  };
}

export function fileInput(body: Record<string, unknown>) {
  const url = str(body.url, "url", { max: 2048 });
  try { if (!/^https?:$/.test(new URL(url).protocol)) throw new Error(); } catch { throw new WriteError(400, "url must be an http(s) URL"); }
  const num = (v: unknown, f: string) => (v === undefined || v === null ? null : typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : (() => { throw new WriteError(400, `${f} must be a whole number`); })());
  const mimeType = nullableStr(body.mimeType, "mimeType", { max: 255 }) ?? null;
  return {
    kind: oneOf(body.kind ?? fileKindOf(mimeType) ?? "image", "kind", ["image", "generic_file", "video"] as const), url, alt: nullableStr(body.alt, "alt", { max: 1000, empty: true }) ?? null,
    mimeType, width: num(body.width, "width"), height: num(body.height, "height"), sizeBytes: num(body.sizeBytes, "sizeBytes"),
  };
}

// ---- references and owners --------------------------------------------------------------------------

export const OWNER_TABLES = {
  PRODUCT: cm.products, PRODUCTVARIANT: cm.variants, COLLECTION: cm.collections, PAGE: cm.pages, ARTICLE: cm.articles, BLOG: cm.blogs, LOCATION: cm.locations, MARKET: cm.markets, ORDER: cm.orders, CUSTOMER: cm.customers,
} as const;

/** A metafield's owner must exist in this shop; the shop's own owner id is the org id. Returns the owning product id when the owner is a product or variant (its page must be refreshed). */
async function checkOwner(tx: Tx, orgId: string, ownerType: MetafieldSetInput["ownerType"], ownerId: string, at: string): Promise<string | null> {
  if (!/^[0-9a-f-]{36}$/i.test(ownerId)) throw new WriteError(400, `${at}.ownerId must be a UUID`);
  if (ownerType === "SHOP") {
    if (ownerId !== orgId) throw new WriteError(400, `${at}.ownerId must be the org id for SHOP`);
    return null;
  }
  const t = OWNER_TABLES[ownerType];
  if (ownerType === "PRODUCTVARIANT") {
    const [v] = await tx.select({ productId: cm.variants.productId }).from(cm.variants).where(and(eq(cm.variants.orgId, orgId), eq(cm.variants.id, ownerId)));
    if (!v) throw new WriteError(400, `${at}: no such variant`);
    return v.productId;
  }
  const lookup = tx.select({ id: t.id }).from(t as typeof cm.products).where(and(eq(t.orgId, orgId), eq(t.id, ownerId)));
  // A market deletion must see any fields being attached before it removes the owner.
  const [row] = await (ownerType === "MARKET" ? lookup.for("key share") : lookup);
  if (!row) throw new WriteError(400, `${at}: no such ${ownerType.toLowerCase()}`);
  return ownerType === "PRODUCT" ? ownerId : null;
}

const FILE_KIND: Record<string, FileRow["kind"]> = { MediaImage: "image", GenericFile: "generic_file", Video: "video" };

/** Every gid must name a resource that exists. One statement per kind of resource. */
export async function assertReferencesExist(tx: Tx, orgId: string, gids: string[], at: string) {
  const byType = new Map<string, Set<string>>();
  for (const g of gids) {
    const p = parseReferenceGid(g);
    if (!p) throw new WriteError(400, `${at}: ${g} is not a gid`);
    byType.set(p.type, (byType.get(p.type) ?? new Set()).add(p.id));
  }
  const tables: Record<string, typeof cm.products> = {
    Product: cm.products, ProductVariant: cm.variants as never, Collection: cm.collections as never, OnlineStorePage: cm.pages as never, Article: cm.articles as never, Metaobject: cm.metaobjects as never,
  };
  for (const [type, ids] of byType) {
    // Shopify Standard Product Taxonomy values are global external taxonomy identifiers validated by GID format, not tenant-owned rows.
    if (type === "TaxonomyValue") continue;
    const list = [...ids];
    if (type in FILE_KIND) {
      const rows = await tx.select({ id: sql<string>`${cm.files.legacyId}::text` }).from(cm.files).where(and(eq(cm.files.orgId, orgId), eq(cm.files.kind, FILE_KIND[type]), inArray(sql`${cm.files.legacyId}::text`, list)));
      if (rows.length !== list.length) throw new WriteError(400, `${at}: a referenced ${type} does not exist`);
      continue;
    }
    const t = tables[type];
    if (!t) throw new WriteError(400, `${at}: cannot reference a ${type}`);
    const rows = await tx.select({ id: sql<string>`${t.legacyId}::text` }).from(t).where(and(eq(t.orgId, orgId), inArray(sql`${t.legacyId}::text`, list)));
    if (rows.length !== list.length) throw new WriteError(400, `${at}: a referenced ${type} does not exist`);
  }
}

function checkReferenceTargets(type: string, value: string, at: string) {
  const base = parseType(type)!.base;
  const allowed = REFERENCE_TARGETS[base];
  for (const g of referencedGids(type, value)) {
    const p = parseReferenceGid(g);
    if (!p || !allowed.includes(p.type)) throw new WriteError(400, `${at}: ${g} is not a ${allowed.join(" or ")}`);
  }
}

// ---- admin writes: metafield definitions -------------------------------------------------------------

const definitionEvent = (topic: string, tx: Tx, orgId: string, d: MetafieldDefinition) =>
  queueContentEvent(tx, orgId, topic, { id: Number(d.legacyId), admin_graphql_api_id: gid("MetafieldDefinition", d.legacyId), owner_type: d.ownerType, namespace: d.namespace, key: d.key, name: d.name, type: d.type });

/** The most definitions of one owner type that can be pinned (Shopify's PINNED_LIMIT_REACHED). */
export const PINNED_LIMIT = 20;
/** Owner types whose admin page can show pinned metafields. The shop has no resource page of its own. */
const PINNABLE = new Set<string>(OWNER_TYPES.filter((t) => t !== "SHOP"));

/**
 * Serializes everything that changes the pin order of one owner type: a pin, an unpin, an update that pins, a delete of a pinned definition. The lock is
 * taken before any definition row is locked, so two of them can never wait on each other's rows (they used to, and Postgres ended one with a deadlock).
 * It is held until the transaction ends and may be taken again by the same transaction.
 */
async function lockPinOrder(tx: Tx, orgId: string, ownerType: MetafieldOwnerType) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${orgId}:pin-order:${ownerType}`}, 0))`);
}

/** Reads one definition for a change: takes the pin-order lock of its owner type first (the owner type never changes), then locks the row. */
async function lockDefinition(tx: Tx, orgId: string, id: string, expectedOwner?: string) {
  const t = cm.metafieldDefinitions;
  const [owner] = await tx.select({ ownerType: t.ownerType }).from(t).where(and(eq(t.orgId, orgId), eq(t.id, id)));
  if (!owner) throw new WriteError(404, "Metafield definition not found");
  await lockPinOrder(tx, orgId, owner.ownerType);
  const [current] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, id))).for("no key update");
  if (!current || (expectedOwner !== undefined && (current.ownerType !== expectedOwner || current.appId !== null))) {
    throw new WriteError(404, "Metafield definition not found");
  }
  requireMerchantField(current.namespace, current);
  return current;
}

/** The definitions of one owner type, in pin order. The caller holds the pin-order lock. */
async function lockOwnerDefinitions(tx: Tx, orgId: string, ownerType: MetafieldOwnerType) {
  await lockPinOrder(tx, orgId, ownerType);
  const t = cm.metafieldDefinitions;
  return tx.select({ id: t.id, pinnedPosition: t.pinnedPosition }).from(t).where(and(eq(t.orgId, orgId), eq(t.ownerType, ownerType))).orderBy(asc(t.pinnedPosition), asc(t.legacyId));
}

/** Serializes writes of one metafield key's values with a change to the definition's unique-values setting, so a duplicate cannot slip in between the check and the change. */
async function lockValueKey(tx: Tx, orgId: string, ownerType: string, namespace: string, key: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`${orgId}:values:${ownerType}:${namespace}:${key}`}, 0))`);
}

/** Renumbers the pinned definitions of an owner type 1..n, keeping their order, after one leaves the list. */
async function compactPins(tx: Tx, orgId: string, ownerType: MetafieldOwnerType) {
  await tx.execute(sql`
    update base.cm__metafield_definitions d set pinned_position = r.n
    from (select id, row_number() over (order by pinned_position) as n from base.cm__metafield_definitions
          where org_id = ${orgId} and owner_type = ${ownerType} and pinned_position is not null) r
    where d.org_id = ${orgId} and d.id = r.id and d.pinned_position is distinct from r.n`);
}

async function pinDefinition(tx: Tx, orgId: string, current: MetafieldDefinition, activating = false): Promise<void> {
  const at = activating ? ["pin"] : ["definition"];
  if (!PINNABLE.has(current.ownerType)) throw userError(400, at, `Definitions of ${current.ownerType} cannot be pinned`, "UNSUPPORTED_PINNING");
  const rows = await lockOwnerDefinitions(tx, orgId, current.ownerType);
  const pinned = rows.filter((r) => r.pinnedPosition !== null);
  if (pinned.some((r) => r.id === current.id)) throw userError(409, at, "This definition is already pinned", "ALREADY_PINNED");
  if (pinned.length >= PINNED_LIMIT) throw userError(409, at, `At most ${PINNED_LIMIT} definitions of one resource can be pinned`, activating ? "LIMIT_EXCEEDED" : "PINNED_LIMIT_REACHED");
  await tx.update(cm.metafieldDefinitions).set({ pinnedPosition: pinned.length + 1 }).where(and(eq(cm.metafieldDefinitions.orgId, orgId), eq(cm.metafieldDefinitions.id, current.id)));
}

async function unpinDefinition(tx: Tx, orgId: string, current: MetafieldDefinition): Promise<void> {
  const rows = await lockOwnerDefinitions(tx, orgId, current.ownerType);
  if (!rows.some((r) => r.id === current.id && r.pinnedPosition !== null)) throw userError(409, ["definition"], "This definition is not pinned", "NOT_PINNED");
  await tx.update(cm.metafieldDefinitions).set({ pinnedPosition: null }).where(and(eq(cm.metafieldDefinitions.orgId, orgId), eq(cm.metafieldDefinitions.id, current.id)));
  await compactPins(tx, orgId, current.ownerType);
}

/** Check the stored values under the caller's value-key lock, after any migration has normalized them. */
async function assertValuesDistinct(tx: Tx, orgId: string, d: Pick<MetafieldDefinition, "ownerType" | "namespace" | "key">) {
  const m = cm.metafields;
  const [dup] = await tx.select({ value: m.value }).from(m).where(and(eq(m.orgId, orgId), eq(m.ownerType, d.ownerType), eq(m.namespace, d.namespace), eq(m.key, d.key))).groupBy(m.value).having(sql`count(*) > 1`).limit(1);
  if (dup) throw userError(400, ["definition", "capabilities", "uniqueValues"], "Two resources already hold the same value, so values cannot be required to be unique", "INVALID_CAPABILITY");
}

/** Legacy values can predate type checks. Use the same normalization and rules as metafieldsSet. */
export function normalizedDefinitionValue(def: Pick<MetafieldDefinition, "type" | "validations">, raw: string, budget: RegexBudget) {
  if (!canVerifyValidations(def.type, def.validations)) return null;
  let value: string;
  try { value = normalizeValue(def.type, raw); }
  catch (error) {
    if (error instanceof WriteError && error.status === 400) return null;
    throw error;
  }
  const problem = validationProblem(def.type, def.validations, value, budget);
  if (problem && budget.left <= 0) throw new WriteError(400, "The definition's pattern could not be checked in time");
  return problem === null ? value : null;
}

/** Bound the amount of value text in memory even for definitions covering a large catalog. */
export async function* metafieldValueBatches(db: Queryable, scope: SQL) {
  const m = cm.metafields;
  const size = 32;
  let after: bigint | undefined;
  for (;;) {
    const batch = await db.select({ legacyId: m.legacyId, type: m.type, value: m.value }).from(m)
      .where(and(scope, after === undefined ? undefined : gt(m.legacyId, after))).orderBy(m.legacyId).limit(size);
    if (batch.length) yield batch;
    if (batch.length < size) return;
    after = batch.at(-1)!.legacyId;
  }
}

async function adoptMetafields(tx: Tx, def: MetafieldDefinition) {
  // Definition grants alone confer neither personal data access nor access to historical orders.
  if (def.ownerType === "ORDER" || def.ownerType === "CUSTOMER" || def.namespace.startsWith("$app") || def.namespace.startsWith("app--")) return;
  const m = cm.metafields;
  const canonicalize = isReferenceType(def.type) || parseType(def.type)?.list;
  const scope = and(eq(m.orgId, def.orgId), eq(m.ownerType, def.ownerType), eq(m.namespace, def.namespace),
    eq(m.key, def.key), canonicalize ? undefined : ne(m.type, def.type))!;
  const budget = regexBudget();
  for await (const batch of metafieldValueBatches(tx, scope)) {
    const migrations: { id: string; value: string }[] = [];
    for (const field of batch) {
      const value = normalizedDefinitionValue(def, field.value, budget);
      if (value === null || (field.type === def.type && value === field.value)) continue;
      if (isReferenceType(def.type)) {
        try { await assertReferencesExist(tx, def.orgId, referencedGids(def.type, value), "definition"); }
        catch (error) {
          if (error instanceof WriteError && error.status === 400) continue;
          throw error;
        }
      }
      migrations.push({ id: String(field.legacyId), value });
    }
    if (!migrations.length) continue;
    const ids = migrations.map((row) => row.id);
    const values = migrations.map((row) => row.value);
    await tx.update(m).set({ type: def.type, value: sql`adopted.canonical`, updatedAt: sql`clock_timestamp()`, version: sql`${m.version} + 1` })
      .from(sql`unnest(${sql.param(ids)}::bigint[], ${sql.param(values)}::text[]) as adopted(field_id, canonical)`)
      .where(and(scope, eq(m.legacyId, sql`adopted.field_id`)));
  }
}

/** Under the value-key lock, activation must leave every existing value and its version intact. */
async function checkStandardValues(tx: Tx, orgId: string, ownerType: MetafieldOwnerType, template: StandardMetafieldTemplate) {
  const m = cm.metafields;
  const scope = and(eq(m.orgId, orgId), eq(m.ownerType, ownerType), eq(m.namespace, template.namespace), eq(m.key, template.key))!;
  const conflict = () => userError(409, ["definition", "standardTemplateId"],
    "Existing metafields are incompatible with this standard definition.", "UNSTRUCTURED_ALREADY_EXISTS");
  const budget = regexBudget();
  const checkReferences = isReferenceType(template.type);
  for await (const batch of metafieldValueBatches(tx, scope)) {
    const references: string[] = [];
    for (const field of batch) {
      if (field.type !== template.type) throw conflict();
      const value = normalizedDefinitionValue(template, field.value, budget);
      if (value === null) throw conflict();
      if (checkReferences) references.push(...referencedGids(template.type, value));
    }
    if (references.length) {
      try { await assertReferencesExist(tx, orgId, references, "definition"); }
      catch (error) {
        if (error instanceof WriteError && error.status === 400) throw conflict();
        throw error;
      }
    }
  }
}

export async function createMetafieldDefinition(tx: Tx, orgId: string, input: Partial<ReturnType<typeof metafieldDefinitionInput>>) {
  const at = ["definition"];
  const { ownerType, standardTemplateId } = input;
  if (!ownerType) throw userError(400, [...at, "ownerType"], "ownerType is required", "BLANK");
  const template = standardTemplateId === undefined ? undefined : standardTemplate(standardTemplateId);
  if (standardTemplateId !== undefined && !template) {
    throw userError(400, [...at, "standardTemplateId"], "Standard metafield template not found.", "TEMPLATE_NOT_FOUND");
  }
  if (template && !template.ownerTypes.includes(ownerType)) {
    throw userError(400, [...at, "ownerType"], "This template is unavailable for the selected owner type.", "INVALID");
  }
  const { namespace, key, type, name, description, validations: rules } = template ?? input;
  if (!namespace) throw userError(400, [...at, "namespace"], "namespace is required", "BLANK");
  if (!key) throw userError(400, [...at, "key"], "key is required", "BLANK");
  if (!type) throw userError(400, [...at, "type"], "type is required", "BLANK");
  requireMerchantField(namespace);
  if (!template && standardTemplateByKey(namespace, key)?.ownerTypes.includes(ownerType)) {
    throw userError(400, [...at, "key"], "Activate the standard definition for this namespace and key.", "RESERVED_NAMESPACE_KEY");
  }
  checkDefinitionCapabilities(ownerType, type, input);
  await lockPinOrder(tx, orgId, ownerType); // the same order as every other change: pin order first, then value keys
  const t = cm.metafieldDefinitions;
  const [taken] = await tx.select({ id: t.id }).from(t).where(and(eq(t.orgId, orgId), eq(t.ownerType, ownerType), eq(t.namespace, namespace), eq(t.key, key)));
  if (taken) throw userError(409, [...at, "key"], `A ${ownerType.toLowerCase()} definition for ${namespace}.${key} already exists`, "TAKEN");
  const validations = checkValidationInput(type, rules) ?? [];
  const categoryIds = template ? [] : await definitionCategoryIds(tx, orgId, ownerType, input.constraints);
  await lockValueKey(tx, orgId, ownerType, namespace, key);
  if (template) await checkStandardValues(tx, orgId, ownerType, template);
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(t).values({
    orgId, id: randomUUIDv7(), legacyId, standardTemplateId, ownerType, namespace, key, name: name ?? key, description: description ?? null,
    type, validations, storefrontAccess: input.storefrontAccess ?? template?.visibleToStorefrontApi ?? (ownerType !== "ORDER" && ownerType !== "CUSTOMER"), uniqueValues: input.uniqueValues ?? false,
    customerAccountAccess: input.customerAccountAccess ?? "NONE", categoryIds,
    cartToOrderCopyable: input.cartToOrderCopyable ?? false,
  }).returning();
  if (!template) await adoptMetafields(tx, row);
  if (row.uniqueValues) await assertValuesDistinct(tx, orgId, row);
  if (input.pin) await pinDefinition(tx, orgId, row, !!template);
  const [made] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, row.id)));
  await definitionEvent("metafield_definitions/create", tx, orgId, made);
  return summary(made);
}

export async function updateMetafieldDefinition(tx: Tx, orgId: string, id: string, expected: number, input: ReturnType<typeof metafieldDefinitionInput>, expectedOwner?: string) {
  const t = cm.metafieldDefinitions;
  const current = await lockDefinition(tx, orgId, id, expectedOwner);
  requireVersion(expected, current.version);
  if (input.standardTemplateId !== undefined) {
    throw userError(400, ["definition", "standardTemplateId"], "A template can only be activated on creation.", "INVALID_INPUT_COMBINATION");
  }
  if (current.standardTemplateId !== null) {
    for (const key of ["name", "description", "validations", "constraints"] as const) {
      if (input[key] === undefined || (key !== "constraints" && isDeepStrictEqual(input[key], current[key]))) continue;
      throw userError(400, ["definition", key], `A standard definition's ${key} cannot change.`, "INVALID_INPUT_COMBINATION");
    }
  }
  // Shopify's update input names the definition by owner type, namespace and key, and its type never changes: repeating them is fine, changing them is not.
  const same = (a: string | undefined, b: string) => a === undefined || a === b;
  if (!same(input.ownerType, current.ownerType) || !same(input.namespace, current.namespace) || !same(input.key, current.key) || !same(input.type, current.type)) {
    throw userError(400, ["definition"], "ownerType, namespace, key and type cannot change", "INVALID_INPUT_COMBINATION");
  }
  checkDefinitionCapabilities(current.ownerType, current.type, { ...input, namespace: current.namespace });
  if (current.appId && input.customerAccountAccess && input.customerAccountAccess !== "NONE") {
    throw userError(400, ["definition", "access", "customerAccount"], "Account access requires a merchant-owned field.", "INVALID_INPUT_COMBINATION");
  }
  const validations = checkValidationInput(current.type, input.validations);
  const categoryIds = await definitionCategoryIds(tx, orgId, current.ownerType, input.constraints, current.categoryIds);
  const enablingUnique = input.uniqueValues && !current.uniqueValues;
  if (validations !== undefined || enablingUnique || input.customerAccountAccess !== undefined) await lockValueKey(tx, orgId, current.ownerType, current.namespace, current.key);
  if (enablingUnique) await assertValuesDistinct(tx, orgId, current);
  const [row] = await tx.update(t).set({
    name: input.name, description: input.description, validations, storefrontAccess: input.storefrontAccess, uniqueValues: input.uniqueValues,
    customerAccountAccess: input.customerAccountAccess, categoryIds,
    cartToOrderCopyable: input.cartToOrderCopyable, updatedAt: sql`now()`, version: current.version + 1,
  }).where(and(eq(t.orgId, orgId), eq(t.id, id))).returning();
  if (input.pin === true && current.pinnedPosition === null) await pinDefinition(tx, orgId, row);
  if (input.pin === false && current.pinnedPosition !== null) await unpinDefinition(tx, orgId, row);
  const [done] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, id)));
  await definitionEvent("metafield_definitions/update", tx, orgId, done);
  return summary(done);
}

/** Shopify's metafieldDefinitionPin and metafieldDefinitionUnpin. The definition moves to the end of the pinned list, or leaves it and the rest close up. */
export async function setDefinitionPinned(tx: Tx, orgId: string, id: string, expected: number, pinned: boolean, expectedOwner?: string) {
  const t = cm.metafieldDefinitions;
  const current = await lockDefinition(tx, orgId, id, expectedOwner);
  requireVersion(expected, current.version);
  if (pinned) await pinDefinition(tx, orgId, current); else await unpinDefinition(tx, orgId, current);
  const [row] = await tx.update(t).set({ updatedAt: sql`now()`, version: current.version + 1 }).where(and(eq(t.orgId, orgId), eq(t.id, id))).returning();
  await definitionEvent("metafield_definitions/update", tx, orgId, row);
  return { ...summary(row), pinnedPosition: row.pinnedPosition };
}

/** Deleting a definition hides its values from the storefront; the values stay unless `deleteValues` is set. */
export async function deleteMetafieldDefinition(tx: Tx, orgId: string, id: string, expected: number, deleteValues: boolean, expectedOwner?: string) {
  const t = cm.metafieldDefinitions;
  const current = await lockDefinition(tx, orgId, id, expectedOwner);
  requireVersion(expected, current.version);
  // Removing the definition also removes permission to change any retained customer values.
  if (deleteValues || current.customerAccountAccess !== "NONE") await lockValueKey(tx, orgId, current.ownerType, current.namespace, current.key);
  if (deleteValues) {
    await tx.delete(cm.metafields).where(and(eq(cm.metafields.orgId, orgId), eq(cm.metafields.ownerType, current.ownerType), eq(cm.metafields.namespace, current.namespace), eq(cm.metafields.key, current.key)));
    if (current.ownerType === "PRODUCT" || current.ownerType === "PRODUCTVARIANT") {
      const prefix = current.ownerType === "PRODUCT" ? "metafield" : "variant_metafield";
      const key = `${prefix}:${current.namespace}.${current.key}`;
      await tx.delete(cm.filterSettings).where(and(eq(cm.filterSettings.orgId, orgId), eq(cm.filterSettings.key, key)));
    }
  }
  await tx.delete(t).where(and(eq(t.orgId, orgId), eq(t.id, id)));
  if (current.pinnedPosition !== null) await compactPins(tx, orgId, current.ownerType);
  await definitionEvent("metafield_definitions/delete", tx, orgId, current);
  return summary(current);
}

// ---- admin writes: metafield values ---------------------------------------------------------------------

/** A definition with unique values refuses a value another resource of the owner type holds. Serialized per definition, so two writes cannot both pass. */
async function assertValueUnique(tx: Tx, orgId: string, def: MetafieldDefinition, ownerId: string, value: string, index: number) {
  const m = cm.metafields;
  const [taken] = await tx.select({ id: m.id }).from(m).where(and(eq(m.orgId, orgId), eq(m.ownerType, def.ownerType), eq(m.namespace, def.namespace), eq(m.key, def.key), eq(m.value, value), sql`${m.ownerId} <> ${ownerId}::uuid`)).limit(1);
  if (taken) throw userError(400, ["metafields", index, "value"], `metafields[${index}].value is already used: ${def.namespace}.${def.key} must be unique`, "TAKEN");
}

function requireMerchantField(namespace: string, definition?: MetafieldDefinition) {
  if (namespace.startsWith("app--") || namespace.startsWith("$app") || definition?.appId) {
    throw new WriteError(403, "App-owned metafields cannot be changed here");
  }
}

type MetafieldWriter = boolean | { customerId: string };

function authorizeValue(writer: MetafieldWriter, field: MetafieldDeleteInput | MetafieldSetInput, def: MetafieldDefinition | undefined, index: number) {
  if (typeof writer === "object" && (
    field.ownerType !== "CUSTOMER" || field.ownerId !== writer.customerId ||
    def?.customerAccountAccess !== "READ_WRITE" || def.appId || !parseType(def.type) ||
    isReferenceType(def.type) || !canVerifyValidations(def.type, def.validations)
  )) {
    throw userError(403, ["metafields", index], "The customer cannot change this metafield.", "APP_NOT_AUTHORIZED");
  }
  if (writer) requireMerchantField(field.namespace, def);
}

export async function lockMetafieldKeys(tx: Tx, orgId: string, inputs: Pick<MetafieldSetInput, "ownerType" | "namespace" | "key">[]) {
  // Lock every key written, in a fixed order, before the definitions are read: a change to a key's unique-values setting then sees these values or waits for them.
  const keys = [...new Set(inputs.map((i) => `${i.ownerType}\u0000${i.namespace}\u0000${i.key}`))].sort();
  for (const k of keys) { const [ownerType, namespace, key] = k.split("\u0000") as [string, string, string]; await lockValueKey(tx, orgId, ownerType, namespace, key); }
}

/**
 * Sets many metafields (Shopify's metafieldsSet). A definition fixes the type and its validations apply, an order's as any other owner's; without one the call names the type.
 * Returns what was written. An order's value sends no webhook: orders/updated carries the order, not its metafields, and the value is the buyer's words.
 */
export async function setMetafields(tx: Tx, orgId: string, inputs: MetafieldSetInput[], writer: MetafieldWriter = false) {
  if (!inputs.length) throw new WriteError(400, "metafields must not be empty");
  if (inputs.length > 25) throw new WriteError(400, "At most 25 metafields per call");
  await lockMetafieldKeys(tx, orgId, inputs);
  const defs = await readMetafieldDefinitions(tx, orgId, inputs);
  const budget = regexBudget(); // one time limit for every pattern match of the call
  const seen = new Set<string>();
  const written: { id: string; legacyId: number; ownerType: string; ownerId: string; namespace: string; key: string; type: string; value: string; version: number; createdAt: string; updatedAt: string }[] = [];
  const productIds = new Set<string>();
  const collectionIds = new Set<string>();
  const pageIds = new Set<string>();
  for (const [i, input] of inputs.entries()) {
    const at = `metafields[${i}]`;
    const dedupe = `${input.ownerType}|${input.ownerId}|${input.namespace}|${input.key}`;
    if (seen.has(dedupe)) throw new WriteError(400, `${at}: the same metafield appears twice`);
    seen.add(dedupe);
    const def = defs.get(definitionKey(input.ownerType, input.namespace, input.key));
    authorizeValue(writer, input, def, i);
    if (typeof writer === "object" && input.type && input.type !== def?.type) {
      throw userError(400, ["metafields", i, "type"], "The type does not match the definition.", "INVALID_TYPE");
    }
    const type = def?.type ?? input.type;
    if (!type) throw new WriteError(400, `${at}.type is required when no definition exists for ${input.namespace}.${input.key}`);
    if (def && input.type && input.type !== def.type) throw new WriteError(400, `${at}.type must be ${def.type} (the definition's type)`);
    let value: string;
    try {
      value = normalizeValue(type, input.value);
    } catch (error) {
      if (!(error instanceof WriteError) || error.status !== 400) throw error;
      throw userError(400, ["metafields", i, "value"], error.message, "INVALID_VALUE");
    }
    if (def) {
      const problem = validationProblem(type, def.validations, value, budget);
      if (problem) throw userError(400, ["metafields", i, "value"], `${at}.value ${problem}`, "INVALID_VALUE");
    }
    if (isReferenceType(type)) { checkReferenceTargets(type, value, at); await assertReferencesExist(tx, orgId, referencedGids(type, value), at); }
    const productId = await checkOwner(tx, orgId, input.ownerType, input.ownerId, at);
    if (def?.uniqueValues) await assertValueUnique(tx, orgId, def, input.ownerId, value, i);
    if (productId) productIds.add(productId);
    if (input.ownerType === "COLLECTION") collectionIds.add(input.ownerId);
    if (input.ownerType === "PAGE") pageIds.add(input.ownerId);
    const [legacyId] = await allocateLegacyIds(tx, orgId);
    const stale = () => userError(409, ["metafields", i, "compareDigest"], "The metafield changed. Read it again before writing.", "STALE_OBJECT");
    const m = cm.metafields;
    if (input.compareDigest != null) {
      const [prior] = await tx.select({ id: m.id, type: m.type, value: m.value }).from(m).where(and(
        eq(m.orgId, orgId), eq(m.ownerType, input.ownerType), eq(m.ownerId, input.ownerId), eq(m.namespace, input.namespace), eq(m.key, input.key),
      )).for("update");
      if (!prior || metafieldDigest(orgId, prior) !== input.compareDigest) throw stale();
    }
    const insert = tx.insert(m).values({ orgId, id: randomUUIDv7(), legacyId, ownerType: input.ownerType, ownerId: input.ownerId, namespace: input.namespace, key: input.key, type, value });
    const target = [m.orgId, m.ownerType, m.ownerId, m.namespace, m.key];
    // Null requires an absent row. An omitted digest allows the usual unconditional upsert.
    const [row] = await (input.compareDigest === null ? insert.onConflictDoNothing({ target }) : insert.onConflictDoUpdate({
      target, set: { type, value, updatedAt: sql`clock_timestamp()`, version: sql`${m.version} + 1` },
    })).returning();
    if (!row) throw stale();
    written.push({ id: row.id, legacyId: Number(row.legacyId), ownerType: row.ownerType, ownerId: row.ownerId, namespace: row.namespace,
      key: row.key, type: row.type, value: row.value, version: row.version, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() });
  }
  await queueOwnerEvents(tx, orgId, productIds, collectionIds, pageIds);
  return { metafields: written };
}

export async function deleteMetafields(tx: Tx, orgId: string, inputs: MetafieldDeleteInput[], writer: MetafieldWriter = false) {
  if (!inputs.length) throw new WriteError(400, "metafields must not be empty");
  if (inputs.length > 25) throw new WriteError(400, "At most 25 metafields per call");
  if (writer) {
    // Approval can outlive a definition. Bind the check and deletion to the same keys as a concurrent definition change.
    await lockMetafieldKeys(tx, orgId, inputs);
    const defs = await readMetafieldDefinitions(tx, orgId, inputs);
    for (const [i, input] of inputs.entries()) {
      authorizeValue(writer, input, defs.get(definitionKey(input.ownerType, input.namespace, input.key)), i);
    }
  }
  const t = cm.metafields;
  const deleted: { ownerType: string; ownerId: string; namespace: string; key: string }[] = [];
  const productIds = new Set<string>(), collectionIds = new Set<string>(), pageIds = new Set<string>();
  for (const input of inputs) {
    const rows = await tx.delete(t).where(and(eq(t.orgId, orgId), eq(t.ownerType, input.ownerType), eq(t.ownerId, input.ownerId), eq(t.namespace, input.namespace), eq(t.key, input.key))).returning();
    if (!rows.length) continue;
    deleted.push({ ownerType: input.ownerType, ownerId: input.ownerId, namespace: input.namespace, key: input.key });
    if (input.ownerType === "PRODUCT") productIds.add(input.ownerId);
    if (input.ownerType === "PRODUCTVARIANT") {
      const [v] = await tx.select({ productId: cm.variants.productId }).from(cm.variants).where(and(eq(cm.variants.orgId, orgId), eq(cm.variants.id, input.ownerId)));
      if (v) productIds.add(v.productId);
    }
    if (input.ownerType === "COLLECTION") collectionIds.add(input.ownerId);
    if (input.ownerType === "PAGE") pageIds.add(input.ownerId);
  }
  await queueOwnerEvents(tx, orgId, productIds, collectionIds, pageIds);
  return { deleted };
}

/** A resource's metafields are part of its page, so a change refreshes the storefront's cache for it: the same webhook topics a catalog edit sends. */
async function queueOwnerEvents(tx: Tx, orgId: string, products: Set<string>, collections: Set<string>, pages: Set<string>) {
  for (const id of products) {
    const [p] = await tx.select().from(cm.products).where(and(eq(cm.products.orgId, orgId), eq(cm.products.id, id)));
    if (p) await queueProduct(tx, "products/update", p);
  }
  for (const id of collections) {
    const [c] = await tx.select().from(cm.collections).where(and(eq(cm.collections.orgId, orgId), eq(cm.collections.id, id)));
    if (c) await queueEvent(tx, orgId, "collections/update", "Collection", c);
  }
  for (const id of pages) {
    const [p] = await tx.select().from(cm.pages).where(and(eq(cm.pages.orgId, orgId), eq(cm.pages.id, id)));
    if (p) await queueEvent(tx, orgId, "pages/update", "Page", p);
  }
}

export async function listMetafields(db: Queryable, orgId: string, canReadPii: boolean, filter: { ownerType?: string; ownerId?: string; namespace?: string }) {
  const t = cm.metafields;
  const rows = await db.select().from(t).where(and(
    eq(t.orgId, orgId), canReadPii ? undefined : notInArray(t.ownerType, ["ORDER", "CUSTOMER"]),
    filter.ownerType ? eq(t.ownerType, oneOf(filter.ownerType, "ownerType", OWNER_TYPES)) : undefined,
    filter.ownerId ? eq(t.ownerId, filter.ownerId) : undefined, filter.namespace ? eq(t.namespace, filter.namespace) : undefined,
  )).orderBy(asc(t.legacyId)).limit(500);
  return rows.map((r) => ({ id: r.id, legacyId: Number(r.legacyId), ownerType: r.ownerType, ownerId: r.ownerId, namespace: r.namespace, key: r.key, type: r.type, value: r.value, version: r.version }));
}

// ---- admin writes: metaobject definitions and entries --------------------------------------------------------

const defEvent = (topic: string, tx: Tx, orgId: string, d: MetaobjectDefinition) =>
  queueContentEvent(tx, orgId, topic, { id: gid("MetaobjectDefinition", d.legacyId), type: d.type, name: d.name, updated_at: d.updatedAt.toISOString() });

export async function createMetaobjectDefinition(tx: Tx, orgId: string, input: Partial<ReturnType<typeof metaobjectDefinitionInput>>) {
  if (!input.type) throw userError(400, ["definition", "type"], "type is required", "BLANK");
  if (!input.name) throw userError(400, ["definition", "name"], "name is required", "BLANK");
  const fieldDefinitions = input.fieldDefinitions ?? [];
  if (input.displayNameKey && !fieldDefinitions.some((f) => f.key === input.displayNameKey)) throw userError(400, ["definition", "displayNameKey"], "displayNameKey must name a field", "UNDEFINED_OBJECT_FIELD");
  const [taken] = await tx.select({ id: cm.metaobjectDefinitions.id }).from(cm.metaobjectDefinitions).where(and(eq(cm.metaobjectDefinitions.orgId, orgId), eq(cm.metaobjectDefinitions.type, input.type)));
  if (taken) throw userError(409, ["definition", "type"], `A metaobject definition of type ${input.type} already exists`, "TAKEN");
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(cm.metaobjectDefinitions).values({
    orgId, id: randomUUIDv7(), legacyId, type: input.type, name: input.name, description: input.description ?? null, displayNameKey: input.displayNameKey ?? null,
    fieldDefinitions, storefrontAccess: input.storefrontAccess ?? true, publishable: input.publishable ?? true,
  }).returning();
  await defEvent("metaobject_definitions/create", tx, orgId, row);
  return summary(row);
}

export async function updateMetaobjectDefinition(tx: Tx, orgId: string, id: string, expected: number, input: ReturnType<typeof metaobjectDefinitionInput>) {
  const t = cm.metaobjectDefinitions;
  const [current] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, id))).for("no key update");
  if (!current) throw new WriteError(404, "Metaobject definition not found");
  requireVersion(expected, current.version);
  if (input.type && input.type !== current.type) throw userError(400, ["definition", "type"], "type cannot change", "INVALID");
  const fieldDefinitions = input.fieldDefinitions?.map((field) => {
    const previous = current.fieldDefinitions.find((f) => f.key === field.key);
    if (!previous) return field;
    if (previous.type !== field.type) throw new WriteError(400, `The type of field ${field.key} cannot change`);
    // Settings clients can resubmit the field list without exposing capability controls.
    if (previous.capabilities && !field.capabilities) return { ...field, capabilities: previous.capabilities };
    return field;
  }) ?? current.fieldDefinitions;
  const displayNameKey = input.displayNameKey === undefined ? current.displayNameKey : input.displayNameKey;
  if (displayNameKey && !fieldDefinitions.some((f) => f.key === displayNameKey)) throw new WriteError(400, "displayNameKey must name a field");
  const [row] = await tx.update(t).set({
    name: input.name, description: input.description, displayNameKey, fieldDefinitions, storefrontAccess: input.storefrontAccess, publishable: input.publishable, updatedAt: sql`now()`, version: current.version + 1,
  }).where(and(eq(t.orgId, orgId), eq(t.id, id))).returning();
  // Without the publishable capability there are no drafts: the entries that were drafts go live (Shopify does the same).
  if (input.publishable === false && current.publishable) {
    const live = await tx.update(cm.metaobjects).set({ status: "active", updatedAt: sql`now()`, version: sql`${cm.metaobjects.version} + 1` })
      .where(and(eq(cm.metaobjects.orgId, orgId), eq(cm.metaobjects.definitionId, id), eq(cm.metaobjects.status, "draft"))).returning();
    for (const entry of live) await objectEvent("metaobjects/update", tx, orgId, row, entry);
  }
  await defEvent("metaobject_definitions/update", tx, orgId, row);
  return summary(row);
}

export async function deleteMetaobjectDefinition(tx: Tx, orgId: string, id: string, expected: number) {
  const t = cm.metaobjectDefinitions;
  const [current] = await tx.select().from(t).where(and(eq(t.orgId, orgId), eq(t.id, id))).for("no key update");
  if (!current) throw new WriteError(404, "Metaobject definition not found");
  requireVersion(expected, current.version);
  const [inUse] = await tx.select({ id: cm.metaobjects.id }).from(cm.metaobjects).where(and(eq(cm.metaobjects.orgId, orgId), eq(cm.metaobjects.definitionId, id))).limit(1);
  if (inUse) throw new WriteError(409, "Delete the entries of this definition first");
  await tx.delete(t).where(and(eq(t.orgId, orgId), eq(t.id, id)));
  await defEvent("metaobject_definitions/delete", tx, orgId, current);
  return summary(current);
}

/** Checks entry values against the definition's fields and returns them in stored form. `partial` leaves out fields the patch does not mention. */
async function checkFields(tx: Tx, orgId: string, def: MetaobjectDefinition, fields: Record<string, string | null>, base: Record<string, string>): Promise<Record<string, string>> {
  const out: Record<string, string> = { ...base };
  const budget = regexBudget(); // one time limit for every pattern match of the entry
  for (const key of Object.keys(fields)) if (!def.fieldDefinitions.some((f) => f.key === key)) throw new WriteError(400, `fields.${key}: the definition has no such field`);
  for (const f of def.fieldDefinitions) {
    if (!(f.key in fields)) continue;
    const raw = fields[f.key];
    if (raw === null || raw === "") { delete out[f.key]; continue; }
    const value = normalizeValue(f.type, raw, "metaobject");
    const problem = validationProblem(f.type, f.validations ?? [], value, budget);
    if (problem) throw userError(400, ["metaobject", "fields", f.key], `fields.${f.key} ${problem}`, "INVALID_VALUE");
    if (isReferenceType(f.type)) { checkReferenceTargets(f.type, value, `fields.${f.key}`); await assertReferencesExist(tx, orgId, referencedGids(f.type, value), `fields.${f.key}`); }
    out[f.key] = value;
  }
  for (const f of def.fieldDefinitions) if (f.required && out[f.key] === undefined) throw new WriteError(400, `fields.${f.key} is required`);
  await validateSectionFields(tx, orgId, def.type, out);
  return out;
}

/** Resolve typed JSON against the locked definition. `values` replaces the entire entry, while `fields` patches it. */
async function entryFields(tx: Tx, orgId: string, def: MetaobjectDefinition, input: ReturnType<typeof metaobjectInput>, current?: MetaobjectRow) {
  if (!def.publishable && input.usesPublishable) {
    throw userError(400, ["metaobject", "capabilities", "publishable"], `${def.name} is not publishable`, "CAPABILITY_NOT_ENABLED");
  }
  if (!def.publishable && input.status === "draft") throw userError(400, ["metaobject", "status"], `${def.name} entries cannot be drafts: the definition is not publishable`, "CAPABILITY_NOT_ENABLED");
  if (!input.values) {
    if (current && !input.fields) return current.fields;
    return checkFields(tx, orgId, def, input.fields ?? {}, current?.fields ?? {});
  }
  const fields: Record<string, string | null> = Object.create(null);
  for (const [key, value] of Object.entries(input.values)) {
    const type = def.fieldDefinitions.find((f) => f.key === key)?.type;
    const path = ["metaobject", "values", key];
    if (!type) throw userError(400, path, "The definition has no such field", "UNDEFINED_OBJECT_FIELD");
    if (value === null) fields[key] = null;
    else if (type === "json" || type.startsWith("list.") || ["money", "weight", "dimension", "volume", "rating", "link", "rich_text_field"].includes(type)) {
      fields[key] = JSON.stringify(value);
    } else if (typeof value === "string") fields[key] = value;
    else if ((type === "boolean" && typeof value === "boolean") || (type === "number_integer" && Number.isSafeInteger(value))
      || (type === "number_decimal" && typeof value === "number" && Number.isFinite(value))) fields[key] = String(value);
    else throw userError(400, path, `Invalid value for ${type}`, "INVALID_VALUE");
  }
  return checkFields(tx, orgId, def, fields, {});
}

export const displayName = (def: MetaobjectDefinition, row: MetaobjectRow) => (def.displayNameKey ? row.fields[def.displayNameKey] : undefined) ?? row.handle;

const objectEvent = (topic: string, tx: Tx, orgId: string, def: MetaobjectDefinition, row: MetaobjectRow) =>
  queueContentEvent(tx, orgId, topic, {
    id: gid("Metaobject", row.legacyId), handle: row.handle, type: def.type, display_name: displayName(def, row), updated_at: row.updatedAt.toISOString(),
  });

/**
 * Reads a definition for writing an entry, holding a share lock on its row until the transaction ends. A change to the definition (publishable turned off, the
 * definition deleted) takes the row for update, so an entry write either finishes first and is seen by that change, or waits and reads the new definition.
 * The definition row is always locked before an entry row, as updateMetaobjectDefinition does, so the two cannot wait on each other.
 */
async function definitionByType(tx: Tx, orgId: string, type: string) {
  const d = cm.metaobjectDefinitions;
  const [def] = await tx.select().from(d).where(and(eq(d.orgId, orgId), eq(d.type, type))).for("share");
  if (!def) throw new WriteError(400, `No metaobject definition of type ${type}`);
  return def;
}

export async function createMetaobject(tx: Tx, orgId: string, input: ReturnType<typeof metaobjectInput>) {
  if (!input.type) throw new WriteError(400, "type is required");
  const def = await definitionByType(tx, orgId, input.type);
  const fields = await entryFields(tx, orgId, def, input);
  const handle = input.handle ?? slugify(displayName(def, { fields, handle: "" } as MetaobjectRow) || def.type);
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [row] = await tx.insert(cm.metaobjects).values({ orgId, id: randomUUIDv7(), legacyId, definitionId: def.id, handle, fields, status: input.status ?? "active" }).returning();
  await objectEvent("metaobjects/create", tx, orgId, def, row);
  return { ...summary(row), handle: row.handle, type: def.type };
}

export async function updateMetaobject(tx: Tx, orgId: string, id: string, expected: number, input: ReturnType<typeof metaobjectInput>) {
  const o = cm.metaobjects;
  // The definition is locked before the entry (see definitionByType). Its id never changes, so it is read first without a lock, and the entry is read again after.
  const [owner] = await tx.select({ definitionId: o.definitionId }).from(o).where(and(eq(o.orgId, orgId), eq(o.id, id)));
  if (!owner) throw new WriteError(404, "Metaobject not found");
  const dt = cm.metaobjectDefinitions;
  const [def] = await tx.select().from(dt).where(and(eq(dt.orgId, orgId), eq(dt.id, owner.definitionId))).for("share");
  const [current] = await tx.select().from(o).where(and(eq(o.orgId, orgId), eq(o.id, id))).for("no key update");
  if (!current || !def) throw new WriteError(404, "Metaobject not found");
  requireVersion(expected, current.version);
  if (input.type && input.type !== def.type) throw new WriteError(400, "type cannot change");
  const fields = await entryFields(tx, orgId, def, input, current);
  const [row] = await tx.update(o).set({ fields, handle: input.handle, status: input.status, updatedAt: sql`now()`, version: current.version + 1 }).where(and(eq(o.orgId, orgId), eq(o.id, id))).returning();
  await objectEvent("metaobjects/update", tx, orgId, def, row);
  if (input.handle && input.handle !== current.handle) await objectEvent("metaobjects/update", tx, orgId, def, current); // the old handle's cache tag
  return { ...summary(row), handle: row.handle, type: def.type };
}

export async function deleteMetaobject(tx: Tx, orgId: string, id: string, expected: number) {
  const o = cm.metaobjects;
  const [current] = await tx.select().from(o).where(and(eq(o.orgId, orgId), eq(o.id, id))).for("no key update");
  if (!current) throw new WriteError(404, "Metaobject not found");
  requireVersion(expected, current.version);
  const [def] = await tx.select().from(cm.metaobjectDefinitions).where(and(eq(cm.metaobjectDefinitions.orgId, orgId), eq(cm.metaobjectDefinitions.id, current.definitionId)));
  await tx.delete(o).where(and(eq(o.orgId, orgId), eq(o.id, id)));
  await objectEvent("metaobjects/delete", tx, orgId, def, current);
  return summary(current);
}

/** Creates the entry, or updates the one with this handle (Shopify's metaobjectUpsert). */
export async function upsertMetaobject(tx: Tx, orgId: string, input: ReturnType<typeof metaobjectInput>) {
  if (!input.type || !input.handle) throw new WriteError(400, "type and handle are required");
  const def = await definitionByType(tx, orgId, input.type);
  const [existing] = await tx.select().from(cm.metaobjects).where(and(eq(cm.metaobjects.orgId, orgId), eq(cm.metaobjects.definitionId, def.id), eq(cm.metaobjects.handle, input.handle))).for("no key update");
  if (!existing) return { created: true, ...(await createMetaobject(tx, orgId, input)) };
  return { created: false, ...(await updateMetaobject(tx, orgId, existing.id, existing.version, { ...input, handle: undefined })) };
}

// ---- admin writes: files -------------------------------------------------------------------------------------

export async function insertFiles(tx: Tx, orgId: string, inputs: (ReturnType<typeof fileInput> & { filename?: string })[]) {
  const ids = await allocateLegacyIds(tx, orgId, inputs.length);
  const values = inputs.map((input, index) => ({
    orgId, id: randomUUIDv7(), legacyId: ids[index], ...input,
    sizeBytes: input.sizeBytes == null ? null : BigInt(input.sizeBytes),
  }));
  const rows = await tx.insert(cm.files).values(values).returning();
  const byId = new Map(rows.map((row) => [row.id, row]));
  return values.map(({ id }) => byId.get(id)!);
}

export async function createFile(tx: Tx, orgId: string, input: ReturnType<typeof fileInput>) {
  const [row] = await insertFiles(tx, orgId, [input]);
  return { id: row.id, legacyId: Number(row.legacyId), gid: gid(row.kind === "image" ? "MediaImage" : row.kind === "video" ? "Video" : "GenericFile", row.legacyId) };
}

export async function deleteFile(tx: Tx, orgId: string, id: string) {
  const rows = await tx.delete(cm.files).where(and(eq(cm.files.orgId, orgId), eq(cm.files.id, id))).returning();
  if (!rows.length) throw new WriteError(404, "File not found");
  return { id };
}

// ---- brand ---------------------------------------------------------------------------------------------------

export function brandInput(body: Record<string, unknown>) {
  const url = (v: unknown, f: string) => {
    const s = nullableStr(v, f, { max: 2048 });
    if (s) { try { if (!/^https?:$/.test(new URL(s).protocol)) throw new Error(); } catch { throw new WriteError(400, `${f} must be an http(s) URL`); } }
    return s;
  };
  return {
    brandSlogan: nullableStr(body.slogan, "slogan", { max: 255, empty: true }), brandShortDescription: nullableStr(body.shortDescription, "shortDescription", { max: 1000, empty: true }),
    brandLogoUrl: url(body.logoUrl, "logoUrl"), brandSquareLogoUrl: url(body.squareLogoUrl, "squareLogoUrl"), brandCoverUrl: url(body.coverUrl, "coverUrl"),
  };
}

export async function setBrand(tx: Tx, orgId: string, input: ReturnType<typeof brandInput>) {
  const [row] = await tx.update(cm.shops).set({ ...input, version: sql`${cm.shops.version} + 1` }).where(eq(cm.shops.orgId, orgId)).returning({ version: cm.shops.version });
  if (!row) throw new WriteError(404, "Shop not found");
  return { version: row.version };
}
