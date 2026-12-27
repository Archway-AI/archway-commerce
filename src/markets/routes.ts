// Admin routes of markets, under /admin/v1/orgs/:orgId. Every write is a governed action (src/governance/actions.ts) planned here: the route checks
// the body with the same parsers the executor uses, then asks. Inputs follow Shopify's MarketCreateInput / MarketUpdateInput, PriceListPriceInput;
// refusals carry Shopify's userErrors shape.
import type { Hono } from "hono";
import { and, desc, eq, sql } from "drizzle-orm";
import type { AdminKit } from "../admin/kit.ts";
import { UserError } from "../admin/input.ts";
import { optionalPageArgs, pageArgs, pageOf } from "../admin/paging.ts";
import { exchangeRates, marketPrices, shops } from "../db/schema.ts";
import { currencyOf, parseExchangeRate, parseMarketInput, parsePrices, parseVariantIds, presentMarket } from "./admin.ts";
import { parseMarketCatalogInput, readMarketCatalog, readMarketFixedPrices } from "./catalog.ts";
import { effectiveBackup, planBackupRegion } from "./backup.ts";
import { currentRate, readMarket, readMarkets } from "./store.ts";

export function registerMarketRoutes(app: Hono, kit: AdminKit): void {
  const { db, org, write, read, id, version } = kit;

  app.get(`${org}/backup-region`, read(async (db, orgId) => {
    const [shop] = await db.select({ country: shops.country, version: shops.backupRegionVersion }).from(shops).where(eq(shops.orgId, orgId));
    return { countryCode: effectiveBackup(await readMarkets(db, orgId), shop.country.trim()), version: shop.version };
  }));
  app.put(`${org}/backup-region`, write("cm.market.backup_region_update", (orgId, body, c) =>
    planBackupRegion(db, orgId, body.countryCode, version(c, body))));

  app.post(`${org}/markets`, write("cm.market.create", async (_orgId, body) => {
    parseMarketInput(body, true);
    return { body };
  }));

  app.patch(`${org}/markets/:marketId`, write("cm.market.update", async (_orgId, body, c) => {
    if (!Object.keys(parseMarketInput(body, false)).length) throw new UserError(400, "Send a field to change");
    return { id: id(c, "marketId"), expectedVersion: version(c, body), body };
  }));

  app.delete(`${org}/markets/:marketId`, write("cm.market.delete", async (_orgId, body, c) => ({ id: id(c, "marketId"), expectedVersion: version(c, body) })));

  // Fixed prices (Shopify's priceListFixedPricesAdd): a body of PriceListPriceInput, priced in the market's own currency.
  app.put(`${org}/markets/:marketId/prices`, write("cm.market.set_prices", async (orgId, body, c) => {
    const market = await readMarket(db, orgId, id(c, "marketId"));
    if (!market) throw new UserError(404, "Market not found");
    parsePrices(body.prices, market.currency);
    return { id: market.id, currency: market.currency, body };
  }));
  app.post(`${org}/markets/:marketId/prices/delete`, write("cm.market.remove_prices", async (_orgId, body, c) => {
    parseVariantIds(body.variantIds);
    return { id: id(c, "marketId"), body };
  }));
  app.get(`${org}/markets/:marketId/prices`, read((db, orgId, c) => readMarketFixedPrices(db, orgId, id(c, "marketId"))));
  app.get(`${org}/markets/:marketId/catalog`, read((db, orgId, c) => readMarketCatalog(db, orgId, id(c, "marketId"))));
  app.put(`${org}/markets/:marketId/catalog`, write("cm.market.set_catalog", async (_orgId, body, c) => {
    parseMarketCatalogInput(body);
    return { id: id(c, "marketId"), body };
  }));

  app.put(`${org}/exchange-rates`, write("cm.exchange_rate.set", async (_orgId, body) => {
    currencyOf(body.quoteCurrency, "quoteCurrency");
    parseExchangeRate({ rate: body.rate, source: body.source }, "exchangeRate");
    return { body };
  }));
  app.post(`${org}/exchange-rates/refresh`, write("cm.exchange_rate.refresh", async () => ({})));

  app.get(`${org}/markets`, read(async (db, orgId, c) => {
    const page = optionalPageArgs(c);
    const markets = await readMarkets(db, orgId, page);
    if (!page) return { markets: markets.map(presentMarket) };
    const { items, pageInfo } = pageOf(markets, page.limit);
    return { markets: items.map(presentMarket), pageInfo };
  }));
  app.get(`${org}/markets/:marketId`, read(async (_db, orgId, c) => {
    const market = await readMarket(db, orgId, id(c, "marketId"));
    if (!market) throw new UserError(404, "Market not found");
    const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(marketPrices).where(and(eq(marketPrices.orgId, orgId), eq(marketPrices.marketId, market.id)));
    const rate = shop && shop.currency.trim() !== market.currency ? await currentRate(db, orgId, shop.currency.trim(), market.currency) : null;
    return { market: presentMarket(market), fixedPriceCount: n, exchangeRate: rate && { baseCurrency: shop!.currency.trim(), quoteCurrency: market.currency, rate: rate.rate, source: rate.source, fetchedAt: rate.fetchedAt.toISOString() } };
  }));
  app.get(`${org}/exchange-rates`, read(async (_db, orgId, c) => {
    const { limit } = pageArgs(c, 100);
    const quote = c.req.query("quoteCurrency");
    const rows = await db.select().from(exchangeRates)
      .where(and(eq(exchangeRates.orgId, orgId), quote ? eq(exchangeRates.quoteCurrency, quote.toUpperCase()) : undefined))
      .orderBy(desc(exchangeRates.fetchedAt)).limit(limit);
    return { exchangeRates: rows.map((r) => ({ id: r.id, baseCurrency: r.baseCurrency.trim(), quoteCurrency: r.quoteCurrency.trim(), rate: r.rate, source: r.source, fetchedAt: r.fetchedAt.toISOString() })) };
  }));
}
