// Reading markets: which market a country is in, what rate a pair has, and what a market charges for a variant.
// `Presentment` is the one object the cart, the checkout and the Storefront API take their prices from: the shop's own prices go in,
// the market's prices come out. A shop with no market, or a shopper in the primary market, has no `Presentment` (null) and nothing changes.
import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { allColumns, packRow, unpackRow } from "../db/packed-rows.ts";
import { prepared } from "../db/prepared.ts";
import type { Queryable } from "../db/client.ts";
import { exchangeRates, marketCatalogExclusions, marketCountries, marketPrices, markets, shops } from "../db/schema.ts";
import { convertMinor, exponentsOf, formatRate, marketUnitPrice, parseRate } from "./convert.ts";
import type { Rounding } from "./convert.ts";

export type Market = {
  id: string;
  legacyId: bigint;
  handle: string;
  name: string;
  isPrimary: boolean;
  enabled: boolean;
  currency: string;
  languages: string[];
  defaultLanguage: string;
  priceAdjustmentBp: number;
  rounding: Rounding;
  taxInclusive: boolean;
  countries: string[];
  backupCountry?: string;
  version: number;
};

export type Rate = { rate: string; source: string; fetchedAt: Date };

/** A fixed price a merchant set for one variant in one market. */
export type FixedPrice = { priceMinor: bigint; compareAtMinor: bigint | null };

export type Presentment = Readonly<{
  marketId: string;
  currency: string;
  shopCurrency: string;
  /** Scaled by 10^10 (see convert.ts): units of `currency` per unit of `shopCurrency`. */
  rate: bigint;
  rateText: string;
  rateSource: string | null;
  rateFetchedAt: Date | null;
  adjustmentBp: number;
  rounding: Rounding;
  taxInclusive: boolean;
  /** By variant id. Only the variants the caller asked about. */
  fixed: ReadonlyMap<string, FixedPrice>;
}>;

type MarketRow = typeof markets.$inferSelect;
export const toMarket = (row: MarketRow, countries: string[], backup?: string): Market => ({
  id: row.id, legacyId: row.legacyId, handle: row.handle, name: row.name, isPrimary: row.isPrimary, enabled: row.enabled, currency: row.currency.trim(),
  languages: row.languages, defaultLanguage: row.defaultLanguage, priceAdjustmentBp: row.priceAdjustmentBp, rounding: row.rounding, taxInclusive: row.taxInclusive,
  countries, version: row.version,
  ...(backup && countries.includes(backup) && { backupCountry: backup }),
});

const sortMarkets = (list: Market[]) =>
  list.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

const marketFields = allColumns(markets);
const marketCountriesSql = sql`coalesce((select array_agg(trim(c.country) order by c.country)
  from base.cm__market_countries c where c.org_id = ${markets.orgId} and c.market_id = ${markets.id}), '{}'::text[])`;

/** Full market list for a prepared read whose first parameter is the shop. */
const backupCountry = (org: SQL) => sql<string>`(select trim(coalesce(backup_region, country)) from base.cm__shops where org_id = ${org})`;
export type PackedMarkets = { fields: (string | null)[]; countries: string[]; backup: string }[];
export const packedMarkets = sql`(select coalesce(json_agg(json_build_object(
  'fields', ${packRow(marketFields)}, 'countries', ${marketCountriesSql}, 'backup', ${backupCountry(sql`$1`)})), '[]')
  from ${markets} where ${markets.orgId} = $1)`;
export function unpackMarkets(list: PackedMarkets) {
  return sortMarkets(list.map(({ fields, countries, backup }) => toMarket(unpackRow(marketFields, fields), countries, backup)));
}

const RATE_FIELDS = { rate: exchangeRates.rate, source: exchangeRates.source, fetchedAt: exchangeRates.fetchedAt };
/** Each market currency's newest rate from the shop currency (null when none is stored), for a prepared read whose first parameter is the shop. */
export type PackedRates = { quote: string; rate: (string | null)[] | null }[];
/** `shopCurrency` is the shop's char(3) column in the enclosing statement, compared as stored so the rates' (org, base, quote, fetched_at) key serves it. */
export const packedRates = (shopCurrency: SQL) => sql`(select coalesce(json_agg(json_build_object('quote', trim(q.currency), 'rate',
    (select ${packRow(RATE_FIELDS)} from ${exchangeRates} where ${exchangeRates.orgId} = $1 and ${exchangeRates.baseCurrency} = ${shopCurrency}
      and ${exchangeRates.quoteCurrency} = q.currency order by ${exchangeRates.fetchedAt} desc limit 1))), '[]')
  from (select distinct m.currency from base.cm__markets m where m.org_id = $1) q)`;
