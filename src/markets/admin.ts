// Writing markets: the input of each admin write (shaped on Shopify's MarketCreateInput / MarketUpdateInput, MarketCurrencySettingsUpdateInput,
// PriceListAdjustmentInput and PriceListPriceInput), the changes themselves, and the outbox event each one queues. The executors in
// executors.ts call these with the parameters a governed request stored, and the routes in routes.ts check the same input before they ask.
//
// Shopify's names are kept where the field exists there: name, handle, enabled, regions[].countryCode, currencySettings.baseCurrency,
// webPresence.defaultLocale / alternateLocales, priceInclusions.taxPricingStrategy, priceAdjustment {type, value}, prices[].variantId /
// price {amount, currencyCode} / compareAtPrice. `rounding` and `exchangeRate` are Archway's own: Shopify's rounding is a switch, and its
// rates come from its own feed. Duties (`dutiesPricingStrategy`) are not modelled: an import duty is collected by the carrier, not by the shop.
import { randomUUIDv7 } from "node:crypto";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { UserError, WriteError, object, uuid } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { carts, checkouts, exchangeRates, marketCountries, marketPrices, markets, metafields, orders, outbox, products, shops, variants } from "../db/schema.ts";
import { CHECKOUT_CURRENCIES } from "../money/currencies.ts";
import { displayNames } from "../intl/display-names.ts";
import { decimal, fractionDigits, gid, parseGid } from "../format.ts";
import { ROUNDINGS, formatRate, parseRate } from "./convert.ts";
import type { Rounding } from "./convert.ts";
import { countriesOfMarket, currentRate, readMarket } from "./store.ts";
import { trackBackupRegion } from "./backup.ts";
import type { Market, Rate } from "./store.ts";

type Input = Record<string, unknown>;
const field = (path: string): string[] => path.split(/[.[\]]+/).filter(Boolean);
const bad = (path: string, message: string, code = "INVALID") => new UserError(400, message, { field: field(path), code });

// ---- input ----------------------------------------------------------------------------------------------------

export type MarketPatch = {
  name?: string;
  handle?: string;
  enabled?: boolean;
  primary?: boolean;
  countries?: string[];
  currency?: string;
  languages?: string[];
  defaultLanguage?: string;
  priceAdjustmentBp?: number;
  rounding?: Rounding;
  taxInclusive?: boolean;
  /** A rate to store with the market: how many units of its currency one unit of the shop currency buys. */
  exchangeRate?: { rate: string; source: string };
};

let knownCountriesCache: ReadonlySet<string> | undefined;

function knownCountries(): ReadonlySet<string> {
  if (!knownCountriesCache) {
    const names = displayNames("region");
    const known = new Set<string>();
    for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) {
      const code = String.fromCharCode(a, b);
      const name = names.of(code);
      if (name && name !== code && !/^Unknown/i.test(name)) known.add(code);
    }
    knownCountriesCache = known;
  }
  return knownCountriesCache;
}

const text = (value: unknown, path: string, max: number): string => {
  if (typeof value !== "string" || !value.trim() || value.length > max || value.includes("\0")) throw bad(path, `${path} must be text of 1 to ${max} characters`);
  return value.trim();
};

export const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "market";

export function currencyOf(value: unknown, path: string): string {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  if (!/^[A-Z]{3}$/.test(code)) throw bad(path, `${path} must be a three-letter currency code`);
  if (!CHECKOUT_CURRENCIES.includes(code)) throw bad(path, `${code} is not supported yet; the checkout takes ${CHECKOUT_CURRENCIES.join(", ")}`, "UNSUPPORTED_CURRENCY");
  return code;
}

export function parseRegions(value: unknown, path = "regions"): string[] {
  if (!Array.isArray(value) || value.length > 250) throw bad(path, `${path} must be a list of up to 250 countries`);
  if (!value.length) return [];
  const known = knownCountries();
  const seen = new Set<string>();
  return value.map((entry, i) => {
    const raw = typeof entry === "string" ? entry : (object(entry, `${path}[${i}]`).countryCode as unknown);
    const code = typeof raw === "string" ? raw.trim().toUpperCase() : "";
    if (!known.has(code)) throw bad(`${path}[${i}].countryCode`, `${String(raw)} is not a country code`);
    if (seen.has(code)) throw bad(`${path}[${i}].countryCode`, `${code} is listed twice`, "TAKEN");
    seen.add(code);
    return code;
  }).sort();
}

