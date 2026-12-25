import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { UserError, object, uuid } from "../admin/input.ts";
import type { Queryable, Tx } from "../db/client.ts";
import { marketCatalogExclusions, marketPrices, markets, outbox, products, shops, variants } from "../db/schema.ts";
import { gid } from "../format.ts";
import { randomUUIDv7 } from "node:crypto";
import { presentMarket } from "./admin.ts";
import { readMarket } from "./store.ts";

const MAX_CATALOG_IDS = 250;

export type MarketCatalogInput = {
  includeProductIds: string[];
  excludeProductIds: string[];
};

function parseUuidList(raw: unknown, field: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_CATALOG_IDS) {
    throw new UserError(400, `${field} must be a list of at most ${MAX_CATALOG_IDS} product IDs`, { field: [field] });
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const [i, item] of raw.entries()) {
    const parsed = uuid(item, `${field}[${i}]`);
    if (!seen.has(parsed)) {
      seen.add(parsed);
      out.push(parsed);
    }
  }
  return out;
}

export function parseMarketCatalogInput(raw: unknown): MarketCatalogInput {
  const body = object(raw, "body");
  const includeProductIds = parseUuidList(body.includeProductIds, "includeProductIds");
  const excludeProductIds = parseUuidList(body.excludeProductIds, "excludeProductIds");
  if (includeProductIds.length === 0 && excludeProductIds.length === 0) {
    throw new UserError(400, "Provide includeProductIds or excludeProductIds", { field: ["excludeProductIds"] });
  }
  if (includeProductIds.length + excludeProductIds.length > MAX_CATALOG_IDS) {
    throw new UserError(400, `Update at most ${MAX_CATALOG_IDS} products per request`);
  }
  const incSet = new Set(includeProductIds);
  for (const id of excludeProductIds) {
    if (incSet.has(id)) {
      throw new UserError(400, "A product cannot be both included and excluded in the same request");
    }
  }
  return { includeProductIds, excludeProductIds };
}

export async function readMarketCatalog(db: Queryable, orgId: string, marketId: string) {
  const market = await readMarket(db, orgId, marketId);
  if (!market) throw new UserError(404, "Market not found");
  const excludedRows = await db
    .select({
      productId: marketCatalogExclusions.productId,
      title: products.title,
      handle: products.handle,
      status: products.status,
    })
    .from(marketCatalogExclusions)
    .innerJoin(products, and(eq(products.orgId, marketCatalogExclusions.orgId), eq(products.id, marketCatalogExclusions.productId)))
    .where(and(eq(marketCatalogExclusions.orgId, orgId), eq(marketCatalogExclusions.marketId, marketId)))
    .orderBy(asc(products.title));
  const [{ total }] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(products)
    .where(eq(products.orgId, orgId));
  const excludedCount = excludedRows.length;
  return {
    marketId,
    excludedProductIds: excludedRows.map((r) => r.productId),
    excludedProducts: excludedRows,
    includedCount: Math.max(0, total - excludedCount),
    excludedCount,
  };
}

export async function readMarketFixedPrices(db: Queryable, orgId: string, marketId: string) {
  const market = await readMarket(db, orgId, marketId);
  if (!market) throw new UserError(404, "Market not found");
  const [shop] = await db.select({ currency: shops.currency }).from(shops).where(eq(shops.orgId, orgId));
  const shopCurrency = shop?.currency.trim() ?? market.currency;
  const rows = await db
    .select({
      variantId: variants.id,
      variantLegacyId: variants.legacyId,
      productId: products.id,
      productTitle: products.title,
      variantTitle: variants.title,
      sku: variants.sku,
      shopPriceMinor: variants.priceMinor,
      priceMinor: marketPrices.priceMinor,
      compareAtMinor: marketPrices.compareAtMinor,
    })
    .from(marketPrices)
    .innerJoin(variants, and(eq(variants.orgId, marketPrices.orgId), eq(variants.id, marketPrices.variantId)))
    .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
    .where(and(eq(marketPrices.orgId, orgId), eq(marketPrices.marketId, marketId)))
    .orderBy(asc(products.title), asc(variants.title));
  return {
    marketId,
    currency: market.currency,
    shopCurrency,
    prices: rows.map((r) => ({
      variantId: r.variantId,
      variantGid: gid("ProductVariant", r.variantLegacyId),
      productId: r.productId,
      productTitle: r.productTitle,
      variantTitle: r.variantTitle,
      sku: r.sku,
      shopPriceMinor: r.shopPriceMinor.toString(),
      priceMinor: r.priceMinor.toString(),
      compareAtMinor: r.compareAtMinor === null ? null : r.compareAtMinor.toString(),
    })),
  };
}

export async function setMarketCatalog(tx: Tx, orgId: string, marketId: string, input: MarketCatalogInput) {
  const [market] = await tx.select().from(markets).where(and(eq(markets.orgId, orgId), eq(markets.id, marketId))).for("update");
  if (!market) throw new UserError(404, "Market not found");
  const allIds = [...input.includeProductIds, ...input.excludeProductIds];
  const found = await tx.select({ id: products.id }).from(products).where(and(eq(products.orgId, orgId), inArray(products.id, allIds)));
  const foundSet = new Set(found.map((r) => r.id));
  const missing = allIds.find((id) => !foundSet.has(id));
  if (missing) throw new UserError(404, `Product ${missing} was not found`, { code: "NOT_FOUND" });

  const now = new Date();
  if (input.excludeProductIds.length > 0) {
    await tx
      .insert(marketCatalogExclusions)
      .values(input.excludeProductIds.map((productId) => ({ orgId, marketId, productId, createdAt: now })))
      .onConflictDoNothing();
  }
  if (input.includeProductIds.length > 0) {
    await tx
      .delete(marketCatalogExclusions)
      .where(and(
        eq(marketCatalogExclusions.orgId, orgId),
        eq(marketCatalogExclusions.marketId, marketId),
        inArray(marketCatalogExclusions.productId, input.includeProductIds),
      ));
  }
  await tx.update(markets).set({ updatedAt: now, version: sql`${markets.version} + 1` }).where(and(eq(markets.orgId, orgId), eq(markets.id, marketId)));
  const updated = (await readMarket(tx, orgId, marketId))!;
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "markets/update", payload: presentMarket(updated) });
  const catalog = await readMarketCatalog(tx, orgId, marketId);
  return { ...catalog, userErrors: [] };
}