/** The rates packedRates read, as currentRate answers each pair as of now: a memo that loadPresentment reads instead of the table. */
export function rateMemo(shopCurrency: string, list: PackedRates): RateMemo {
  return new Map(list.map(({ quote, rate }) => {
    const row = rate && unpackRow(RATE_FIELDS, rate);
    return [`${shopCurrency}/${quote}`, row ? { rate: row.rate, source: row.source, fetchedAt: row.fetchedAt } : null];
  }));
}

/** The shop's currency (trimmed), its markets (unpackMarkets) and their rates (rateMemo), in one statement. No row when the shop does not exist. */
export const shopMarkets = prepared<[orgId: string], { country: string; currency: string; markets: PackedMarkets; rates: PackedRates }>("shop_markets", sql`
  select trim(s.country) as country, trim(s.currency) as currency, ${packedMarkets} as markets, ${packedRates(sql`s.currency`)} as rates from base.cm__shops s where s.org_id = $1`);

/** Full lists use the primary market first. Cursor pages use the shop's (org_id, id) index. */
export async function readMarkets(q: Queryable, orgId: string, page?: { limit: number; after: string | undefined }): Promise<Market[]> {
  // One statement: the storefront asks for the markets on every request, so the countries come with them.
  const query = q.select({
    row: markets,
    countries: sql<string[]>`${marketCountriesSql}`,
    backup: backupCountry(sql`${orgId}`),
  }).from(markets).where(and(eq(markets.orgId, orgId), page?.after ? gt(markets.id, page.after) : undefined));
  const rows = page ? await query.orderBy(asc(markets.id)).limit(page.limit + 1) : await query;
  const result = rows.map((r) => toMarket(r.row, r.countries, r.backup));
  return page ? result : sortMarkets(result);
}

/** `loaded`: the shop's markets as this request already read them (readMarkets, unpackMarkets); none is read again. */
export async function readMarket(q: Queryable, orgId: string, id: string, loaded?: Market[]): Promise<Market | null> {
  return (loaded ?? await readMarkets(q, orgId)).find((m) => m.id === id) ?? null;
}

/**
 * The shopper's browsing market. The backup can supply prices without making a country eligible for checkout.
 * Null means the shop's own prices and currency.
 */
export async function marketOfCountry(q: Queryable, orgId: string, country: string | null | undefined, loaded?: Market[]): Promise<Market | null> {
  const enabled = (loaded ?? await readMarkets(q, orgId)).filter(m => m.enabled);
  return assignedMarket(enabled, country) ?? fallbackMarket(enabled);
}

export function fallbackMarket(enabled: Market[]) {
  // Name changes must never move an implicit backup to a different country.
  const chosen = enabled.find(m => m.backupCountry) ?? enabled.find(m => m.isPrimary && m.countries.length);
  if (chosen) return chosen;
  let oldest: Market | null = null;
  for (const market of enabled) {
    if (market.countries.length && (!oldest || market.legacyId < oldest.legacyId)) oldest = market;
  }
  return oldest;
}

export function assignedMarket(enabled: Market[], country: string | null | undefined) {
  const code = country?.trim().toUpperCase();
  return code ? enabled.find(m => m.countries.includes(code)) : undefined;
}

export function unmatchedCountry(list: Market[], country: string | null | undefined) {
  const enabled = list.filter(m => m.enabled);
  if (enabled.some(m => m.countries.length)) return !assignedMarket(enabled, country);
  // A first draft market cannot make the shop stop selling at home.
  const inactive = assignedMarket(list, country);
  return !!inactive && inactive.backupCountry !== country?.trim().toUpperCase();
}

/** The countries market `marketId` lists. */
export async function countriesOfMarket(q: Queryable, orgId: string, marketId: string, loaded?: Market[]): Promise<string[]> {
  return (loaded ?? await readMarkets(q, orgId)).find((m) => m.id === marketId)?.countries ?? [];
}

/** A backup country changes browsing prices only. Stores without assignments keep their shipping configuration. */
export async function countriesInMarket(q: Queryable, orgId: string, marketId: string | null, countries: string[], loaded?: Market[]): Promise<string[]> {
  const list = loaded ?? await readMarkets(q, orgId);
  const enabled = list.filter(m => m.enabled);
  if (!marketId && !enabled.some(m => m.countries.length)) {
    return countries.filter(country => !unmatchedCountry(list, country));
  }
  return countries.filter(country => assignedMarket(enabled, country)?.id === marketId);
}