export function parseMarketInput(raw: Input, creating: boolean): MarketPatch {
  const out: MarketPatch = {};
  if (raw.name !== undefined) out.name = text(raw.name, "name", 255);
  else if (creating) throw bad("name", "name is required", "BLANK");
  if (raw.handle !== undefined) {
    const handle = text(raw.handle, "handle", 100);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(handle)) throw bad("handle", "handle must use lowercase letters, digits and hyphens");
    out.handle = handle;
  }
  if (raw.enabled !== undefined) { if (typeof raw.enabled !== "boolean") throw bad("enabled", "enabled must be true or false"); out.enabled = raw.enabled; }
  // MarketStatus: ACTIVE sells, DRAFT does not. `enabled` is Shopify's deprecated spelling of the same switch; if both are sent they must agree.
  if (raw.status !== undefined) {
    if (raw.status !== "ACTIVE" && raw.status !== "DRAFT") throw bad("status", "status must be ACTIVE or DRAFT");
    const active = raw.status === "ACTIVE";
    if (out.enabled !== undefined && out.enabled !== active) throw bad("status", "status and enabled disagree; send one of them");
    out.enabled = active;
  }
  if (raw.primary !== undefined) { if (typeof raw.primary !== "boolean") throw bad("primary", "primary must be true or false"); out.primary = raw.primary; }
  if (raw.regions !== undefined) out.countries = parseRegions(raw.regions);
  if (raw.currencySettings !== undefined) {
    const settings = object(raw.currencySettings, "currencySettings");
    if (settings.baseCurrency !== undefined) out.currency = currencyOf(settings.baseCurrency, "currencySettings.baseCurrency");
    // MarketCurrencySettingsUpdateInput.baseCurrencyManualRate: the merchant's own rate, kept as a stored rate from source "manual". Null asks for the automatic rate.
    if (settings.baseCurrencyManualRate != null) out.exchangeRate = parseExchangeRate({ rate: settings.baseCurrencyManualRate, source: "manual" }, "currencySettings.baseCurrencyManualRate");
    // roundingEnabled is Shopify's one switch for price points; Archway's `rounding` says which ones. On means .99 prices, off means none.
    if (settings.roundingEnabled !== undefined) {
      if (typeof settings.roundingEnabled !== "boolean") throw bad("currencySettings.roundingEnabled", "roundingEnabled must be true or false");
      out.rounding = settings.roundingEnabled ? "ends_99" : "none";
    }
  }
  if (creating && out.currency === undefined) throw bad("currencySettings.baseCurrency", "currencySettings.baseCurrency is required", "BLANK");
  if (raw.webPresence !== undefined) {
    const web = object(raw.webPresence, "webPresence");
    const locale = (v: unknown, path: string) => {
      const code = typeof v === "string" ? v.trim().toUpperCase().replace(/-.*/, "") : "";
      if (!/^[A-Z]{2,3}$/.test(code)) throw bad(path, `${path} must be a language code such as "en" or "fr"`);
      return code;
    };
    const defaultLanguage = web.defaultLocale === undefined ? undefined : locale(web.defaultLocale, "webPresence.defaultLocale");
    const alternates = web.alternateLocales === undefined ? [] : (Array.isArray(web.alternateLocales) ? web.alternateLocales : (() => { throw bad("webPresence.alternateLocales", "alternateLocales must be a list"); })()).map((l, i) => locale(l, `webPresence.alternateLocales[${i}]`));
    if (defaultLanguage) { out.defaultLanguage = defaultLanguage; out.languages = [...new Set([defaultLanguage, ...alternates])]; }
    else if (web.alternateLocales !== undefined) throw bad("webPresence.defaultLocale", "defaultLocale is required with alternateLocales", "BLANK");
  }
  if (raw.priceInclusions !== undefined) {
    const strategy = object(raw.priceInclusions, "priceInclusions").taxPricingStrategy;
    if (strategy !== "INCLUDES_TAXES_IN_PRICE" && strategy !== "ADD_TAXES_AT_CHECKOUT") throw bad("priceInclusions.taxPricingStrategy", "taxPricingStrategy must be INCLUDES_TAXES_IN_PRICE or ADD_TAXES_AT_CHECKOUT");
    out.taxInclusive = strategy === "INCLUDES_TAXES_IN_PRICE";
  }
  if (raw.priceAdjustment !== undefined) {
    const adj = object(raw.priceAdjustment, "priceAdjustment");
    const type = adj.type;
    if (type !== "PERCENTAGE_INCREASE" && type !== "PERCENTAGE_DECREASE") throw bad("priceAdjustment.type", "type must be PERCENTAGE_INCREASE or PERCENTAGE_DECREASE");
    const value = adj.value;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > (type === "PERCENTAGE_DECREASE" ? 90 : 1000)) throw bad("priceAdjustment.value", "value is a percentage: 0 to 90 for a decrease, 0 to 1000 for an increase");
    const bp = Math.round(value * 100);
    out.priceAdjustmentBp = type === "PERCENTAGE_DECREASE" ? -bp : bp;
  }
  if (raw.rounding !== undefined) {
    const r = typeof raw.rounding === "string" ? raw.rounding.toLowerCase() : "";
    if (!ROUNDINGS.includes(r as Rounding)) throw bad("rounding", `rounding must be one of ${ROUNDINGS.map((x) => x.toUpperCase()).join(", ")}`);
    const explicit = r as Rounding;
    const switched = out.rounding;
    if (switched !== undefined && (switched === "none") !== (explicit === "none")) throw bad("rounding", "rounding and currencySettings.roundingEnabled disagree; send one of them");
    out.rounding = explicit;
  }
  if (raw.exchangeRate !== undefined) {
    const explicit = parseExchangeRate(raw.exchangeRate, "exchangeRate");
    if (out.exchangeRate && out.exchangeRate.rate !== explicit.rate) throw bad("exchangeRate", "exchangeRate and currencySettings.baseCurrencyManualRate disagree; send one of them");
    out.exchangeRate = explicit;
  }
  return out;
}

