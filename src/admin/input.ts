import { storefrontCountryCodes } from "../storefront-schema.ts";
import { TAX_CODE_PATTERN } from "../tax/product-tax-code.ts";
import { MAX_RICH_TEXT_CHARS, MAX_STORED_RICH_TEXT_CHARS, sanitizeHtml } from "./sanitize.ts";
import type { RichTextProfile } from "./sanitize.ts";

/** One entry of Shopify's userErrors: where the mistake is (a path into the input, or null), what it is, and the code Shopify's enum for the mutation names. */
export type UserErrorEntry = { field: string[] | null; message: string; code: string };

export class WriteError extends Error {
  readonly status: 400 | 403 | 404 | 409 | 413 | 422 | 429 | 502 | 503;
  /** Set by the routes that follow a Shopify mutation's input type: the 4xx body then carries `userErrors` beside `error` (refusalBody). */
  readonly userErrors?: UserErrorEntry[];

  constructor(status: WriteError["status"], message: string, userErrors?: UserErrorEntry[]) {
    super(message);
    this.status = status;
    this.userErrors = userErrors;
  }
}

export const fieldPath = (raw: string): string[] => raw.split(/[.[\]]+/).filter(Boolean);

export const defaultErrorCode = (status: number): string => {
  if (status === 404) return "NOT_FOUND";
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 413) return "PAYLOAD_TOO_LARGE";
  if (status === 502) return "UPSTREAM_ERROR";
  if (status === 503) return "SERVICE_UNAVAILABLE";
  return "INVALID";
};

/**
 * A refusal that names its one wrong field, with the field written as a path string ("returnLineItems[0].quantity") or a list.
 * `field` is null when no one field is wrong. The code is Shopify's style: INVALID for a bad value or a move the state does not allow,
 * NOT_FOUND for a record that is not there.
 */
export class UserError extends WriteError {
  readonly field: string[] | null;
  readonly code: string;

  constructor(status: WriteError["status"], message: string, opts: { field?: string | string[] | null; code?: string } = {}) {
    const raw = opts.field ?? null;
    const field = typeof raw === "string" ? fieldPath(raw) : raw;
    const code = opts.code ?? defaultErrorCode(status);
    super(status, message, [{ field, message, code }]);
    this.field = field;
    this.code = code;
  }
}

/** A refusal in Shopify's userErrors shape: `field` is the path into the input the caller sent, `code` the Shopify enum value. */
export const userError = (status: WriteError["status"], field: (string | number)[] | null, message: string, code: string) =>
  new WriteError(status, message, [{ field: field && field.map(String), message, code }]);

/** The 4xx body of a refusal: `{error}` as ever, plus `userErrors` when the refusal carries them. */
export const refusalBody = (error: WriteError) => ({
  error: error.message,
  ...(error.status < 500 ? { userErrors: error.userErrors ?? [{ field: null, message: error.message, code: error.status === 404 ? "NOT_FOUND" : "INVALID" }] } : {}),
});

type Input = Record<string, unknown>;
type Read<T> = (value: unknown, field: string) => T;

export function object(value: unknown, field: string): Input {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new UserError(400, `${field} must be an object`, { field: field === "body" ? null : field });
  }
  return value as Input;
}

function text(value: unknown, field: string): string {
  if (typeof value !== "string" || value.includes("\0")) throw new UserError(400, `${field} must be text`, { field });
  return value;
}

function nonempty(value: unknown, field: string): string {
  const result = text(value, field);
  if (!result.trim()) throw new UserError(400, `${field} must not be empty`, { field });
  return result;
}

export function uuid(value: unknown, field: string): string {
  const result = text(value, field);
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(result)) {
    throw new UserError(400, `${field} must be a UUID`, { field });
  }
  return result.toLowerCase();
}

function integer(value: unknown, field: string, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new UserError(400, `${field} must be an integer between 0 and ${max}`, { field });
  }
  return value;
}

const int32: Read<number> = (value, field) => integer(value, field, 2_147_483_647);
const minor: Read<bigint> = (value, field) => BigInt(integer(value, field, Number.MAX_SAFE_INTEGER));

const optional = <T>(read: Read<T>): Read<T | undefined> =>
  (value, field) => value === undefined ? undefined : read(value, field);

const nullable = <T>(read: Read<T>): Read<T | null> =>
  (value, field) => value === null ? null : read(value, field);

const list = <T>(read: Read<T>): Read<T[]> => (value, field) => {
  if (!Array.isArray(value)) throw new UserError(400, `${field} must be an array`, { field });
  return value.map((item, index) => read(item, `${field}[${index}]`));
};

const oneOf = <const T extends string>(...choices: T[]): Read<T> => (value, field) => {
  const choice = choices.find((item) => item === value);
  if (!choice) throw new UserError(400, `${field} must be one of ${choices.join(", ")}`, { field });
  return choice;
};