/**
 * Puts a cart in the market that serves its country now: its currency becomes the market's, and it keeps the market's id. The country is the one the
 * order ships to when the cart has a delivery address, else the buyer's: prices, currency and
 * the shipping zone then all come from one country. A country in no
 * market sees the backup market's prices. A market whose rate has not been stored yet cannot price, so the cart
 * then stays in the shop's currency instead of showing amounts it cannot back. A market that has been disabled serves no one, so a cart made
 * in it moves to the market that serves the country now. Changes the object it is given; returns whether the cart moved.
 */
export async function applyCartMarket(q: Queryable, orgId: string, cart: { buyerCountry: string | null; deliveryAddress?: { countryCode: string } | null; currency: string; marketId: string | null }, shopCurrency?: string, loaded?: Market[], rates?: RateMemo): Promise<boolean> {
  const shop = shopCurrency ?? (await q.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId)))[0]?.currency.trim();
  if (!shop) return false;
  const market = await marketOfCountry(q, orgId, cart.deliveryAddress?.countryCode || cart.buyerCountry, loaded);
  const presentment = await loadPresentment(q, orgId, market, shop, [], undefined, rates);
  const currency = presentment?.currency ?? shop;
  const marketId = presentment || market?.isPrimary ? market!.id : null;
  // A cart in no market that no market claims has nothing to move to; its currency is left as it is for the checkout's own guard to judge.
  if (cart.marketId === null && marketId === null) return false;
  const moved = cart.currency !== currency || cart.marketId !== marketId;
  cart.currency = currency;
  cart.marketId = marketId;
  return moved;
}

/**
 * The newest rates one transaction has read, by pair, so a cart write or a checkout start reads each pair once: the cart's market is chosen on it and
 * the same rate prices the cart. Make one per transaction (`new Map()`); only reads as of now (no `at`) are kept.
 */
export type RateMemo = Map<string, Rate | null>;

/** The newest rate of a pair as of `at` (now when omitted), or null. A pair of one currency is not stored: it is 1. */
export async function currentRate(q: Queryable, orgId: string, base: string, quote: string, at?: Date): Promise<Rate | null> {
  const [row] = await q.select().from(exchangeRates)
    .where(and(eq(exchangeRates.orgId, orgId), eq(exchangeRates.baseCurrency, base), eq(exchangeRates.quoteCurrency, quote), at ? sql`${exchangeRates.fetchedAt} <= ${at}` : undefined))
    .orderBy(desc(exchangeRates.fetchedAt)).limit(1);
  return row ? { rate: row.rate, source: row.source, fetchedAt: row.fetchedAt } : null;
}

/** The currencies that have a stored rate from the shop currency: the ones a market can price in. */
export async function ratedCurrencies(q: Queryable, orgId: string, shopCurrency: string): Promise<Set<string>> {
  const rows = await q.selectDistinct({ quote: exchangeRates.quoteCurrency }).from(exchangeRates)
    .where(and(eq(exchangeRates.orgId, orgId), eq(exchangeRates.baseCurrency, shopCurrency)));
  return new Set(rows.map((r) => r.quote.trim()));
}

/** Fixed prices of `variantIds` in a market, as a map. */
export async function readFixedPrices(q: Queryable, orgId: string, marketId: string, variantIds: readonly string[]): Promise<Map<string, FixedPrice>> {
  if (!variantIds.length) return new Map();
  const rows = await q.select().from(marketPrices)
    .where(and(eq(marketPrices.orgId, orgId), eq(marketPrices.marketId, marketId), sql`${marketPrices.variantId} = any(${sql.param(variantIds)}::uuid[])`));
  return new Map(rows.map((r) => [r.variantId, { priceMinor: r.priceMinor, compareAtMinor: r.compareAtMinor }]));
}

/** Product IDs explicitly excluded from a market's catalog. */
export async function readExcludedProductIds(q: Queryable, orgId: string, marketId: string): Promise<Set<string>> {
  const rows = await q
    .select({ productId: marketCatalogExclusions.productId })
    .from(marketCatalogExclusions)
    .where(and(eq(marketCatalogExclusions.orgId, orgId), eq(marketCatalogExclusions.marketId, marketId)));
  return new Set(rows.map((r) => r.productId));
}

/**
 * What a market sells at: its terms, the rate to the shop currency, and the fixed prices of `variantIds`.
 * Null when the market is the primary one, or when it needs a rate nobody has stored yet (the shopper then buys in the shop currency).
 */
