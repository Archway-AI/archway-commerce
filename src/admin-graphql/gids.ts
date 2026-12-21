// Shopify Admin GraphQL GID, money, and handle helpers. Pure functions, no database or HTTP dependencies.
import { createHash } from "node:crypto";
import { fractionDigits, gid, inboundGid, money } from "../format.ts";
import { orderShopMoney } from "../money/shopify.ts";
export { isMarketOrder } from "../money/shopify.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGITS_RE = /^\d{1,20}$/;

export type ParsedGid = { type: string; id: string; query: URLSearchParams };

export function adminGid(type: string, id: string | number | bigint): string {
  return gid(type, id);
}

/** Parses `gid://shopify/<Type>/<id>[?query]` (or the same under `gid://archway/`) where `<id>` is digits or a UUID. Returns null on anything else. */
export function parseAdminGid(value: string | null | undefined): ParsedGid | null {
  if (typeof value !== "string") return null;
  const m = /^gid:\/\/shopify\/([A-Za-z0-9]+)\/([^?/#]+)(?:\?(.*))?$/.exec(inboundGid(value.trim()));
  if (!m) return null;
  const [, type, id, qs] = m;
  if (!DIGITS_RE.test(id) && !UUID_RE.test(id)) return null;
  return { type, id: UUID_RE.test(id) ? id.toLowerCase() : id, query: new URLSearchParams(qs ?? "") };
}

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function isNumericId(value: string): boolean {
  return DIGITS_RE.test(value);
}

export function legacyIdFromString(value: string): bigint | null {
  if (!/^(?:0|-?[1-9]\d{0,18})$/.test(value)) return null;
  const id = BigInt(value);
  return id >= -9223372036854775808n && id <= 9223372036854775807n ? id : null;
}

/** Matches either a numeric legacy id or a UUID inside a GID of the expected Shopify type. */
export function parseTypedGid(value: string | null | undefined, expectedType: string): { kind: "legacy"; legacyId: bigint } | { kind: "uuid"; id: string } | null {
  const parsed = parseAdminGid(value);
  if (!parsed || parsed.type !== expectedType) return null;
  if (DIGITS_RE.test(parsed.id)) {
    const legacyId = legacyIdFromString(String(BigInt(parsed.id)));
    return legacyId === null ? null : { kind: "legacy", legacyId };
  }
  if (UUID_RE.test(parsed.id)) return { kind: "uuid", id: parsed.id };
  return null;
}

/** Shopify InventoryLevel GID: carries the location id and the inventory item's legacy id in its query string. */
export function inventoryLevelGid(locationId: string, variantLegacyId: bigint | string | number): string {
  return `gid://shopify/InventoryLevel/${locationId}?inventory_item_id=${variantLegacyId}`;
}

export function parseInventoryLevelGid(value: string | null | undefined): { locationId: string; itemLegacyId: bigint } | null {
  const parsed = parseAdminGid(value);
  if (!parsed || parsed.type !== "InventoryLevel" || !UUID_RE.test(parsed.id)) return null;
  const item = parsed.query.get("inventory_item_id");
  if (!item || !DIGITS_RE.test(item)) return null;
  return { locationId: parsed.id, itemLegacyId: BigInt(item) };
}

const DERIVED_ID_MASK = 0x1f_ffff_ffff_ffffn;
/** The 53-bit id a number of the earlier 63-bit scheme stands for (the new id is the low 53 bits of the old one), so an id an app stored still resolves. */
export const narrowDerivedId = (legacyId: bigint): string => String(legacyId & DERIVED_ID_MASK);

/**
 * Deterministic positive 53-bit integer string for UUID-only tables when Shopify's schema requires `UnsignedInt64!`. 53 bits, so the number is exact as a JSON
 * number: a webhook body (REST ids are numbers) and GraphQL's legacyResourceId carry the same digits.
 */
export function derivedLegacyId(uuid: string): string {
  const bytes = createHash("sha256").update(uuid.toLowerCase()).digest();
  const n = bytes.readBigUInt64BE(0) & DERIVED_ID_MASK;
  return (n === 0n ? 1n : n).toString();
}

/** Shopify MoneyBag: shop and presentment money both in the shop's currency. */
export function moneyBag(minor: bigint | number | string, currency: string) {
  const m = money(minor, currency);
  return { shopMoney: m, presentmentMoney: m };
}

/** The MoneyBag of an amount of one order, given in the order's (presentment) currency, with its stored shop-money amount when there is one. */
export type OrderMoney = (minor: bigint, shopMinor?: bigint | null) => ReturnType<typeof moneyBag>;
/**
 * An order sold in a market is priced in the market's currency, and db/0283 stores the same order in the shop's
 * currency. A Shopify MoneyBag shows both. When the caller supplies no shop amount, use the amount's share of the stored shop total.
 */
export function orderMoney(o: Parameters<typeof orderShopMoney>[0]): OrderMoney {
  const presentment = o.currency.trim();
  const shop = orderShopMoney(o);
  if (!shop) return (minor) => moneyBag(minor, presentment);
  return (minor, shopMinor) => ({ shopMoney: money(shopMinor ?? shop.share(minor), shop.code), presentmentMoney: money(minor, presentment) });
}

/** Exact decimal-string parser for Shopify `Money` scalars (`"19.99"`, `"40"`, `19.99`) into integer minor units. Returns null if malformed. */
export function parseMoneyToMinor(value: unknown, currency: string): bigint | null {
  if (value === null || value === undefined) return null;
  const raw = typeof value === "number" ? (Number.isFinite(value) ? String(value) : "") : typeof value === "string" ? value.trim() : "";
  const m = /^(-)?(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!m) return null;
  const neg = Boolean(m[1]);
  const whole = m[2];
  const frac = m[3] ?? "";
  const digits = fractionDigits(currency);
  if (digits === 0 && frac.length > 0 && !/^0+$/.test(frac)) return null;
  const padded = digits === 0 ? "" : (frac + "0".repeat(digits)).slice(0, digits);
  const extra = digits === 0 ? "" : frac.slice(digits);
  let minor = BigInt(whole) * (10n ** BigInt(digits)) + (padded ? BigInt(padded) : 0n);
  if (extra.length > 0 && Number(extra[0]) >= 5) minor += 1n;
  return neg ? -minor : minor;
}

/** Converts a product title into a valid handle matching src/admin/input.ts (`/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/`). */
export function slugifyHandle(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
  return slug || "product";
}

/** Converts a Shopify WeightInput to integer grams. */
export function weightToGrams(value: number, unit: string): number {
  switch (unit) {
    case "GRAMS": return Math.round(value);
    case "KILOGRAMS": return Math.round(value * 1000);
    case "POUNDS": return Math.round(value * 453.59237);
    case "OUNCES": return Math.round(value * 28.349523125);
    default: return Math.round(value);
  }
}