export function parseExchangeRate(value: unknown, path: string): { rate: string; source: string } {
  const o = object(value, path);
  const rate = typeof o.rate === "number" ? String(o.rate) : o.rate;
  try { if (typeof rate !== "string") throw new RangeError("not text"); parseRate(rate); } catch { throw bad(`${path}.rate`, `${path}.rate must be a positive decimal with at most 10 decimals`); }
  const source = o.source === undefined ? "manual" : text(o.source, `${path}.source`, 100);
  return { rate: formatRate(parseRate(rate as string)), source };
}

// ---- outbox ---------------------------------------------------------------------------------------------------

export function marketPayload(m: Market) {
  return { id: m.id, admin_graphql_api_id: gid("Market", m.legacyId), handle: m.handle, name: m.name, enabled: m.enabled, primary: m.isPrimary, currency: m.currency, countries: m.countries, updated_at: new Date().toISOString() };
}
const queue = (tx: Tx, orgId: string, topic: "markets/create" | "markets/update" | "markets/delete" | "exchange_rates/update", payload: object) =>
  tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic, payload });

// ---- presenting -----------------------------------------------------------------------------------------------

export const presentMarket = (m: Market) => ({
  id: gid("Market", m.legacyId), uuid: m.id, handle: m.handle, name: m.name, status: m.enabled ? "ACTIVE" : "DRAFT", enabled: m.enabled, primary: m.isPrimary,
  regions: m.countries.map((countryCode) => ({ countryCode })),
  currencySettings: { baseCurrency: m.currency, roundingEnabled: m.rounding !== "none" },
  webPresence: { defaultLocale: m.defaultLanguage, alternateLocales: m.languages.filter((l) => l !== m.defaultLanguage) },
  priceInclusions: { taxPricingStrategy: m.taxInclusive ? "INCLUDES_TAXES_IN_PRICE" : "ADD_TAXES_AT_CHECKOUT" },
  priceAdjustment: { type: m.priceAdjustmentBp < 0 ? "PERCENTAGE_DECREASE" : "PERCENTAGE_INCREASE", value: Math.abs(m.priceAdjustmentBp) / 100 },
  rounding: m.rounding.toUpperCase(),
  version: m.version,
});

// ---- writes ---------------------------------------------------------------------------------------------------

async function shopCurrencyOf(tx: Tx, orgId: string): Promise<string> {
  const [shop] = await tx.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  if (!shop) throw new UserError(404, "Shop not found");
  return shop.currency.trim();
}

/** The newest stored rate of a pair is the one `at` or before now: a rate row never changes, a new one is added. */
export async function storeRate(tx: Tx, orgId: string, base: string, quote: string, rate: string, source: string, fetchedAt = new Date()) {
  const [row] = await tx.insert(exchangeRates).values({ orgId, id: randomUUIDv7(), baseCurrency: base, quoteCurrency: quote, rate, source, fetchedAt })
    .onConflictDoNothing().returning();
  if (row) await queue(tx, orgId, "exchange_rates/update", { id: row.id, base_currency: base, quote_currency: quote, rate: formatRate(parseRate(rate)), source, fetched_at: fetchedAt.toISOString() });
  return row ?? null;
}

async function claimCountries(tx: Tx, orgId: string, marketId: string, input: string[], retained: string[] = []) {
  const countries = input.filter(country => !retained.includes(country));
  if (!countries.length) return;
  const claimed = await tx.insert(marketCountries).values(countries.map(country => ({ orgId, country, marketId })))
    .onConflictDoNothing().returning({ country: marketCountries.country });
  if (claimed.length !== countries.length) {
    const saved = new Set(claimed.map(row => row.country.trim()));
    const conflict = countries.find(country => !saved.has(country))!;
    const index = input.indexOf(conflict);
    throw new UserError(409, `${conflict} is already in another market`, { field: field(`regions[${index}].countryCode`), code: "TAKEN" });
  }
}