export async function loadPresentment(q: Queryable, orgId: string, market: Market | null, shopCurrency: string, variantIds: readonly string[] = [], at?: Date, rates?: RateMemo): Promise<Presentment | null> {
  if (!market || market.isPrimary) return null;
  let rate: Rate | null = null;
  if (market.currency !== shopCurrency) {
    const pair = `${shopCurrency}/${market.currency}`;
    const memo = at === undefined ? rates : undefined;
    rate = memo?.has(pair) ? memo.get(pair)! : await currentRate(q, orgId, shopCurrency, market.currency, at);
    memo?.set(pair, rate);
    if (!rate) return null;
  }
  return {
    marketId: market.id, currency: market.currency, shopCurrency, rate: rate ? parseRate(rate.rate) : parseRate("1"), rateText: rate ? formatRate(parseRate(rate.rate)) : "1",
    rateSource: rate?.source ?? null, rateFetchedAt: rate?.fetchedAt ?? null, adjustmentBp: market.priceAdjustmentBp, rounding: market.rounding, taxInclusive: market.taxInclusive,
    fixed: await readFixedPrices(q, orgId, market.id, variantIds),
  };
}

// ---- turning shop amounts into presentment amounts -------------------------------------------------------------

/** The exponents of a conversion from the shop currency into the market's. */
const intoMarket = (p: Presentment) => exponentsOf(p.shopCurrency, p.currency);

/** A variant's unit price in the market: its fixed price, else the shop price converted, adjusted and put on the market's price points. */
export function unitPrice(p: Presentment, variantId: string, shopMinor: bigint): bigint {
  return p.fixed.get(variantId)?.priceMinor ?? marketUnitPrice(shopMinor, p.rate, p.adjustmentBp, p.rounding, intoMarket(p));
}

/** A variant's compare-at price in the market, or null. */
export function compareAtPrice(p: Presentment, variantId: string, shopCompareAtMinor: bigint | null): bigint | null {
  const fixed = p.fixed.get(variantId);
  if (fixed) return fixed.compareAtMinor;
  return shopCompareAtMinor === null ? null : marketUnitPrice(shopCompareAtMinor, p.rate, p.adjustmentBp, p.rounding, intoMarket(p));
}

/**
 * A scheduled sale price in the market. A variant with a fixed price takes the sale in proportion (a sale at 80% of the shop price is
 * 80% of the fixed price); any other variant takes the converted sale price.
 */
export function salePrice(p: Presentment, variantId: string, shopPriceMinor: bigint, shopSaleMinor: bigint): bigint {
  const fixed = p.fixed.get(variantId);
  if (!fixed) return marketUnitPrice(shopSaleMinor, p.rate, p.adjustmentBp, p.rounding, intoMarket(p));
  return shopPriceMinor === 0n ? fixed.priceMinor : (fixed.priceMinor * shopSaleMinor + shopPriceMinor / 2n) / shopPriceMinor;
}

/** An amount that is not a unit price (a shipping rate, a fixed discount, a threshold) converted at the rate, with no market adjustment or price points. */
export const amountIn = (p: Presentment, shopMinor: bigint): bigint => convertMinor(shopMinor, p.rate, 0, intoMarket(p));

// ---- an order edit adding a line (MQ6: lanes MKT and ORD) ----------------------------------------------------------

/** The market and rate an order was placed in, as the order row keeps them. `shopCurrency` is null for an order placed in the shop currency. */
export type OrderPricing = { orgId: string; currency: string; marketId: string | null; shopCurrency: string | null; exchangeRate: string };

/**
 * What one unit of a variant costs when an order edit adds it, in the order's currency, or null when the variant cannot be priced
 * for this order (it is in neither the order's nor the shop's currency). An order keeps the market and the exchange rate it was
 * placed with, so the added line is priced as the order's market priced it then: the market's fixed price for the variant, else
 * the shop price converted at the order's frozen rate, with the market's adjustment and price points. An order in the shop
 * currency outside any other market pays the shop price.
 */
export async function orderEditUnitPrice(q: Queryable, order: OrderPricing, variant: { id: string; priceMinor: bigint; currency: string }): Promise<bigint | null> {
  const shopCurrency = (order.shopCurrency ?? order.currency).trim();
  if (variant.currency !== shopCurrency) return null;
  const market = order.marketId ? await readMarket(q, order.orgId, order.marketId) : null;
  if (!market || market.isPrimary) {
    return order.currency === shopCurrency ? variant.priceMinor : marketUnitPrice(variant.priceMinor, parseRate(order.exchangeRate), 0, "none", exponentsOf(shopCurrency, order.currency));
  }
  // A market that has since changed currency no longer prices in the order's currency: its fixed prices do not apply.
  const fixed = market.currency === order.currency ? (await readFixedPrices(q, order.orgId, market.id, [variant.id])).get(variant.id) : undefined;
  return fixed?.priceMinor ?? marketUnitPrice(variant.priceMinor, parseRate(order.exchangeRate), market.priceAdjustmentBp, market.rounding, exponentsOf(shopCurrency, order.currency));
}
