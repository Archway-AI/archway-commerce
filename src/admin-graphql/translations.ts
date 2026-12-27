import { eq } from "drizzle-orm";
import { GraphQLError, isEnumType } from "graphql";
import { articles, collections, menus, pages, products, shopPolicies } from "../db/schema.ts";
import { tickBatch } from "../catalog/loaders.ts";
import { readMarkets } from "../markets/store.ts";
import { loadStorefrontSchema } from "../schema.ts";
import { canonicalLocale, primaryLocale, readSources, translationsByResource, type TranslatableResourceType } from "../translations/store.ts";
import { adminGid, legacyIdFromString, parseAdminGid } from "./gids.ts";
import { ADMIN_MAX_PAGE_SIZE, checkInputSize, connection, paginate, paginateInSql, type PageArgs } from "./paging.ts";
import { runGoverned } from "./mutations.ts";
import { resolveMarketNode } from "./markets.ts";
import { once, type AdminGraphqlCtx } from "./context.ts";

type Resolvers = Record<string, (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown>;

const marketsOf = (ctx: AdminGraphqlCtx) => once(ctx, "translation-markets", () => readMarkets(ctx.db, ctx.orgId));
const languageNames = new Intl.DisplayNames(["en"], { type: "language" });
let available: { isoCode: string; name: string }[] | undefined;

function availableLocales() {
  if (available) return available;
  const languages = loadStorefrontSchema().getType("LanguageCode");
  if (!isEnumType(languages)) throw new Error("Storefront schema is missing LanguageCode");
  // Markets store base language codes. A regional tag would lose its region on write.
  available = languages.getValues().flatMap(({ name, deprecationReason }) => {
    const isoCode = canonicalLocale(name);
    if (deprecationReason != null || isoCode !== name.toLowerCase()) return [];
    return [{ isoCode, name: languageNames.of(isoCode) ?? isoCode }];
  });
  return available;
}

async function shopLocales(ctx: AdminGraphqlCtx, published?: boolean | null) {
  const markets = await marketsOf(ctx);
  const primary = primaryLocale(markets);
  const locales = new Map([[primary, true]]);
  for (const market of markets) {
    for (const language of market.languages) {
      const locale = canonicalLocale(language);
      if (locale) locales.set(locale, market.enabled || !!locales.get(locale));
    }
  }
  return [...locales].sort(([a], [b]) => a.localeCompare(b)).filter(([, live]) => !published || live).map(([locale, live]) => ({
    locale, name: languageNames.of(locale) ?? locale, primary: locale === primary, published: live,
  }));
}

// Only public resource types with stable numeric GIDs. Metaobjects can be private to a different app.
const resourceTypes = new Map<string, TranslatableResourceType>([
  ["Metafield", "metafield"], ["Product", "product"], ["ProductVariant", "product_variant"], ["Collection", "collection"], ["Page", "page"],
  ["Article", "article"], ["ShopPolicy", "shop_policy"], ["Menu", "menu"], ["MenuItem", "menu_item"],
]);

function resourceKey(id: string) {
  const parsed = parseAdminGid(id);
  const type = parsed && resourceTypes.get(parsed.type);
  if (!parsed || !type || parsed.query.size || legacyIdFromString(parsed.id) === null) return null;
  return { type, legacyId: parsed.id, name: parsed.type, gid: adminGid(parsed.type, parsed.id) };
}

async function marketOf(ctx: AdminGraphqlCtx, id?: string | null) {
  if (id == null) return null;
  const parsed = parseAdminGid(id);
  if (parsed?.type !== "Market" || parsed.query.size) return undefined;
  return (await marketsOf(ctx)).find((m) => String(m.legacyId) === parsed.id)?.id;
}

function translationNode(ctx: AdminGraphqlCtx, row: { marketId: string | null }) {
  const id = row.marketId;
  return { ...row, market: () => id && once(ctx, "translation-market:" + id, () => resolveMarketNode(ctx, adminGid("Market", id))) };
}

async function resourceNodes(ctx: AdminGraphqlCtx, ids: string[]) {
  checkInputSize("resourceIds", ids.length);
  const keys = new Map(ids.map(resourceKey).filter((key) => key !== null).map((key) => [key.gid, key]));
  const groups = Map.groupBy(keys.values(), (key) => key.type);
  const results = await Promise.all([...groups].map(async ([type, group]) => {
    const sources = await readSources(ctx.db, ctx.orgId, type, { legacyIds: group.map((key) => key.legacyId) });
    const byLocale = new Map<string, ReturnType<typeof translationsByResource>>();
    return sources.map((source) => {
      const resourceId = adminGid(group[0].name, source.legacyId!);
      return {
        resourceId,
        translatableContent: async ({ marketId }: { marketId?: string }) => {
          if (await marketOf(ctx, marketId) === undefined) return [];
          const locale = primaryLocale(await marketsOf(ctx));
          return source.content.map((field) => ({ ...field, locale }));
        },
        translations: async ({ locale, marketId, outdated }: { locale: string; marketId?: string; outdated?: boolean }) => {
          const language = canonicalLocale(locale);
          const market = await marketOf(ctx, marketId);
          if (!language || market === undefined) return [];
          let rows = byLocale.get(language);
          if (!rows) {
            rows = translationsByResource(ctx.db, ctx.orgId, type, sources, language);
            byLocale.set(language, rows);
          }
          const entries = (await rows).get(source.resourceId) ?? [];
          return entries.filter((row) => row.marketId === market && (outdated == null || row.outdated === outdated))
            .map((row) => translationNode(ctx, row));
        },
      };
    });
  }));
  const found = new Map(results.flat().map((node) => [node.resourceId, node]));
  return [...keys.keys()].flatMap((id) => found.get(id) ?? []);
}

type TranslationResourceNode = Awaited<ReturnType<typeof resourceNodes>>[number];

// Batch by actual GID so mixed owner pages and repeated locale aliases share one scoped source read.
function metafieldResource(parent: unknown, ctx: AdminGraphqlCtx) {
  const { id } = parent as { id: string };
  return once(ctx, "translation-source:" + id, async () => {
    const batch = await once(ctx, "translation-metafields", async () =>
      tickBatch<TranslationResourceNode>(async (ids) => {
        const nodes = new Map<string, TranslationResourceNode>();
        for (let i = 0; i < ids.length; i += ADMIN_MAX_PAGE_SIZE) {
          for (const node of await resourceNodes(ctx, ids.slice(i, i + ADMIN_MAX_PAGE_SIZE))) nodes.set(node.resourceId, node);
        }
        return nodes;
      }));
    return batch(id);
  });
}

export const metafieldTranslationResolvers: Resolvers = {
  translatable: async (parent, _args, ctx) => Boolean(await metafieldResource(parent, ctx)),
  translations: async (parent, args, ctx) => (await metafieldResource(parent, ctx))?.translations(args) ?? [],
};

export function contentTranslations(ctx: AdminGraphqlCtx) {
  const ids: string[] = [];
  let resources: Promise<Map<string, TranslationResourceNode>> | undefined;
  return (id: string) => {
    ids.push(id);
    return async (args: { locale: string; marketId?: string }) => {
      resources ??= resourceNodes(ctx, ids).then((nodes) => new Map(nodes.map((node) => [node.resourceId, node])));
      return (await resources).get(id)?.translations(args) ?? [];
    };
  };
}

const listSources = {
  PRODUCT: ["Product", products],
  COLLECTION: ["Collection", collections],
  PAGE: ["Page", pages],
  ARTICLE: ["Article", articles],
  SHOP_POLICY: ["ShopPolicy", shopPolicies],
  MENU: ["Menu", menus],
} as const;

async function translatableResources(ctx: AdminGraphqlCtx, args: PageArgs & { resourceType: string }) {
  const source = listSources[args.resourceType as keyof typeof listSources];
  if (!source) throw new GraphQLError(`Translations for ${args.resourceType} are unavailable.`, { extensions: { code: "BAD_USER_INPUT" } });
  const [name, table] = source;
  const kind = `TranslatableResource:${args.resourceType}`;
  const scope = eq(table.orgId, ctx.orgId);
  const page = await paginateInSql(ctx.db, table, kind, scope, scope, { columns: [table.legacyId] }, args, (row) => adminGid(name, row.legacyId));
  const nodes = await resourceNodes(ctx, page.nodes);
  return connection(kind, nodes, (node) => parseAdminGid(node.resourceId)!.id, (node) => node,
    page.pageInfo.hasNextPage, page.pageInfo.hasPreviousPage);
}

export const translationQueryResolvers: Resolvers = {
  availableLocales,
  shopLocales: (_p, { published }, ctx) => shopLocales(ctx, published),
  translatableResources: (_p, args, ctx) => translatableResources(ctx, args),
  translatableResource: async (_p, { resourceId }, ctx) => (await resourceNodes(ctx, [resourceId]))[0] ?? null,
  translatableResourcesByIds: async (_p, args: PageArgs & { resourceIds: string[] }, ctx) =>
    paginate("TranslatableResource", await resourceNodes(ctx, args.resourceIds), (r) => r.resourceId, args),
};

const codes = new Set([
  "INVALID", "BLANK", "RESOURCE_NOT_FOUND", "TOO_MANY_KEYS_FOR_RESOURCE", "INVALID_KEY_FOR_MODEL",
  "INVALID_TRANSLATABLE_CONTENT", "INVALID_MARKET_LOCALIZABLE_CONTENT", "INVALID_LOCALE_FOR_SHOP",
  "INVALID_VALUE_FOR_HANDLE_TRANSLATION", "MARKET_DOES_NOT_EXIST", "PENDING_APPROVAL", "GOVERNANCE_DENIED",
]);
const error = (field: string[], message: string, code = "INVALID") => ({ translations: null, userErrors: [{ field, code, message }] });

async function write(ctx: AdminGraphqlCtx, id: string, action: "cm.translation.upsert" | "cm.translation.delete", body: Record<string, unknown>, keys: string[]) {
  const key = resourceKey(id);
  if (!key) return error(["resourceId"], "This resource type or ID is not translatable", "RESOURCE_NOT_TRANSLATABLE");
  const [source] = await readSources(ctx.db, ctx.orgId, key.type, { legacyIds: [key.legacyId] });
  if (!source) return error(["resourceId"], "Resource not found", "RESOURCE_NOT_FOUND");
  const ran = await runGoverned(ctx, action, {
    resourceId: source.resourceId, resourceType: source.resourceType, body, ...(action === "cm.translation.delete" ? { includeRemoved: true } : {}),
  }, { field: ["resourceId"], allowedCodes: codes });
  if (!ran.ok) return { translations: null, userErrors: ran.userErrors };
  const result = ran.result.body as { translations: { key: string; marketId: string | null }[] };
  const wanted = new Set(keys);
  return { translations: result.translations.filter((t) => wanted.has(t.key)).map((row) => translationNode(ctx, row)), userErrors: [] };
}

type Translation = { key: string; locale: string; value: string; translatableContentDigest: string; marketId?: string | null };
type Removal = { resourceId: string; translationKeys: string[]; locales: string[]; marketIds?: string[] | null };

export const translationMutationResolvers: Resolvers = {
  translationsRegister: async (_p, { resourceId, translations }: { resourceId: string; translations: Translation[] }, ctx) => {
    checkInputSize("translations", translations.length);
    if (!translations.length) return error(["translations"], "Provide at least one translation", "BLANK");
    const first = translations[0];
    const marketId = await marketOf(ctx, first.marketId);
    if (marketId === undefined) return error(["translations", "0", "marketId"], "Market not found", "MARKET_DOES_NOT_EXIST");
    const entries = [];
    for (const [i, t] of translations.entries()) {
      if (canonicalLocale(t.locale) !== canonicalLocale(first.locale) || (t.marketId ?? null) !== (first.marketId ?? null)) {
        return error(["translations", String(i)], "Register one locale and market per mutation");
      }
      if (marketId && t.key === "handle") return error(["translations", String(i), "key"], "Handles cannot be adapted per market", "RESOURCE_NOT_MARKET_CUSTOMIZABLE");
      entries.push({ key: t.key, value: t.value, translatableContentDigest: t.translatableContentDigest });
    }
    return write(ctx, resourceId, "cm.translation.upsert", { locale: first.locale, marketId, translations: entries }, entries.map((t) => t.key));
  },
  translationsRemove: async (_p, { resourceId, translationKeys, locales, marketIds }: Removal, ctx) => {
    checkInputSize("translationKeys", translationKeys.length);
    if (locales.length !== 1) return error(["locales"], "Remove translations for one locale per mutation");
    if (marketIds && marketIds.length !== 1) return error(["marketIds"], "Provide one market or omit marketIds for global translations");
    const marketId = await marketOf(ctx, marketIds?.[0]);
    if (marketId === undefined) return error(["marketIds", "0"], "Market not found", "MARKET_DOES_NOT_EXIST");
    return write(ctx, resourceId, "cm.translation.delete", { locale: locales[0], marketId, keys: translationKeys }, translationKeys);
  },
};