// A quote belongs to the shop. Serialize market assignments even when the quote has no row yet,
// so concurrent market writes cannot both decide they are the only user of the same currency.
async function requireRate(tx: Tx, orgId: string, shop: string, currency: string, given: MarketPatch["exchangeRate"], marketId?: string) {
  if (currency === shop) return;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`cm-market-rate:${orgId}:${shop}:${currency}`}, 0))`);
  const current = await currentRate(tx, orgId, shop, currency);
  if (!given) {
    if (!current) throw new UserError(400, `No exchange rate from ${shop} to ${currency} is stored; send exchangeRate with the market`, { field: ["exchangeRate"], code: "MISSING_EXCHANGE_RATE" });
    return;
  }
  if (current?.source === given.source && parseRate(current.rate) === parseRate(given.rate)) return;
  const [other] = await tx.select({ id: markets.id }).from(markets).where(and(
    eq(markets.orgId, orgId), eq(markets.currency, currency), marketId ? ne(markets.id, marketId) : undefined,
  )).limit(1);
  if (other) {
    throw new UserError(409, `Other markets use ${currency}. Change its rate through the shop's exchange rates.`, { field: ["exchangeRate"], code: "INVALID" });
  }
  const stored = await storeRate(tx, orgId, shop, currency, given.rate, given.source);
  if (!stored) throw new UserError(409, "The exchange rate changed concurrently. Retry the edit.", { field: ["exchangeRate"], code: "STALE" });
}

export function presentMarketRate(rate: Rate | null) {
  return rate && {
    manualRate: rate.source === "manual" ? formatRate(parseRate(rate.rate)) : null,
    rateUpdatedAt: rate.fetchedAt.toISOString(),
  };
}

// Persist the rate with a GraphQL write so later rate changes or deletion cannot change the replayed response.
async function marketReceipt(tx: Tx, orgId: string, market: Market, base: string, createdAt: Date, snapshot: boolean) {
  const view = presentMarket(market);
  if (!snapshot) return { market: view, userErrors: [] };
  const rate = market.currency === base ? null : await currentRate(tx, orgId, base, market.currency);
  return { market: { ...view, createdAt: createdAt.toISOString(), rate: presentMarketRate(rate) }, userErrors: [] };
}

export async function createMarket(tx: Tx, orgId: string, input: MarketPatch, snapshot = false) {
  const shop = await shopCurrencyOf(tx, orgId);
  const currency = input.currency!;
  const primary = input.primary === true;
  if (primary && currency !== shop) throw new UserError(400, `The primary market sells in the shop currency (${shop})`, { field: ["currencySettings", "baseCurrency"], code: "INVALID" });
  if (primary && (await tx.select({ id: markets.id }).from(markets).where(and(eq(markets.orgId, orgId), eq(markets.isPrimary, true)))).length) {
    throw new UserError(409, "The shop already has a primary market", { field: ["primary"], code: "TAKEN" });
  }
  const handle = input.handle ?? slug(input.name!);
  const [clash] = await tx.select({ id: markets.id }).from(markets).where(and(eq(markets.orgId, orgId), eq(markets.handle, handle)));
  if (clash) throw new UserError(409, `A market with the handle ${handle} exists`, { field: ["handle"], code: "TAKEN" });
  await requireRate(tx, orgId, shop, currency, input.exchangeRate);
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const id = randomUUIDv7();
  const languages = input.languages ?? ["EN"];
  const reconcile = input.enabled !== false && input.countries?.length ? await trackBackupRegion(tx, orgId) : null;
  const [{ createdAt }] = await tx.insert(markets).values({
    orgId, id, legacyId, handle, name: input.name!, isPrimary: primary, enabled: input.enabled ?? true, currency, languages, defaultLanguage: input.defaultLanguage ?? languages[0],
    priceAdjustmentBp: input.priceAdjustmentBp ?? 0, rounding: input.rounding ?? "none", taxInclusive: input.taxInclusive ?? false,
  }).returning({ createdAt: markets.createdAt });
  await claimCountries(tx, orgId, id, input.countries ?? []);
  await reconcile?.();
  const market = (await readMarket(tx, orgId, id))!;
  await queue(tx, orgId, "markets/create", marketPayload(market));
  return marketReceipt(tx, orgId, market, shop, createdAt, snapshot);
}