const joinPath = (prefix: string | undefined, key: string) => (prefix ? `${prefix}.${key}` : key);

/** Rejects any key in `input` not listed in `allowed` (ignoring `undefined` and `null` entries). */
export function assertKnownKeys(input: Input, allowed: Iterable<string>, prefix?: string): void {
  const known = new Set(allowed);
  const unknown = Object.keys(input).filter((key) => input[key] != null && !known.has(key));
  if (!unknown.length) return;
  const entries: UserErrorEntry[] = unknown.map((key) => {
    const path = joinPath(prefix, key);
    return { field: fieldPath(path), message: `${path} is not a supported field`, code: "UNKNOWN_FIELD" };
  });
  throw new WriteError(400, entries.map((e) => e.message).join("; "), entries);
}

export type FieldsOptions = { prefix?: string; allow?: readonly string[] };

function fields<T extends Record<string, Read<unknown>>>(input: Input, shape: T, opts: FieldsOptions = {}) {
  assertKnownKeys(input, [...Object.keys(shape), ...(opts.allow ?? [])], opts.prefix);
  return Object.fromEntries(Object.entries(shape).map(([key, read]) => [key, read(input[key], joinPath(opts.prefix, key))])) as {
    [K in keyof T]: ReturnType<T[K]>
  };
}

/** The version the caller last read, from the JSON body or, for requests without one, the `expectedVersion` query parameter. */
export function expectedVersion(input: Input, query: string | undefined): number {
  const value = input.expectedVersion ?? (query === undefined ? undefined : Number(query));
  if (value === undefined) throw new UserError(400, "expectedVersion is required", { field: "expectedVersion" });
  return int32(value, "expectedVersion");
}

const handle: Read<string> = (value, field) => {
  const result = nonempty(value, field);
  if (!/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(result)) {
    throw new UserError(400, `${field} must use lowercase letters, digits, hyphens and underscores`, { field });
  }
  return result;
};

const title: Read<string> = (value, field) => {
  const result = nonempty(value, field);
  if (result.length > 255) throw new UserError(400, `${field} must be at most 255 characters`, { field });
  return result;
};

/** Shopify's `publishDate` (DateTime): an ISO 8601 date and time, as a Date. null clears a schedule (published now). */
const publishDate: Read<Date> = (value, field) => {
  const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) throw new UserError(400, `${field} must be an ISO 8601 date and time`, { field });
  return date;
};

/**
 * Admin-authored rich text (a descriptionHtml, a page, policy or article body or summary) and a plain-text description: refused,
 * not truncated, past MAX_RICH_TEXT_CHARS. The cap applies to the input as sent, so a body accepted once is accepted again when
 * the same input is re-saved, however much sanitizing lengthens the stored form. The one message for every such field.
 */
export function richTextInput(value: unknown, field: string): string {
  const result = text(value, field);
  if (result.length > MAX_RICH_TEXT_CHARS) throw new UserError(400, `${field} must be at most ${MAX_RICH_TEXT_CHARS} characters`, { field });
  return result;
}
const richText: Read<string> = richTextInput;

/** The HTML a write stores for rich text: sanitized with the profile, and refused past MAX_STORED_RICH_TEXT_CHARS (a database bound). */
export function sanitizeRichText(raw: string, profile: RichTextProfile, field: string): string {
  const clean = sanitizeHtml(raw, profile);
  if (clean.length > MAX_STORED_RICH_TEXT_CHARS) throw new UserError(400, `${field} must be at most ${MAX_STORED_RICH_TEXT_CHARS} characters once sanitized`, { field });
  return clean;
}

const content = { title: optional(title), handle: optional(handle) };
const descriptions = { description: optional(richText), descriptionHtml: optional(richText) };
const seoReader: Read<{ title: string | null | undefined; description: string | null | undefined }> = (value, field) =>
  fields(object(value, field), { title: optional(nullable(text)), description: optional(nullable(text)) }, { prefix: field });

/** A provider tax code (db/0883): surrounding spaces are dropped, an empty code clears it. */
const taxCode: Read<string | null> = (value, field) => {
  const code = text(value, field).trim();
  if (!code) return null;
  if (!TAX_CODE_PATTERN.test(code)) throw new UserError(400, `${field} must be 1 to 64 letters, digits, or . _ : - (like txcd_99999999 or P0000000)`, { field });
  return code;
};

const productStatus = oneOf("active", "draft", "archived", "unlisted");

