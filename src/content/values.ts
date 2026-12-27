// Metafield and metaobject field types: which ones exist, whether a value is well formed for its type, and which resources a reference
// value points at. Values are stored as text in Shopify's own wire format (a list is a JSON array text; a reference is a gid), so the
// Storefront API can return them unchanged.
import { WriteError } from "../admin/input.ts";
import { inboundGid, parseGid } from "../format.ts";

/** The schemes Shopify's url type takes, and so any link a shop types: never javascript:, data:, vbscript: or another that runs or embeds content. */
export const LINK_SCHEMES = ["http:", "https:", "mailto:", "sms:", "tel:"];
export const isLinkUrl = (value: string): boolean => LINK_SCHEMES.includes(URL.parse(value)?.protocol ?? "");
/** A link, or a relative reference (a path, a fragment), which names no scheme and so runs nothing. */
const isLinkReference = (value: string): boolean => !URL.canParse(value) || isLinkUrl(value);
/** The urls of a rich text document's nodes (its link nodes), at any depth. */
const richTextUrls = (node: unknown): unknown[] => !node || typeof node !== "object" ? []
  : [...("url" in node ? [node.url] : []), ...(Array.isArray((node as { children?: unknown }).children) ? (node as { children: unknown[] }).children.flatMap(richTextUrls) : [])];

const LISTABLE = new Set([
  "single_line_text_field", "number_integer", "number_decimal", "date", "date_time", "url", "color", "weight", "dimension", "volume", "rating", "link",
  "product_reference", "variant_reference", "collection_reference", "page_reference", "file_reference", "metaobject_reference", "article_reference", "mixed_reference",
  "product_taxonomy_value_reference",
]);
const SCALARS = new Set([...LISTABLE, "multi_line_text_field", "rich_text_field", "boolean", "json", "money", "id"]);
export const METAFIELD_TYPES = [...SCALARS, ...Array.from(LISTABLE, (type) => `list.${type}`)];

/** What a reference type may point at, as Shopify gid types. */
export const REFERENCE_TARGETS: Record<string, string[]> = {
  product_reference: ["Product"],
  variant_reference: ["ProductVariant"],
  collection_reference: ["Collection"],
  page_reference: ["OnlineStorePage"],
  article_reference: ["Article"],
  file_reference: ["MediaImage", "GenericFile", "Video"],
  metaobject_reference: ["Metaobject"],
  mixed_reference: ["Product", "ProductVariant", "Collection", "OnlineStorePage", "Article", "MediaImage", "GenericFile", "Video", "Metaobject"],
  product_taxonomy_value_reference: ["TaxonomyValue"],
};

const TAXONOMY_VALUE_GID = /^gid:\/\/shopify\/TaxonomyValue\/([A-Za-z0-9_-]+)(?:\?.*)?$/;

/** Parses a reference GID, supporting Shopify's alphanumeric TaxonomyValue ids alongside numeric resource ids. */
export function parseReferenceGid(value: string): { type: string; id: string; gid: string } | null {
  const normalized = inboundGid(value);
  const g = parseGid(normalized);
  if (g) {
    const type = g.type === "Page" ? "OnlineStorePage" : g.type;
    return { type, id: g.id, gid: g.type === "Page" ? `gid://shopify/OnlineStorePage/${g.id}` : normalized };
  }
  const tv = TAXONOMY_VALUE_GID.exec(normalized);
  if (tv) return { type: "TaxonomyValue", id: tv[1], gid: normalized };
  return null;
}

export type ParsedType = { list: boolean; base: string };

export function parseType(type: string): ParsedType | null {
  const list = type.startsWith("list.");
  const base = list ? type.slice(5) : type;
  if (!SCALARS.has(base) || (list && !LISTABLE.has(base))) return null;
  return { list, base };
}

export const isReferenceType = (type: string) => {
  const parsed = parseType(type);
  return parsed !== null && parsed.base in REFERENCE_TARGETS;
};

const bad = (type: string, why: string): never => { throw new WriteError(400, `The value is not a valid ${type}: ${why}`); };