export async function updateMarket(tx: Tx, orgId: string, id: string, expectedVersion: number, input: MarketPatch, snapshot = false) {
  const [row] = await tx.select().from(markets).where(and(eq(markets.orgId, orgId), eq(markets.id, id))).for("update");
  if (!row) throw new UserError(404, "Market not found");
  if (row.version !== expectedVersion) throw new UserError(409, `Market is at version ${row.version}, not ${expectedVersion}`, { code: "STALE" });
  const shop = await shopCurrencyOf(tx, orgId);
  const currency = input.currency ?? row.currency.trim();
  if (row.isPrimary && currency !== shop) throw new UserError(400, `The primary market sells in the shop currency (${shop})`, { field: ["currencySettings", "baseCurrency"] });
  if (input.primary !== undefined && input.primary !== row.isPrimary) throw new UserError(400, "Which market is primary cannot change here", { field: ["primary"] });
  if (input.handle && input.handle !== row.handle) {
    const [clash] = await tx.select({ id: markets.id }).from(markets).where(and(eq(markets.orgId, orgId), eq(markets.handle, input.handle)));
    if (clash) throw new UserError(409, `A market with the handle ${input.handle} exists`, { field: ["handle"], code: "TAKEN" });
  }
  if (currency !== row.currency.trim()) {
    // A fixed price is a bare integer in the market's currency: a new currency would relabel it (CAD 15.00 would become GBP 15.00).
    const [{ n }] = await tx.select({ n: sql<number>`count(*)::int` }).from(marketPrices).where(and(eq(marketPrices.orgId, orgId), eq(marketPrices.marketId, id)));
    if (n > 0) throw new UserError(409, "This market has fixed prices in its current currency; remove them before changing the currency", { field: ["currencySettings", "baseCurrency"], code: "FIXED_PRICES_EXIST" });
  }
  if (currency !== row.currency.trim() || input.exchangeRate) await requireRate(tx, orgId, shop, currency, input.exchangeRate, id);
  const languages = input.languages ?? row.languages;
  const reconcile = input.countries || input.enabled !== undefined ? await trackBackupRegion(tx, orgId) : null;
  await tx.update(markets).set({
    name: input.name ?? row.name, handle: input.handle ?? row.handle, enabled: input.enabled ?? row.enabled, currency,
    languages, defaultLanguage: input.defaultLanguage ?? row.defaultLanguage,
    priceAdjustmentBp: input.priceAdjustmentBp ?? row.priceAdjustmentBp, rounding: input.rounding ?? row.rounding, taxInclusive: input.taxInclusive ?? row.taxInclusive,
    updatedAt: new Date(), version: sql`${markets.version} + 1`,
  }).where(and(eq(markets.orgId, orgId), eq(markets.id, id)));
  if (input.countries) {
    const current = await countriesOfMarket(tx, orgId, id);
    const removed = current.filter(country => !input.countries?.includes(country));
    if (removed.length) await tx.delete(marketCountries).where(and(
      eq(marketCountries.orgId, orgId), eq(marketCountries.marketId, id), inArray(marketCountries.country, removed),
    ));
    await claimCountries(tx, orgId, id, input.countries, current);
  }
  await reconcile?.();
  const market = (await readMarket(tx, orgId, id))!;
  await queue(tx, orgId, "markets/update", marketPayload(market));
  return marketReceipt(tx, orgId, market, shop, row.createdAt, snapshot);
}

export async function deleteMarket(tx: Tx, orgId: string, id: string, expectedVersion: number) {
  const [row] = await tx.select().from(markets).where(and(eq(markets.orgId, orgId), eq(markets.id, id))).for("update");
  if (!row) throw new UserError(404, "Market not found");
  if (row.version !== expectedVersion) throw new UserError(409, `Market is at version ${row.version}, not ${expectedVersion}`, { code: "STALE" });
  if (row.isPrimary) throw new UserError(409, "The primary market cannot be deleted", { code: "INVALID" });
  const used = async (table: typeof orders | typeof carts | typeof checkouts) => (await tx.select({ n: sql<number>`count(*)::int` }).from(table).where(and(eq(table.orgId, orgId), eq(table.marketId, id))))[0].n > 0;
  if ((await used(orders)) || (await used(checkouts)) || (await used(carts))) throw new UserError(409, "Orders, checkouts or carts were made in this market; disable it instead", { code: "INVALID" });
  const market = (await readMarket(tx, orgId, id))!;
  const reconcile = row.enabled ? await trackBackupRegion(tx, orgId) : null;
  await tx.delete(metafields).where(and(eq(metafields.orgId, orgId), eq(metafields.ownerType, "MARKET"), eq(metafields.ownerId, id)));
  await tx.delete(markets).where(and(eq(markets.orgId, orgId), eq(markets.id, id)));
  await reconcile?.();
  await queue(tx, orgId, "markets/delete", marketPayload(market));
  return { deletedId: gid("Market", row.legacyId), userErrors: [] };
}

// ---- fixed prices ---------------------------------------------------------------------------------------------

export type PriceInput = { variantLegacyId: string; priceMinor: number; compareAtMinor: number | null };

function amountMinor(value: unknown, currency: string, path: string): number {
  const o = object(value, path);
  if (typeof o.currencyCode === "string" && o.currencyCode.toUpperCase() !== currency) throw bad(`${path}.currencyCode`, `${path}.currencyCode must be ${currency}`, "PRICES_TO_DELETE_PRICE_LIST_CURRENCY_MISMATCH" as string);
  const raw = typeof o.amount === "number" ? String(o.amount) : o.amount;
  const digits = fractionDigits(currency);
  const m = typeof raw === "string" ? /^(\d{1,12})(?:\.(\d{1,12}))?$/.exec(raw.trim()) : null;
  if (!m) throw bad(`${path}.amount`, `${path}.amount must be an amount such as "25.00"`);
  const fraction = m[2] ?? "";
  if (fraction.length > digits && /[1-9]/.test(fraction.slice(digits))) throw bad(`${path}.amount`, `${path}.amount has more decimals than ${currency} allows`);
  const minor = Number(BigInt(m[1]) * 10n ** BigInt(digits) + BigInt(fraction.slice(0, digits).padEnd(digits, "0") || "0"));
  if (!Number.isSafeInteger(minor)) throw bad(`${path}.amount`, `${path}.amount is too large`);
  return minor;
}