export const productInput = (input: Input, opts?: FieldsOptions) => {
  const { seo, ...rest } = fields({ ...input, isGiftCard: input.isGiftCard ?? input.giftCard }, {
    ...content, ...descriptions, vendor: optional(text), productType: optional(text),
    tags: optional(list(nonempty)), status: optional((value, field) => productStatus(typeof value === "string" ? value.toLowerCase() : value, field)),
    categoryId: optional(nullable(nonempty)), shopifyId: optional(nonempty), isGiftCard: optional(bool), isFinalSale: optional(bool), discountable: optional(bool),
    taxCode: optional(nullable(taxCode)), publishDate: optional(nullable(publishDate)), seo: optional(seoReader),
  }, { ...opts, allow: [...(opts?.allow ?? []), "giftCard"] });
  return { ...rest, seoTitle: seo?.title, seoDescription: seo?.description };
};

const option: Read<{ name: string; value: string }> = (value, field) =>
  fields(object(value, field), { name: nonempty, value: nonempty }, { prefix: field });

const bool: Read<boolean> = (value, field) => {
  if (typeof value !== "boolean") throw new UserError(400, `${field} must be true or false`, { field });
  return value;
};

/** A variant's side in whole millimetres, 1 to 5000 (db/0831). */
const sideMm: Read<number> = (value, field) => {
  const n = int32(value, field);
  if (n < 1 || n > 5000) throw new UserError(400, `${field} must be a whole number of millimetres from 1 to 5000`, { field });
  return n;
};
/** A Harmonized System code: 4 to 12 digits, then any dotted groups of 1 to 4 digits ("6109.10", "610910.0010"). */
const hsCode: Read<string> = (value, field) => {
  const code = text(value, field).trim();
  if (!/^[0-9]{4,12}(\.[0-9]{1,4})*$/.test(code) || code.length > 40) throw new UserError(400, `${field} must be a Harmonized System code: 4 to 12 digits, with optional dotted digit groups`, { field });
  return code;
};
/** An ISO 3166 alpha-2 country code. Lower case is taken and stored upper case. */
const countryCode: Read<string> = (value, field) => {
  const code = text(value, field).trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) throw new UserError(400, `${field} must be a two-letter ISO country code`, { field });
  return code;
};
const provinceCode: Read<string> = (value, field) => {
  const code = text(value, field).trim().toUpperCase();
  if (!/^[A-Z0-9]{1,3}$/.test(code)) throw new UserError(400, "Invalid origin subdivision code", { field });
  return code;
};

const countryHsCodes: Read<Record<string, string>> = (value, field) => {
  const byCountry: Record<string, string> = {};
  for (const [name, raw] of Object.entries(object(value, field))) {
    const code = countryCode(name, field);
    if (!storefrontCountryCodes().has(code) || byCountry[code] || typeof raw !== "string" || !/^[0-9]{6,13}$/.test(raw)) {
      throw new UserError(400, "Use a single 6 to 13 digit customs code per country", { field });
    }
    byCountry[code] = raw;
  }
  return byCountry;
};

export const VARIANT_SIDES = ["lengthMm", "widthMm", "heightMm"] as const;

export function variantInput(input: Input, opts?: FieldsOptions) {
  const patch = fields(input, {
    priceMinor: optional(minor), compareAtMinor: optional(nullable(minor)), sku: optional(nullable(text)), shopifyId: optional(nonempty),
    options: optional(list(option)),
    // ProductVariantsBulkInput's barcode, taxable, inventoryPolicy and inventoryItem{tracked, requiresShipping, measurement.weight}, flattened.
    barcode: optional(nullable(text)), taxable: optional(bool), requiresShipping: optional(bool), inventoryTracked: optional(bool),
    weightGrams: optional(nullable(int32)), inventoryPolicy: optional(oneOf("deny", "continue")),
    // inventoryItem.cost (Shopify's InventoryItem.unitCost), in minor units; null clears it.
    costMinor: optional(nullable(minor)),
    // Product media row assigned to this variant (base.cm__variants.media_id); null clears it.
    mediaId: optional(nullable(uuid)),
    // db/0831: the variant's own measurements and customs facts, for live carrier rates and declarations (src/fulfillment/live-rates.ts).
    lengthMm: optional(nullable(sideMm)), widthMm: optional(nullable(sideMm)), heightMm: optional(nullable(sideMm)),
    hsCode: optional(nullable(hsCode)), countryOfOrigin: optional(nullable(countryCode)),
    provinceOfOrigin: optional(nullable(provinceCode)), countryHsCodes: optional(countryHsCodes),
  }, opts);
  // A parcel is measured on all three sides or on none (rate-port.ts validateParcel): a write that names one side names all three, each set or
  // each null, so a variant never holds a partial measurement.
  const sides = VARIANT_SIDES.map((side) => patch[side]);
  if (sides.some((s) => s !== undefined) && !(sides.every((s) => typeof s === "number") || sides.every((s) => s === null))) {
    throw new UserError(400, "lengthMm, widthMm and heightMm are given together: all three in millimetres, or all three null", { field: "lengthMm" });
  }
  if (patch.options && new Set(patch.options.map(({ name }) => name)).size !== patch.options.length) {
    throw new UserError(400, "Option names must be unique", { field: "options" });
  }
  return patch;
}

