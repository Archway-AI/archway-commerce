import { and, count, eq, inArray, sql, type SQL } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { tickBatch } from "../catalog/loaders.ts";
import { marketCountries, marketPrices, markets, products, variants } from "../db/schema.ts";
import { money } from "../format.ts";
import { presentMarket } from "../markets/admin.ts";
import { compareAtPrice, loadPresentment, readFixedPrices, unitPrice } from "../markets/store.ts";
import { countResult, type CountArgs, type SearchPageArgs } from "./connections.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { quantityPriceBreaks, quantityRule } from "./contextual-pricing.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { marketSearch, readMarketNode } from "./markets.ts";
import { paginate, paginateInSql, type PageArgs, type PageSort } from "./paging.ts";
import { loadShopRow, variantNode } from "./queries.ts";
import { idMatches, searchInSql, textMatches } from "./sql-search.ts";

type MarketRow = typeof markets.$inferSelect;
type CatalogFilter = { type?: string | null; query?: string | null };
type LinkedMarketFilter = CatalogFilter & { status?: string | null };
type PriceArgs = SearchPageArgs & { originType?: "FIXED" | "RELATIVE" | null };
type Money = ReturnType<typeof money>;
type Price = { variantId: string; price: Money; compareAtPrice: Money | null };