const MAX_TEXT = 5_000_000;
const MAX_LIST = 128;
const MAX_METAFIELD_CHARS = 65_536;
const MAX_METAFIELD_LIST_BYTES = 2 * 1024 * 1024;

function scalar(base: string, value: string, type: string): string {
  switch (base) {
    case "single_line_text_field":
      if (/[\r\n]/.test(value)) bad(type, "a single line cannot contain a line break");
      return value;
    case "id":
      if (!value.trim()) bad(type, "expected a non-empty identifier");
      if (/[\r\n]/.test(value)) bad(type, "an id cannot contain a line break");
      return value;
    case "multi_line_text_field": return value;
    case "number_integer":
      if (!/^-?\d{1,18}$/.test(value)) bad(type, "expected a whole number");
      return value;
    case "number_decimal":
      if (!/^-?\d+(?:\.\d+)?$/.test(value)) bad(type, "expected a decimal number");
      return value;
    case "boolean":
      if (value !== "true" && value !== "false") bad(type, 'expected "true" or "false"');
      return value;
    case "date":
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`)) || new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) !== value) bad(type, "expected YYYY-MM-DD");
      return value;
    case "date_time":
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value) || Number.isNaN(Date.parse(value))) bad(type, "expected an ISO 8601 date and time");
      return value;
    case "url": {
      if (!URL.canParse(value)) return bad(type, "expected an absolute URL");
      if (!isLinkUrl(value)) bad(type, "expected an http, https, mailto, sms or tel URL");
      return value;
    }
    case "color":
      if (!/^#[0-9a-fA-F]{6}$/.test(value)) bad(type, "expected a colour such as #1A2B3C");
      return value;
    case "json": try { JSON.parse(value); } catch { bad(type, "expected JSON"); } return value;
    case "rich_text_field": {
      let doc: unknown;
      try { doc = JSON.parse(value); } catch { return bad(type, "expected rich text JSON"); }
      if (!doc || typeof doc !== "object" || (doc as { type?: unknown }).type !== "root" || !Array.isArray((doc as { children?: unknown }).children)) bad(type, 'expected {"type":"root","children":[...]}');
      if (richTextUrls(doc).some((url) => typeof url !== "string" || !isLinkReference(url))) bad(type, "a link url must be an http, https, mailto, sms or tel URL, or a relative path");
      return value;
    }
    case "money": return jsonShape(base, value, type, { amount: "string", currency_code: "string" });
    case "weight": case "dimension": case "volume": return jsonShape(base, value, type, { value: "number", unit: "string" });
    case "rating":
      if (!parseRating(value)) bad(type, "value, scale_min and scale_max must be finite numbers or decimal strings");
      return value;
    case "link":
      jsonShape(base, value, type, { text: "string", url: "string" });
      if (!isLinkReference(JSON.parse(value).url)) bad(type, "url must be an http, https, mailto, sms or tel URL, or a relative path");
      return value;
    default: {
      const targets = REFERENCE_TARGETS[base];
      const g = parseReferenceGid(value);
      if (!targets || !g || !targets.includes(g.type)) bad(type, `expected a gid of ${targets?.join(" or ")}`);
      return g!.gid;
    }
  }
}

function ratingNumber(raw: unknown): number | null {
  const n = typeof raw === "string" && /^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : raw;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/** Read scalar JSON text or a list item for comparisons, preserving the original wire value for storage. */
export function parseRating(item: unknown) {
  if (typeof item === "string") {
    try { item = JSON.parse(item); } catch { return null; }
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const rating = item as Record<string, unknown>;
  const value = ratingNumber(rating.value), min = ratingNumber(rating.scale_min), max = ratingNumber(rating.scale_max);
  return value === null || min === null || max === null ? null : { value, min, max };
}

function jsonShape(base: string, value: string, type: string, shape: Record<string, "string" | "number">): string {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return bad(type, `expected JSON for a ${base}`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return bad(type, `expected a JSON object for a ${base}`);
  for (const [key, kind] of Object.entries(shape)) {
    if (typeof (parsed as Record<string, unknown>)[key] !== kind) bad(type, `${key} must be a ${kind}`);
  }
  return value;
}

/** Checks `value` against `type` (throws WriteError 400) and returns it as it should be stored. */
export function normalizeValue(type: string, value: unknown, owner: "metafield" | "metaobject" = "metafield"): string {
  const parsed = parseType(type);
  if (!parsed) throw new WriteError(400, `Unknown type ${type}`);
  if (typeof value !== "string" || value.includes("\0") || value.length > MAX_TEXT) throw new WriteError(400, "value must be text");
  const checkSize = (text: string, list = false) => {
    if (owner !== "metafield") return;
    // Count Unicode code points per scalar or list item. Cap bytes first (four per code point at most).
    const limit = list ? MAX_METAFIELD_LIST_BYTES : 4 * MAX_METAFIELD_CHARS;
    if (Buffer.byteLength(text) > limit) {
      throw new WriteError(400, `Metafield ${list ? "list" : "value"} exceeds ${limit} UTF-8 bytes`);
    }
    if (!list && text.length > MAX_METAFIELD_CHARS && [...text].length > MAX_METAFIELD_CHARS) {
      throw new WriteError(400, `Metafield value exceeds ${MAX_METAFIELD_CHARS} characters`);
    }
  };
  checkSize(value, parsed.list);
  if (!parsed.list) return scalar(parsed.base, value, type);
  let items: unknown;
  try { items = JSON.parse(value); } catch { return bad(type, "expected a JSON array"); }
  if (!Array.isArray(items) || items.length > MAX_LIST) return bad(type, `expected a JSON array of at most ${MAX_LIST} values`);
  const base = parsed.base;
  const objectItems = ["money", "weight", "dimension", "volume", "rating", "link"].includes(base);
  const out = items.map((item) => {
    if (objectItems ? (!item || typeof item !== "object" || Array.isArray(item)) : typeof item !== "string") bad(type, objectItems ? "a list holds objects" : "a list holds strings");
    const text = objectItems ? JSON.stringify(item) : (item as string);
    checkSize(text);
    const checked = scalar(base, text, type);
    return objectItems ? item : checked;
  });
  const result = JSON.stringify(out);
  checkSize(result, true);
  return result;
}

/** The gids a value of a reference type holds, in order (empty for any other type). */
export function referencedGids(type: string, value: string): string[] {
  const parsed = parseType(type);
  if (!parsed || !(parsed.base in REFERENCE_TARGETS)) return [];
  if (!parsed.list) return [value];
  try { const items = JSON.parse(value); return Array.isArray(items) ? items.filter((x): x is string => typeof x === "string") : []; } catch { return []; }
}

// Preserve number tokens across the GraphQL JSON scalar and the HTTP serializer.
const { rawJSON } = JSON as JSON & { rawJSON(value: string): object };
export function jsonValue(type: string, value: string | null) {
  if (value === null || value === "[redacted]") return value;
  if (type === "boolean") return value === "true";
  if (type === "number_decimal" || type === "number_integer") return rawJSON(value.replace(/^(-?)0+(?=\d)/, "$1"));
  if (type.startsWith("list.") || ["json", "rich_text_field", "money", "weight", "dimension", "volume", "rating", "link"].includes(type)) {
    const parsed = JSON.parse(value, (_key, item, context?: { source?: string }) =>
      typeof item === "number" && context?.source && String(item) !== context.source ? rawJSON(context.source) : item);
    // JSON null is a valid scalar payload even for a non-null GraphQL field.
    return parsed === null ? rawJSON("null") : parsed;
  }
  return value;
}

/** Every value a filter could match on: a list type's items, any other type's whole value. */
export function filterValues(type: string, value: string): string[] {
  const parsed = parseType(type);
  if (!parsed?.list) return [value];
  try { const items = JSON.parse(value); return Array.isArray(items) ? items.map((x) => (typeof x === "string" ? x : JSON.stringify(x))) : [value]; } catch { return [value]; }
}