/** Shopify's InventoryLevelInput: the quantity to stock at one location. */
const stockAt: Read<{ locationId: string; availableQuantity: number }> = (value, field) =>
  fields(object(value, field), { locationId: uuid, availableQuantity: int32 }, { prefix: field });
/** A collection's image, Shopify's CollectionInput.image ({ src, altText }); `null` removes it. Only the address and the alt text are stored. */
const collectionImage = (input: Input) => {
  if (input.image === undefined) return {};
  if (input.image === null) return { imageUrl: null, imageAlt: null, imageWidth: null, imageHeight: null, imageLegacyId: null };
  const image = object(input.image, "image");
  const src = fields(image, { src: text, altText: optional(nullable(text)) }, { prefix: "image" }).src;
  if (!/^https:\/\/\S+$/.test(src) || src.length > 2048) throw new WriteError(400, "image.src must be an https address");
  return { imageUrl: src, imageAlt: optional(nullable(text))(image.altText, "image.altText") ?? null, imageWidth: null, imageHeight: null, imageLegacyId: null };
};

const MAX_CREATE_VARIANTS = 250;

/**
 * `POST /products`: the product's own fields, and the variants it is born with (each one ProductVariantsBulkInput-shaped as variantInput reads it, plus
 * `inventoryQuantities: [{locationId, availableQuantity}]` as Shopify's InventoryLevelInput). A wrong variant field is a userError at its path, `variants[1].priceMinor`.
 */
export function productCreateInput(input: Input) {
  const product = productInput(input, { allow: ["variants"] });
  if (input.variants === undefined) return { product, variants: [] };
  if (!Array.isArray(input.variants)) throw userError(400, ["variants"], "variants must be an array", "INVALID");
  if (input.variants.length > MAX_CREATE_VARIANTS) throw userError(400, ["variants"], `Create at most ${MAX_CREATE_VARIANTS} variants at once; add the rest on the product page`, "INVALID");
  const items = input.variants.map((raw, i) => {
    try {
      const one = object(raw, `variants[${i}]`);
      return { variant: variantInput(one, { prefix: `variants.${i}`, allow: ["inventoryQuantities"] }), quantities: optional(list(stockAt))(one.inventoryQuantities, `variants.${i}.inventoryQuantities`) ?? [] };
    } catch (error) {
      if (error instanceof WriteError && !error.userErrors) throw userError(error.status, ["variants", i, error.message.split(" ")[0]!.replace(/\[(\d+)\]/g, ".$1")], error.message, "INVALID");
      throw error;
    }
  });
  items.forEach(({ variant }, i) => { if (variant.priceMinor === undefined) throw userError(400, ["variants", i, "priceMinor"], "priceMinor is required", "INVALID"); });
  return { product, variants: items };
}

export const collectionInput = (input: Input, opts?: FieldsOptions) => {
  const { seo, ...rest } = fields(input, {
    ...content, ...descriptions, sortOrder: optional(oneOf("manual", "best_selling", "title", "price", "created")),
    publishDate: optional(nullable(publishDate)), seo: optional(seoReader),
  }, { ...opts, allow: [...(opts?.allow ?? []), "image"] });
  return { ...rest, ...collectionImage(input), seoTitle: seo?.title, seoDescription: seo?.description };
};

export const pageInput = (input: Input, opts?: FieldsOptions) => {
  const { seo, body, bodyHtml, isPublished, published, ...rest } = fields(input, {
    ...content, bodyHtml: optional(richText), body: optional(richText), templateSuffix: optional(nullable(text)), publishDate: optional(nullable(publishDate)),
    // The admin calls Shopify's `isPublished` field `published`.
    isPublished: optional(bool), published: optional(bool), redirectNewHandle: optional(bool), seo: optional(seoReader),
  }, opts);
  return { ...rest, bodyHtml: body ?? bodyHtml, published: isPublished ?? published, seoTitle: seo?.title, seoDescription: seo?.description };
};

export const stockInput = (input: Input) => fields(input, {
  onHand: int32, reason: oneOf("correction", "received"), locationId: optional(uuid),
}, { allow: ["expectedVersion"] });

export function required<T>(value: T | undefined, field: string): T {
  if (value === undefined) throw new UserError(400, `${field} is required`, { field });
  return value;
}

/** The readers above, for the input parsers in other files (pricing-input.ts). */
export const readers = { fields, optional, nullable, list, oneOf, text, nonempty, int32, minor, bool };
export type Reader<T> = Read<T>;
export type Fields = Input;