function invalid(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

function catalogFilter({ type, query }: CatalogFilter) {
  const search = searchInSql(query, (field, op, value, prefix) => {
    if (op !== "=" && field !== "id" && field !== "market_id") return invalid("Catalog comparisons require an ID.");
    switch (field) {
      case "id": return idMatches(markets.legacyId, markets.id, value, "MarketCatalog", op);
      case "market_id": return idMatches(markets.legacyId, markets.id, value, "Market", op);
      case "title": return textMatches(markets.name, value, prefix);
      case "status": return inArray(sql`case when ${markets.enabled} then 'ACTIVE' else 'DRAFT' end`, value.toUpperCase().split(","));
      case "app_id": case "assigned_company_location_id": case "company_id": case "company_location_id": case "managed_country_id":
        return sql`false`;
      default: return invalid(`Unsupported catalog filter: ${field}`);
    }
  }, (value, prefix) => textMatches(markets.name, value, prefix));
  return type && type !== "MARKET" ? sql`false` : search;
}

function marketSort(args: SearchPageArgs) {
  const sort: PageSort = { columns: [markets.legacyId] };
  switch (args.sortKey) {
    case "TITLE": case "NAME": sort.columns.unshift(sql`${markets.name} collate "und-x-icu"`); break;
    case "CREATED_AT": sort.columns.unshift(markets.createdAt); break;
    case "RELEVANCE": {
      const term = args.query?.trim().toLowerCase();
      if (!term) invalid("RELEVANCE requires a query.");
      sort.columns.unshift(sql`case when lower(${markets.name}) = ${term} then 0 when starts_with(lower(${markets.name}), ${term}) then 1 else 2 end`);
    }
  }
  return sort;
}

async function priceVariant(ctx: AdminGraphqlCtx, id: string) {
  const key = parseTypedGid(id, "ProductVariant");
  if (key?.kind !== "legacy") return null;
  const load = await once(ctx, "price-list:variants", async () => tickBatch(async ids => {
    const rows = await ctx.db.select({ variant: variants, product: products }).from(variants)
      .innerJoin(products, and(eq(products.orgId, variants.orgId), eq(products.id, variants.productId)))
      .where(and(eq(variants.orgId, ctx.orgId), inArray(variants.legacyId, ids.map(BigInt))));
    return new Map(rows.map(({ variant, product }) => [String(variant.legacyId), variantNode(ctx, variant, product)]));
  }));
  return load(String(key.legacyId));
}

export function priceListPriceNode(ctx: AdminGraphqlCtx, row: Price, originType: "FIXED" | "RELATIVE" = "FIXED") {
  return {
    price: row.price, compareAtPrice: row.compareAtPrice, originType, quantityPriceBreaks,
    variant: () => priceVariant(ctx, row.variantId),
  };
}

function variantSearch(query?: string | null) {
  const parent = (predicate: SQL) => sql`exists (select 1 from ${products}
    where ${products.orgId} = ${variants.orgId} and ${products.id} = ${variants.productId} and ${predicate})`;
  return searchInSql(query, (field, op, value) => {
    if (field === "id" || field === "variant_id") return idMatches(variants.legacyId, variants.id, value, "ProductVariant", op);
    if (field === "product_id") return parent(idMatches(products.legacyId, products.id, value, "Product", op));
    return invalid(`Unsupported price list filter: ${field}`);
  }, (value, prefix) => sql`(${textMatches(variants.title, value, prefix)} or ${parent(textMatches(products.title, value, prefix))})`);
}

async function prices(ctx: AdminGraphqlCtx, row: MarketRow, args: PriceArgs) {
  const currency = row.currency.trim();
  const fixed = sql`exists (select 1 from ${marketPrices} where ${marketPrices.orgId} = ${variants.orgId}
    and ${marketPrices.marketId} = ${row.id} and ${marketPrices.variantId} = ${variants.id})`;
  const pricing = args.originType === "FIXED" ? null : await once(ctx, `market:pricing:${row.id}`, async () => {
    const shop = await loadShopRow(ctx);
    if (!shop) throw new Error("Shop not found");
    return loadPresentment(ctx.db, ctx.orgId, { ...row, countries: [], currency }, shop.currency.trim());
  });
  // When an imported list has no exchange rate yet, only explicit prices are available.
  const relative = args.originType === "RELATIVE";
  const origin = pricing ? (relative ? sql`not ${fixed}` : undefined) : (relative ? sql`false` : fixed);
  const page = await paginateInSql(ctx.db, variants, `PriceListPrice:${row.id}`, eq(variants.orgId, ctx.orgId),
    and(origin, variantSearch(args.query)), { columns: [variants.legacyId] }, args, v => v);
  const overrides = relative ? null : await readFixedPrices(ctx.db, ctx.orgId, row.id, page.nodes.map(v => v.id));
  const edges = page.edges.map(({ cursor, node: v }) => {
    const override = overrides?.get(v.id);
    const values = override ?? (pricing && {
      priceMinor: unitPrice(pricing, v.id, v.priceMinor),
      compareAtMinor: compareAtPrice(pricing, v.id, v.compareAtMinor),
    });
    if (!values) throw new GraphQLError("The fixed price changed while this list was being read.");
    const node = priceListPriceNode(ctx, {
      variantId: adminGid("ProductVariant", v.legacyId), price: money(values.priceMinor, currency),
      compareAtPrice: values.compareAtMinor === null ? null : money(values.compareAtMinor, currency),
    }, override ? "FIXED" : "RELATIVE");
    return { cursor, node };
  });
  return { ...page, edges, nodes: edges.map(e => e.node) };
}

async function fixedPricesCount(ctx: AdminGraphqlCtx, marketId: string) {
  const load = await once(ctx, "price-list:counts", async () => tickBatch(async ids => {
    const rows = await ctx.db.select({ id: marketPrices.marketId, total: count() }).from(marketPrices)
      .where(and(eq(marketPrices.orgId, ctx.orgId), inArray(marketPrices.marketId, ids))).groupBy(marketPrices.marketId);
    return new Map(rows.map(row => [row.id, row.total]));
  }));
  return (await load(marketId)) ?? 0;
}

function priceListNode(ctx: AdminGraphqlCtx, row: MarketRow) {
  const currency = row.currency.trim();
  return {
    __typename: "PriceList", id: adminGid("PriceList", row.legacyId), name: row.name, currency, createdAt: row.createdAt.toISOString(),
    catalog: (): unknown => catalogNode(ctx, row),
    parent: { adjustment: presentMarket({ ...row, countries: [] }).priceAdjustment, settings: { compareAtMode: "ADJUSTED" } },
    fixedPricesCount: () => fixedPricesCount(ctx, row.id),
    prices: (args: PriceArgs) => prices(ctx, row, args),
    quantityRules: (args: PriceArgs) => paginateInSql(ctx.db, variants, `QuantityRule:${row.id}`, eq(variants.orgId, ctx.orgId),
      and(args.originType === "FIXED" ? sql`false` : undefined, variantSearch(args.query)), { columns: [variants.legacyId] }, args,
      v => quantityRule(() => priceVariant(ctx, adminGid("ProductVariant", v.legacyId)))),
  };
}

async function linkedMarkets(ctx: AdminGraphqlCtx, row: MarketRow, args: LinkedMarketFilter) {
  if (args.status && args.status !== (row.enabled ? "ACTIVE" : "DRAFT")) return [];
  const groups = await once(ctx, `price-list:regions:${args.query ?? ""}`, async () => {
    const rows = await ctx.db.select({ id: markets.id, country: marketCountries.country }).from(markets)
      .leftJoin(marketCountries, and(eq(marketCountries.orgId, markets.orgId), eq(marketCountries.marketId, markets.id)))
      .where(and(eq(markets.orgId, ctx.orgId), marketSearch(args.query))).orderBy(marketCountries.country);
    const grouped = new Map<string, string[]>();
    for (const { id, country } of rows) {
      const codes = grouped.get(id) ?? [];
      if (country) codes.push(country.trim());
      grouped.set(id, codes);
    }
    return grouped;
  });
  const countries = groups.get(row.id);
  if (!countries || (args.type && args.type !== (row.isPrimary || countries.length ? "REGION" : "NONE"))) return [];
  return [readMarketNode(ctx, row, countries)];
}

function catalogNode(ctx: AdminGraphqlCtx, row: MarketRow) {
  return {
    __typename: "MarketCatalog", id: adminGid("MarketCatalog", row.legacyId),
    status: row.enabled ? "ACTIVE" : "DRAFT", createdAt: row.createdAt.toISOString(),
    priceList: () => row.isPrimary ? null : priceListNode(ctx, row),
    markets: async (args: LinkedMarketFilter & PageArgs) =>
      paginate(`CatalogMarket:${row.id}`, await linkedMarkets(ctx, row, args), m => m.id, args),
    marketsCount: async (args: LinkedMarketFilter & CountArgs) => countResult((await linkedMarkets(ctx, row, args)).length, args),
  };
}

async function marketRow(ctx: AdminGraphqlCtx, key: NonNullable<ReturnType<typeof parseTypedGid>>) {
  const load = await once(ctx, `market-catalog:${key.kind}`, async () => tickBatch(async ids => {
    const target = key.kind === "uuid" ? inArray(markets.id, ids) : inArray(markets.legacyId, ids.map(BigInt));
    const rows = await ctx.db.select().from(markets).where(and(eq(markets.orgId, ctx.orgId), target));
    return new Map(rows.map(row => [key.kind === "uuid" ? row.id : String(row.legacyId), row]));
  }));
  return load(key.kind === "uuid" ? key.id : String(key.legacyId));
}

async function lookup(ctx: AdminGraphqlCtx, raw: string, type: "MarketCatalog" | "PriceList") {
  const key = parseTypedGid(raw, type);
  const row = key && await marketRow(ctx, key);
  if (!row) return null;
  if (type === "MarketCatalog") return catalogNode(ctx, row);
  return row.isPrimary ? null : priceListNode(ctx, row);
}

export function resolveMarketCatalogNode(ctx: AdminGraphqlCtx, raw: string) {
  return lookup(ctx, raw, parseTypedGid(raw, "PriceList") ? "PriceList" : "MarketCatalog");
}

export function marketCatalogLinks(ctx: AdminGraphqlCtx, marketId: string) {
  const catalogs = () => once(ctx, `market:catalogs:${marketId}`, async () => {
    const row = await marketRow(ctx, { kind: "uuid", id: marketId });
    return row ? [row] : [];
  });
  return {
    catalogsCount: async () => countResult((await catalogs()).length, {}),
    catalogs: async (args: PageArgs): Promise<unknown> => paginate(`MarketCatalog:${marketId}`, await catalogs(),
      row => String(row.legacyId), args, row => catalogNode(ctx, row)),
  };
}

export const marketCatalogQueryResolvers = {
  catalog: (_: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) => lookup(ctx, id, "MarketCatalog"),
  catalogs: (_: unknown, args: CatalogFilter & SearchPageArgs, ctx: AdminGraphqlCtx) =>
    paginateInSql(ctx.db, markets, "Catalog", eq(markets.orgId, ctx.orgId), catalogFilter(args), marketSort(args), args, row => catalogNode(ctx, row)),
  catalogsCount: async (_: unknown, args: CatalogFilter & CountArgs, ctx: AdminGraphqlCtx) => {
    const [result] = await ctx.db.select({ total: count() }).from(markets).where(and(eq(markets.orgId, ctx.orgId), catalogFilter(args)));
    return countResult(result.total, args);
  },
  priceList: (_: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) => lookup(ctx, id, "PriceList"),
  priceLists: (_: unknown, args: SearchPageArgs, ctx: AdminGraphqlCtx) =>
    paginateInSql(ctx.db, markets, "PriceList", and(eq(markets.orgId, ctx.orgId), eq(markets.isPrimary, false))!,
      undefined, marketSort(args), args, row => priceListNode(ctx, row)),
};
