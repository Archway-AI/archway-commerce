// Shopify wire formats: gids, cursors, Decimal money strings, timestamps, plain text from HTML.
import { storedExponent } from "./money/currencies.ts";

export function legacyIdFromString(value: string): bigint | null {
  if (!/^(?:0|-?[1-9]\d{0,18})$/.test(value)) return null;
  const id = BigInt(value);
  return id >= -9223372036854775808n && id <= 9223372036854775807n ? id : null;
}

export function gid(type: string, legacyId: string | number | bigint): string {
  return `gid://shopify/${type}/${legacyId}`;
}

const ARCHWAY_GID = "gid://archway/";

/**
 * Inbound GIDs come in either namespace, `gid://shopify/<Type>/<id>` (the Shopify compat wire) or `gid://archway/<Type>/<id>` (Archway-native callers),
 * and name the same resource. This spells an Archway GID the Shopify way so every inbound parser validates one form; anything else is returned
 * unchanged, so an unknown namespace still fails that parser. Outbound GIDs (gid() above) stay `gid://shopify/...`.
 */
export function inboundGid(value: string): string {
  return value.startsWith(ARCHWAY_GID) ? `gid://shopify/${value.slice(ARCHWAY_GID.length)}` : value;
}

// "gid://shopify/Product/42" or "gid://archway/Product/42" -> { type: "Product", id: "42" }. Anything else returns null.
export function parseGid(value: string): { type: string; id: string } | null {
  const m = /^gid:\/\/shopify\/([A-Za-z0-9]+)\/(\d+)(?:\?.*)?$/.exec(inboundGid(value));
  return m ? { type: m[1], id: m[2] } : null;
}

// Shopify prints Decimal as the shortest string that keeps one fractional digit: "40.0", "12.5", "9.99".
/** The decimals of the minor units Commerce stores in `currency`, from the currency table (src/money/currencies.ts). */
export function fractionDigits(currency: string): number {
  return storedExponent(currency);
}

export function majorUnits(minor: number | bigint, currency: string): number {
  return Number(minor) / 10 ** fractionDigits(currency);
}

export function minorUnitsForMajor(major: number, currency: string): number {
  return Math.round(major * 10 ** fractionDigits(currency));
}

export function decimal(minor: bigint | number | string, currency: string): string {
  const digits = fractionDigits(currency);
  const n = BigInt(minor);
  const neg = n < 0n;
  const abs = (neg ? -n : n).toString().padStart(digits + 1, "0");
  const whole = digits === 0 ? abs : abs.slice(0, -digits);
  let frac = digits === 0 ? "" : abs.slice(-digits).replace(/0+$/, "");
  if (frac === "") frac = "0";
  return `${neg ? "-" : ""}${whole}.${frac}`;
}

/** The amount with its currency's own number of decimals, always written out ("2000" for JPY, "12.345" for KWD, "20.00" for CAD): feed prices. */
export function fixedDecimal(minor: bigint | number | string, currency: string): string {
  const digits = fractionDigits(currency);
  const n = BigInt(minor);
  const abs = (n < 0n ? -n : n).toString().padStart(digits + 1, "0");
  return `${n < 0n ? "-" : ""}${digits === 0 ? abs : `${abs.slice(0, -digits)}.${abs.slice(-digits)}`}`;
}

export function money(minor: bigint | number | string, currency: string) {
  return { amount: decimal(minor, currency), currencyCode: currency };
}

// Decimal input (a Float from a filter) -> minor units.
export function toMinor(amount: number, currency: string): number {
  return minorUnitsForMajor(amount, currency);
}

// Storefront timestamps carry no milliseconds.
export function iso(value: Date | string | null | undefined): string {
  const d = value instanceof Date ? value : new Date(value ?? 0);
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

// Opaque cursor. Same shape Shopify uses ({"c": sort key, "v": sort value, "i": item id}); readers only rely on `i`.
export function encodeCursor(key: string, value: string | number, id: string | number | bigint): string {
  return Buffer.from(JSON.stringify({ c: key, v: value, i: Number(id) })).toString("base64url");
}

export function decodeCursor(cursor: string | null | undefined): { c: string; i: number } | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    return typeof parsed?.i === "number" ? { c: String(parsed.c ?? ""), i: parsed.i } : null;
  } catch {
    return null;
  }
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'" };

// HTML body -> plain text, the way the Storefront API serves Article.content and Page.bodySummary.
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#?\w+);/g, (m, e) => ENTITIES[e] ?? m)
    .replace(/\s+/g, " ")
    .trim();
}

// Shopify's truncateAt counts the trailing "..." inside the limit.
export function truncate(text: string, at: number | null | undefined): string {
  if (at == null || text.length <= at) return text;
  return text.slice(0, Math.max(0, at - 3)) + "...";
}