/** Fixed prices as the admin API sends them (PriceListPriceInput[]); `currency` is the market's. */
export function parsePrices(value: unknown, currency: string, path = "prices"): PriceInput[] {
  if (!Array.isArray(value) || !value.length || value.length > 250) throw bad(path, `${path} must be a list of 1 to 250 prices`);
  const seen = new Set<string>();
  return value.map((entry, i) => {
    const o = object(entry, `${path}[${i}]`);
    const g = typeof o.variantId === "string" ? parseGid(o.variantId) : null;
    if (g?.type !== "ProductVariant") throw bad(`${path}[${i}].variantId`, "variantId must be a ProductVariant id", "VARIANT_NOT_FOUND");
    if (seen.has(g.id)) throw bad(`${path}[${i}].variantId`, "a variant is priced once per request", "TAKEN");
    seen.add(g.id);
    return {
      variantLegacyId: g.id, priceMinor: amountMinor(o.price, currency, `${path}[${i}].price`),
      compareAtMinor: o.compareAtPrice == null ? null : amountMinor(o.compareAtPrice, currency, `${path}[${i}].compareAtPrice`),
    };
  });
}

export function parseVariantIds(value: unknown, path = "variantIds"): string[] {
  if (!Array.isArray(value) || !value.length || value.length > 250) throw bad(path, `${path} must be a list of 1 to 250 ProductVariant ids`);
  return value.map((v, i) => {
    const g = typeof v === "string" ? parseGid(v) : null;
    if (g?.type !== "ProductVariant") throw bad(`${path}[${i}]`, "must be a ProductVariant id", "VARIANT_NOT_FOUND");
    return g.id;
  });
}

/** One Shopify update can replace some prices and restore others to market pricing. */
export function parsePriceUpdate(input: Input, currency: string) {
  const prices = Array.isArray(input.pricesToAdd) && !input.pricesToAdd.length
    ? [] : parsePrices(input.pricesToAdd, currency, "pricesToAdd");
  const variantIds = Array.isArray(input.variantIdsToDelete) && !input.variantIdsToDelete.length
    ? [] : parseVariantIds(input.variantIdsToDelete, "variantIdsToDelete");
  if (!prices.length && !variantIds.length) throw bad("pricesToAdd", "Supply a price to add or a variant to remove.", "BLANK");
  const targets = new Set(prices.map(p => p.variantLegacyId));
  for (const [i, id] of variantIds.entries()) {
    if (targets.has(id)) throw bad(`variantIdsToDelete[${i}]`, "A variant can appear only once in an update.");
    targets.add(id);
  }
  return { prices, variantIds };
}

type PriceChange =
  | { prices: PriceInput[]; currency: string; variantIds: string[] }
  | { variantIds: string[] };
type PriceVersion = { expectedVersion: number };

async function lockPriceMarket(tx: Tx, orgId: string, marketId: string, version?: PriceVersion) {
  const [market] = await tx.select().from(markets).where(and(eq(markets.orgId, orgId), eq(markets.id, marketId))).for("update");
  if (!market) throw new UserError(404, "Market not found");
  if (version && market.version !== version.expectedVersion) {
    throw new UserError(409, "The price list changed. Request this update again.", { field: "priceListId" });
  }
  return market;
}

