import { and, eq, inArray, sql, type SQLWrapper } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { UserError } from "../admin/input.ts";
import { marketCountries, markets } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { shownBody } from "../governance/run.ts";
import { parseMarketInput, parseRegions, presentMarket, presentMarketRate } from "../markets/admin.ts";
import { effectiveBackup, planBackupRegion } from "../markets/backup.ts";
import { currentRate, loadPresentment, marketOfCountry, readMarkets, toMarket, type Market } from "../markets/store.ts";
import type { SearchPageArgs } from "./connections.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";
import { adminGid, derivedLegacyId, parseTypedGid } from "./gids.ts";
import { marketRelationshipLinks } from "./market-relationships.ts";
import { marketCatalogLinks } from "./market-catalogs.ts";
import { resolveWebPresence, webPresences } from "./market-web-presences.ts";
import { merchantMetafields } from "./merchant-metafields.ts";
import { findPriorGovRequest, mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";
import { emptyConnection, paginate, paginateInSql, type PageArgs } from "./paging.ts";
import { loadShopRow } from "./queries.ts";
import { dateMatches, idMatches, searchInSql, textMatches } from "./sql-search.ts";

type View = ReturnType<typeof presentMarket> & {
  createdAt: string;
  rate?: ReturnType<typeof presentMarketRate>;
};
let regionDisplayNames: Intl.DisplayNames | undefined;
const regionNames = () => (regionDisplayNames ??= new Intl.DisplayNames(["en"], { type: "region" }));
let currencyDisplayNames: Intl.DisplayNames | undefined;
const currencyNames = () => (currencyDisplayNames ??= new Intl.DisplayNames(["en"], { type: "currency" }));

function regionNode(ctx: AdminGraphqlCtx, code: string, currency: ReturnType<typeof baseCurrency>) {
  const id = adminGid("MarketRegionCountry", derivedLegacyId(`${ctx.orgId}:${code}`));
  const createdAt = async () => {
    const dates = await once(ctx, "market:country-dates", async () =>
      new Map((await countryRows(ctx)).map(row => [row.country.trim(), row.createdAt?.toISOString()])));
    return dates.get(code) ?? currency.createdAt;
  };
  return { __typename: "MarketRegionCountry", id, code, name: regionNames().of(code), currency, createdAt };
}

async function shop(ctx: AdminGraphqlCtx) {
  const row = await loadShopRow(ctx);
  if (!row) throw new Error("Shop not found");
  return row;
}

function exchangeRate(ctx: AdminGraphqlCtx, currency: string) {
  return once(ctx, `market:rate:${currency}`, async () => {
    const base = (await shop(ctx)).currency.trim();
    return base === currency ? null : presentMarketRate(await currentRate(ctx.db, ctx.orgId, base, currency));
  });
}

function baseCurrency(ctx: AdminGraphqlCtx, market: View) {
  const currency = market.currencySettings.baseCurrency;
  const rate = () => market.rate === undefined ? exchangeRate(ctx, currency) : market.rate;
  return {
    createdAt: market.createdAt,
    enabled: market.status === "ACTIVE",
    currencyCode: currency,
    currencyName: () => currencyNames().of(currency),
    manualRate: async () => (await rate())?.manualRate ?? null,
    rateUpdatedAt: async () => (await rate())?.rateUpdatedAt ?? null,
  };
}

function marketNode(ctx: AdminGraphqlCtx, market: View) {
  const currency = baseCurrency(ctx, market);
  const regional = market.primary || market.regions.length > 0;
  return {
    __typename: "Market",
    ...marketCatalogLinks(ctx, market.uuid),
    ...marketRelationshipLinks(ctx, market.uuid),
    webPresences: (args: PageArgs) => webPresences(ctx, args, market.uuid),
    ...merchantMetafields(ctx, "MARKET", market.uuid),
    id: market.id, createdAt: market.createdAt, name: market.name, handle: market.handle, status: market.status,
    type: regional ? "REGION" : "NONE",
    conditions: {
      conditionTypes: regional ? ["REGION"] : [],
      regionsCondition: regional ? {
        applicationLevel: market.primary ? "ALL" : "SPECIFIED",
        regions: (args: PageArgs) => paginate(`MarketRegion:${market.uuid}`, market.regions,
          r => r.countryCode, args, r => regionNode(ctx, r.countryCode, currency)),
      } : null,
    },
    currencySettings: {
      localCurrencies: false,
      roundingEnabled: market.currencySettings.roundingEnabled,
      baseCurrency: currency,
    },
    priceInclusions: {
      inclusiveTaxPricingStrategy: market.priceInclusions.taxPricingStrategy,
      inclusiveDutiesPricingStrategy: "ADD_DUTIES_AT_CHECKOUT", adaptivePricingEnabled: false,
    },
  };
}

export function readMarketNode(ctx: AdminGraphqlCtx, row: typeof markets.$inferSelect, countries: string[]) {
  const market = presentMarket({ ...row, countries });
  return marketNode(ctx, { ...market, createdAt: row.createdAt.toISOString() });
}

const marketWithCountries = {
  row: markets,
  countries: sql<string[]>`array(select trim(${marketCountries.country}) from ${marketCountries}
    where ${marketCountries.orgId} = ${markets.orgId} and ${marketCountries.marketId} = ${markets.id}
    order by ${marketCountries.country})`,
};

export function marketRows(ctx: AdminGraphqlCtx) {
  return once(ctx, "market:rows", async () => {
    const rows = await ctx.db.select(marketWithCountries).from(markets).where(eq(markets.orgId, ctx.orgId));
    return rows.map(({ row, countries }) => ({ ...row, countries }))
      .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  });
}

async function lookup(ctx: AdminGraphqlCtx, raw: string) {
  const gid = parseTypedGid(raw, "Market");
  if (!gid) return null;
  const target = gid.kind === "uuid" ? eq(markets.id, gid.id) : eq(markets.legacyId, gid.legacyId);
  const [result] = await ctx.db.select(marketWithCountries).from(markets).where(and(eq(markets.orgId, ctx.orgId), target));
  return result ? { ...result.row, countries: result.countries } : null;
}

async function byId(ctx: AdminGraphqlCtx, raw: string) {
  const market = await lookup(ctx, raw);
  return market && readMarketNode(ctx, market, market.countries);
}

function countryRows(ctx: AdminGraphqlCtx) {
  return once(ctx, "market:countries", () => ctx.db.select().from(marketCountries)
    .where(eq(marketCountries.orgId, ctx.orgId)).orderBy(marketCountries.country));
}

export async function resolveMarketNode(ctx: AdminGraphqlCtx, raw: string) {
  const presence = parseTypedGid(raw, "MarketWebPresence");
  if (presence) return resolveWebPresence(ctx, presence);
  const region = parseTypedGid(raw, "MarketRegionCountry");
  if (region?.kind !== "legacy") return byId(ctx, raw);
  const { nodes } = await regionIndex(ctx);
  return nodes.get(adminGid("MarketRegionCountry", region.legacyId)) ?? null;
}

async function regionIndex(ctx: AdminGraphqlCtx) {
  return once(ctx, "market:regions", async () => {
    const nodes = new Map<string, ReturnType<typeof regionNode>>();
    const available = new Map<string, ReturnType<typeof regionNode>>();
    const rows = await marketRows(ctx);
    for (const row of rows) {
      const currency = baseCurrency(ctx, { ...presentMarket(row), createdAt: row.createdAt.toISOString() });
      for (const code of row.countries) {
        const node = regionNode(ctx, code, currency);
        nodes.set(node.id, node);
        if (row.enabled) available.set(code, node);
      }
    }
    const store = await shop(ctx);
    const home = store.country.trim();
    const selected = store.backupRegion?.trim() ?? home;
    const fallback = effectiveBackup(rows.map(row => toMarket(row, row.countries, selected)), home);
    if (!available.has(fallback)) {
      const node = regionNode(ctx, home, {
        createdAt: store.createdAt.toISOString(), enabled: true, currencyCode: store.currency.trim(),
        currencyName: () => currencyNames().of(store.currency.trim()), manualRate: async () => null, rateUpdatedAt: async () => null,
      });
      nodes.set(node.id, node);
      available.set(home, node);
    }
    return { nodes, available, backup: available.get(fallback)! };
  });
}

async function updateBackupRegion(_parent: unknown, args: { region?: { countryCode: string } | null }, ctx: AdminGraphqlCtx) {
  const action = "cm.market.backup_region_update";
  const field = ["region", "countryCode"];
  const allowedCodes = new Set(["INVALID", "REGION_NOT_FOUND", "MARKET_UPDATE_CONCURRENT_MODIFICATION", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);
  try {
    const graphqlDigest = paramsDigest({ action, args });
    const prior = await findPriorGovRequest(ctx, action);
    if (prior && prior.graphqlDigest !== graphqlDigest) throw new UserError(409, "The idempotency key was used with different parameters.", { field });
    if (!args.region) return { backupRegion: (await regionIndex(ctx)).backup, userErrors: [] };
    const params = prior ?? { graphqlDigest, ...await planBackupRegion(ctx.db, ctx.orgId, args.region.countryCode) };
    const result = await runGoverned(ctx, action, params, { field, allowedCodes });
    if (!result.ok) return { backupRegion: null, userErrors: result.userErrors };
    ctx.memo.clear();
    const receipt = shownBody(result.result) as { countryCode: string };
    return { backupRegion: (await regionIndex(ctx)).available.get(receipt.countryCode) ?? null, userErrors: [] };
  } catch (error) {
    const userErrors = mapWriteError(error, field, allowedCodes);
    if (!userErrors) throw error;
    return { backupRegion: null, userErrors };
  }
}

const marketType = sql`case when ${markets.isPrimary} or exists (
  select 1 from ${marketCountries} where ${marketCountries.orgId} = ${markets.orgId} and ${marketCountries.marketId} = ${markets.id}
) then 'REGION' else 'NONE' end`;
const status = sql`case when ${markets.enabled} then 'ACTIVE' else 'DRAFT' end`;
const byName = sql`${markets.name} collate "und-x-icu"`;
const sorts: Record<string, SQLWrapper> = {
  CREATED_AT: markets.createdAt, UPDATED_AT: markets.updatedAt, NAME: byName, STATUS: status,
  MARKET_CONDITION_TYPES: marketType, MARKET_TYPE: marketType,
};

export function marketSearch(query?: string | null) {
  return searchInSql(query, (field, op, value, prefix) => {
    if (field === "id") return idMatches(markets.legacyId, markets.id, value, "Market", op);
    if (field === "created_at") return dateMatches(markets.createdAt, op, value === "now" ? new Date().toISOString() : value);
    if (op !== "=") throw new GraphQLError("Market comparisons require an ID or creation date.", { extensions: { code: "BAD_USER_INPUT" } });
    const values = value.toUpperCase().split(",");
    switch (field) {
      case "name": return textMatches(markets.name, value, prefix);
      case "status": return inArray(status, values);
      case "market_type": return inArray(marketType, values);
      case "market_condition_types": return values.includes("REGION") ? eq(marketType, "REGION") : sql`false`;
      case "wildcard_company_location_with_country_code": return sql`false`;
      default: throw new GraphQLError(`Unsupported market filter: ${field}`, { extensions: { code: "BAD_USER_INPUT" } });
    }
  }, (value, prefix) => textMatches(markets.name, value, prefix));
}

async function marketPage(ctx: AdminGraphqlCtx, args: SearchPageArgs & { type?: string | null }) {
  const scope = eq(markets.orgId, ctx.orgId);
  const filter = and(scope, args.type ? eq(marketType, args.type) : undefined, marketSearch(args.query));
  const columns: [SQLWrapper, ...SQLWrapper[]] = args.sortKey === "ID"
    ? [markets.legacyId] : [sorts[args.sortKey ?? "NAME"], markets.legacyId];
  const countries = await once(ctx, "market:groups", async () => {
    const groups = new Map<string, string[]>();
    for (const row of await countryRows(ctx)) {
      const group = groups.get(row.marketId) ?? [];
      group.push(row.country.trim());
      groups.set(row.marketId, group);
    }
    return groups;
  });
  return paginateInSql(ctx.db, markets, "Market", scope, filter, { columns }, args,
    row => readMarketNode(ctx, row, countries.get(row.id) ?? []));
}

export const marketQueryResolvers = {
  availableBackupRegions: async (_: unknown, _args: unknown, ctx: AdminGraphqlCtx) => [...(await regionIndex(ctx)).available.values()],
  backupRegion: async (_: unknown, _args: unknown, ctx: AdminGraphqlCtx) => (await regionIndex(ctx)).backup,
  webPresences: (_: unknown, args: PageArgs, ctx: AdminGraphqlCtx) => webPresences(ctx, args),
  market: (_: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) => byId(ctx, id),
  markets: (_: unknown, args: Parameters<typeof marketPage>[1], ctx: AdminGraphqlCtx) => marketPage(ctx, args),
  marketsResolvedValues: async (_: unknown, { buyerSignal }: { buyerSignal: { countryCode: string } }, ctx: AdminGraphqlCtx) => {
    const list = await once(ctx, "markets", () => readMarkets(ctx.db, ctx.orgId));
    const market = await marketOfCountry(ctx.db, ctx.orgId, buyerSignal.countryCode, list);
    const store = await shop(ctx);
    const currency = store.currency.trim();
    const pricing = market && await once(ctx, `market:pricing:${market.id}`, () => loadPresentment(ctx.db, ctx.orgId, market, currency));
    return {
      currencyCode: pricing?.currency ?? currency,
      catalogs: market ? marketCatalogLinks(ctx, market.id).catalogs : emptyConnection,
      webPresences: market ? (args: PageArgs) => webPresences(ctx, args, market.id) : emptyConnection,
      priceInclusivity: { dutiesIncluded: false, taxesIncluded: market?.isPrimary ? market.taxInclusive : pricing?.taxInclusive ?? store.pricesIncludeTax },
    };
  },
};

type Conditions = { regionsCondition?: { regions?: { countryCode: string }[] | null; applicationLevel?: string | null } | null };
type Changes = { conditionsToAdd?: Conditions | null; conditionsToDelete?: Conditions | null };
type MarketInput = {
  name?: string | null;
  handle?: string | null;
  status?: string | null;
  conditions?: Conditions | Changes | null;
  priceInclusions?: { taxPricingStrategy?: string | null } | null;
  currencySettings?: {
    baseCurrency?: string | null;
    baseCurrencyManualRate?: string | null;
    roundingEnabled?: boolean | null;
    localCurrencies?: boolean | null;
  } | null;
};
type WriteArgs = { id?: string; input?: MarketInput };
type Action = "cm.market.create" | "cm.market.update" | "cm.market.delete";

function regions(input: Conditions, path: string) {
  const condition = input.regionsCondition;
  if (condition?.applicationLevel === "ALL") {
    throw new UserError(400, "Only the primary market provides fallback coverage.", { field: path, code: "WILDCARD_NOT_SUPPORTED" });
  }
  if (!condition?.regions?.length) {
    throw new UserError(400, "Specify at least one country.", { field: path, code: "SPECIFIED_CONDITIONS_CANNOT_BE_EMPTY" });
  }
  return parseRegions(condition.regions, `${path}.regionsCondition.regions`);
}

function changedRegions(market: Market, input: Changes) {
  if (!input.conditionsToAdd && !input.conditionsToDelete) {
    throw new UserError(400, "Specify which countries to add or remove.", { field: "conditions", code: "CONDITIONS_NOT_FOUND" });
  }
  const add = input.conditionsToAdd ? regions(input.conditionsToAdd, "conditions.conditionsToAdd") : [];
  const remove = input.conditionsToDelete ? regions(input.conditionsToDelete, "conditions.conditionsToDelete") : [];
  const next = new Set(market.countries);
  for (const code of remove) {
    if (!next.delete(code)) throw new UserError(400, `${code} is not in this market.`, { field: "conditions.conditionsToDelete", code: "REGION_NOT_FOUND" });
  }
  for (const code of add) {
    if (market.countries.includes(code)) throw new UserError(400, `${code} is already in this market.`, { field: "conditions.conditionsToAdd", code: "TAKEN" });
    next.add(code);
  }
  if (!next.size) throw new UserError(400, "A regional market needs at least one country.", { field: "conditions.conditionsToDelete", code: "CANNOT_DELETE_ONLY_REGION" });
  return [...next].sort();
}

async function plan(ctx: AdminGraphqlCtx, action: Action, args: WriteArgs) {
  const market = args.id ? await lookup(ctx, args.id) : null;
  if (action !== "cm.market.create" && !market) throw new UserError(404, "Market not found.", { field: "id", code: "MARKET_NOT_FOUND" });
  const target = market ? { id: market.id, expectedVersion: market.version } : {};
  if (action === "cm.market.delete") {
    if (market?.isPrimary) throw new UserError(400, "The primary market cannot be deleted.", { field: "id", code: "CANNOT_DELETE_PRIMARY_MARKET" });
    return target;
  }

  const { conditions, currencySettings: settings, ...rest } = args.input!;
  if (settings === null || settings?.baseCurrency === null) {
    throw new UserError(400, "Supply a base currency or omit the setting.", { field: "currencySettings.baseCurrency" });
  }
  if (market?.isPrimary && rest.status === "DRAFT") {
    throw new UserError(400, "The primary market must remain active.", { field: "status", code: "CANNOT_DISABLE_PRIMARY_MARKET" });
  }
  if (settings?.localCurrencies) {
    throw new UserError(400, "Markets support a single currency.", { field: "currencySettings.localCurrencies", code: "MULTIPLE_CURRENCIES_NOT_SUPPORTED" });
  }
  const base = (await shop(ctx)).currency.trim();
  const currency = settings?.baseCurrency ?? market?.currency ?? base;
  if (settings?.baseCurrencyManualRate === null || (settings?.baseCurrencyManualRate !== undefined && base === currency)) {
    throw new UserError(400, "Provide a positive rate for a foreign currency.", { field: "currencySettings.baseCurrencyManualRate" });
  }
  const body: Record<string, unknown> = { ...rest };
  if (!market) body.status = rest.status ?? "DRAFT";
  if (!market || settings) body.currencySettings = { ...settings, baseCurrency: currency };
  // Shopify's switch cannot distinguish Archway's enabled rounding modes. Keep the existing price points.
  if (settings?.roundingEnabled && market && market.rounding !== "none") body.rounding = market.rounding;
  if (conditions !== undefined) {
    if (!conditions) throw new UserError(400, "Expected market conditions.", { field: "conditions" });
    body.regions = market ? changedRegions(market, conditions as Changes) : regions(conditions as Conditions, "conditions");
  }
  const patch = parseMarketInput(body, !market);
  if (!Object.keys(patch).length) throw new UserError(400, "Supply at least one change.", { field: "input" });
  return { ...target, body };
}

const codes = new Set([
  "INVALID", "BLANK", "TAKEN", "MARKET_NOT_FOUND", "UNSUPPORTED_CURRENCY", "MULTIPLE_CURRENCIES_NOT_SUPPORTED",
  "CANNOT_DELETE_PRIMARY_MARKET", "CANNOT_DISABLE_PRIMARY_MARKET", "CANNOT_DELETE_ONLY_REGION", "REGION_NOT_FOUND",
  "WILDCARD_NOT_SUPPORTED", "SPECIFIED_CONDITIONS_CANNOT_BE_EMPTY", "CONDITIONS_NOT_FOUND",
  "PENDING_APPROVAL", "GOVERNANCE_DENIED", "STALE", "NOT_FOUND", "MISSING_EXCHANGE_RATE",
]);

function failure(errors: GenericUserError[]) {
  const aliases: Record<string, string> = {
    STALE: "MARKET_UPDATE_CONCURRENT_MODIFICATION", NOT_FOUND: "MARKET_NOT_FOUND", MISSING_EXCHANGE_RATE: "UNSUPPORTED_CURRENCY",
  };
  return { userErrors: errors.map(error => {
    let field = error.field;
    if (field?.[0] === "regions") field = ["conditions"];
    if (field?.[0] === "exchangeRate") field = ["currencySettings", "baseCurrencyManualRate"];
    if (field && field[0] !== "id" && field[0] !== "input") field = ["input", ...field];
    return { ...error, field, code: aliases[error.code] ?? error.code };
  }) };
}

function mutation(action: Action) {
  const field = [action === "cm.market.delete" ? "id" : "input"];
  return async (_: unknown, args: WriteArgs, ctx: AdminGraphqlCtx) => {
    try {
      const graphqlDigest = paramsDigest({ action, args });
      const prior = await findPriorGovRequest(ctx, action);
      if (prior && prior.graphqlDigest !== graphqlDigest) throw new UserError(409, "The idempotency key was used with different parameters.", { field });
      const params = prior ?? { graphqlDigest, ...await plan(ctx, action, args) };
      const result = await runGoverned(ctx, action, params, { field, allowedCodes: codes });
      if (!result.ok) return failure(result.userErrors);
      ctx.memo.clear();
      const receipt = shownBody(result.result) as { deletedId: string } | { market: View };
      if ("deletedId" in receipt) return { deletedId: receipt.deletedId, userErrors: [] };
      return { market: marketNode(ctx, receipt.market), userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, field, codes);
      if (!errors) throw error;
      return failure(errors);
    }
  };
}

export const marketMutationResolvers = {
  backupRegionUpdate: updateBackupRegion,
  marketCreate: mutation("cm.market.create"),
  marketUpdate: mutation("cm.market.update"),
  marketDelete: mutation("cm.market.delete"),
};