async function changeMarketPrices(tx: Tx, orgId: string, marketId: string, change: PriceChange, version?: PriceVersion) {
  const market = await lockPriceMarket(tx, orgId, marketId, version);
  const currency = market.currency.trim();
  const requireFixed = "prices" in change || !!version;
  if ("prices" in change && currency !== change.currency) {
    throw new UserError(409, `The market now sells in ${currency}, not ${change.currency}; send the prices again`, { field: ["prices"], code: "CURRENCY_CHANGED" });
  }
  if (market.isPrimary && requireFixed) throw new UserError(400, "The primary market sells at the shop's prices; change the variants", { code: "INVALID" });

  const prices = "prices" in change ? change.prices : [];
  const targets = [...prices.map(p => p.variantLegacyId), ...change.variantIds];
  const found = await tx.select({ id: variants.id, legacyId: variants.legacyId }).from(variants)
    .where(and(eq(variants.orgId, orgId), inArray(variants.legacyId, targets.map(BigInt))));
  const byLegacy = new Map(found.map(v => [String(v.legacyId), v.id]));
  const missing = prices.findIndex(p => !byLegacy.has(p.variantLegacyId));
  if (missing >= 0) throw new UserError(404, "A variant was not found", { field: field(`prices[${missing}].variantId`), code: "VARIANT_NOT_FOUND" });

  const ids = change.variantIds.flatMap(id => byLegacy.get(String(BigInt(id))) ?? []);
  const removed = ids.length
    ? await tx.delete(marketPrices).where(and(eq(marketPrices.orgId, orgId), eq(marketPrices.marketId, marketId), inArray(marketPrices.variantId, ids))).returning({ id: marketPrices.variantId })
    : [];
  // The transaction rolls back the whole batch if a requested variant had no fixed price.
  if (requireFixed && removed.length !== change.variantIds.length) {
    const deleted = new Set(removed.map(row => row.id));
    for (const [i, legacyId] of change.variantIds.entries()) {
      const id = byLegacy.get(legacyId);
      if (!id) throw bad(`variantIds[${i}]`, "A variant was not found", "VARIANT_NOT_FOUND");
      if (!deleted.delete(id)) throw bad(`variantIds[${i}]`, "This variant has no fixed price.", "PRICE_NOT_FIXED");
    }
  }

  const now = new Date();
  if (prices.length) {
    await tx.insert(marketPrices).values(prices.map(p => ({
      orgId, marketId, variantId: byLegacy.get(p.variantLegacyId)!, priceMinor: BigInt(p.priceMinor),
      compareAtMinor: p.compareAtMinor === null ? null : BigInt(p.compareAtMinor), updatedAt: now,
    }))).onConflictDoUpdate({
      target: [marketPrices.orgId, marketPrices.marketId, marketPrices.variantId],
      set: { priceMinor: sql`excluded.price_minor`, compareAtMinor: sql`excluded.compare_at_minor`, updatedAt: now },
    });
  }
  await pricesChanged(tx, orgId, marketId, now);
  return removed.length;
}

async function pricesChanged(tx: Tx, orgId: string, marketId: string, now: Date) {
  await tx.update(markets).set({ updatedAt: now, version: sql`${markets.version} + 1` }).where(and(eq(markets.orgId, orgId), eq(markets.id, marketId)));
  await queue(tx, orgId, "markets/update", marketPayload((await readMarket(tx, orgId, marketId))!));
}

export async function setMarketPrices(tx: Tx, orgId: string, marketId: string, prices: PriceInput[], currency: string, options?: PriceVersion & { variantIds?: string[] }) {
  const variantIds = options?.variantIds;
  await changeMarketPrices(tx, orgId, marketId, { prices, currency, variantIds: variantIds ?? [] }, options);
  return {
    prices: prices.map(p => ({
      variantId: gid("ProductVariant", p.variantLegacyId),
      price: { amount: decimal(p.priceMinor, currency), currencyCode: currency },
      compareAtPrice: p.compareAtMinor === null ? null : { amount: decimal(p.compareAtMinor, currency), currencyCode: currency },
    })),
    ...(variantIds ? { deletedFixedPriceVariantIds: variantIds.map(id => gid("ProductVariant", id)) } : {}),
    userErrors: [],
  };
}

export async function removeMarketPrices(tx: Tx, orgId: string, marketId: string, variantIds: string[], version?: PriceVersion) {
  const removedCount = await changeMarketPrices(tx, orgId, marketId, { variantIds }, version);
  return {
    removedCount,
    ...(version ? { deletedFixedPriceVariantIds: variantIds.map(id => gid("ProductVariant", id)) } : {}),
    userErrors: [],
  };
}

export async function planProductPrices(db: Queryable, orgId: string, body: Input, currency: string, lock = false) {
  const { pricesToAdd, pricesToDeleteByProductIds } = body;
  if (!Array.isArray(pricesToAdd) || pricesToAdd.length > 250) throw bad("pricesToAdd", "Supply at most 250 products.");
  if (!Array.isArray(pricesToDeleteByProductIds) || pricesToDeleteByProductIds.length > 250) throw bad("pricesToDeleteByProductIds", "Supply at most 250 products.");
  if (!pricesToAdd.length && !pricesToDeleteByProductIds.length) {
    throw bad("pricesToAdd", "Specify a product to price or remove.", "NO_UPDATE_OPERATIONS_SPECIFIED");
  }
  const add = pricesToAdd.map((entry, i) => {
    const path = `pricesToAdd[${i}]`;
    const price = object(entry, path);
    return {
      id: uuid(price.productId, `${path}.productId`),
      price: amountMinor(price.price, currency, `${path}.price`),
      compare: price.compareAtPrice == null ? null : amountMinor(price.compareAtPrice, currency, `${path}.compareAtPrice`),
    };
  });
  const remove = pricesToDeleteByProductIds.map((id, i) => uuid(id, `pricesToDeleteByProductIds[${i}]`));
  const ids = add.map(row => row.id).concat(remove);
  const seen = new Set<string>();
  for (const [i, id] of ids.entries()) {
    if (seen.has(id)) {
      const path = i < add.length ? `pricesToAdd[${i}].productId` : `pricesToDeleteByProductIds[${i - add.length}]`;
      if (i >= add.length && add.some(row => row.id === id)) throw bad(path, "Cannot add and remove the same product.", "ID_MUST_BE_MUTUALLY_EXCLUSIVE");
      throw bad(path, "Supply each product only once.", "DUPLICATE_ID_IN_INPUT");
    }
    seen.add(id);
  }

  // The product lock excludes new variants through their foreign key. Lock existing variants
  // in ID order before checking that approval still covers the exact same set.
  if (lock) {
    const rows = await db.select({ id: products.id }).from(products)
      .where(and(eq(products.orgId, orgId), inArray(products.id, ids))).orderBy(products.id).for("update");
    if (rows.length !== ids.length) throw bad("priceListId", "A product no longer exists.", "PRODUCT_DOES_NOT_EXIST");
  }
  const query = db.select({ id: variants.id, productId: variants.productId }).from(variants)
    .where(and(eq(variants.orgId, orgId), inArray(variants.productId, ids))).orderBy(variants.id);
  const members = await (lock ? query.for("no key update") : query);
  // A combined listing may only display other products' variants. An edit to
  // its own prices must neither cascade into child products nor claim a write.
  const owners = new Set(members.map(row => row.productId));
  const empty = add.findIndex(row => !owners.has(row.id));
  if (empty >= 0) throw bad(`pricesToAdd[${empty}].productId`, "Specify a product with its own variants.");
  const priced = new Set(add.map(row => row.id));
  const count = members.reduce((n, row) => n + Number(priced.has(row.productId)), 0);
  if (count > 10_000) throw bad("pricesToAdd", "At most 10,000 variant prices can be added.", "PRICE_LIMIT_EXCEEDED");
  return { add, remove, variantDigest: paramsDigest({ members }) };
}

export async function setProductPrices(tx: Tx, orgId: string, marketId: string, body: Input, currency: string, expectedVersion: number, variantDigest: string) {
  const market = await lockPriceMarket(tx, orgId, marketId, { expectedVersion });
  if (market.isPrimary) throw bad("priceListId", "Price list not found.", "PRICE_LIST_DOES_NOT_EXIST");
  if (market.currency.trim() !== currency) throw bad("pricesToAdd", "The price list currency changed.", "PRICES_TO_ADD_CURRENCY_MISMATCH");
  const change = await planProductPrices(tx, orgId, body, currency, true);
  if (variantDigest !== change.variantDigest) throw new UserError(409, "Product variants changed. Request this update again.");
  if (change.remove.length) {
    // A recently imported catalog may still have single-row estimates. Form the
    // target IDs once so a nested loop cannot rescan all variants for every price.
    const targets = tx.select({ id: variants.id }).from(variants)
      .where(and(eq(variants.orgId, orgId), inArray(variants.productId, change.remove)));
    await tx.delete(marketPrices).where(and(
      eq(marketPrices.orgId, orgId), eq(marketPrices.marketId, marketId),
      sql`${marketPrices.variantId} = any(array(${targets}))`,
    ));
  }
  const now = new Date();
  if (change.add.length) {
    await tx.execute(sql`
      insert into ${marketPrices} (org_id, market_id, variant_id, price_minor, compare_at_minor, updated_at)
      select v.org_id, ${marketId}, v.id, p.price, p.compare, ${now.toISOString()}
      from ${variants} v
      join jsonb_to_recordset(${JSON.stringify(change.add)}::jsonb) as p(id uuid, price bigint, compare bigint) on p.id = v.product_id
      where v.org_id = ${orgId}
      on conflict (org_id, market_id, variant_id) do update
      set price_minor = excluded.price_minor, compare_at_minor = excluded.compare_at_minor, updated_at = excluded.updated_at`);
  }
  await pricesChanged(tx, orgId, marketId, now);
  return { added: change.add.map(row => row.id), removed: change.remove, userErrors: [] };
}

// ---- exchange rates ---------------------------------------------------------------------------------------------

export async function setExchangeRate(tx: Tx, orgId: string, quote: string, rate: string, source: string) {
  const shop = await shopCurrencyOf(tx, orgId);
  if (quote === shop) throw new UserError(400, "A currency has no rate to itself", { field: ["quoteCurrency"] });
  const row = await storeRate(tx, orgId, shop, quote, rate, source);
  if (!row) throw new WriteError(409, "A rate for this pair was stored at this very moment; send it again");
  return { exchangeRate: { baseCurrency: shop, quoteCurrency: quote, rate: formatRate(parseRate(rate)), source, fetchedAt: row.fetchedAt.toISOString() }, userErrors: [] };
}
