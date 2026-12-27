import { and, eq, inArray, or } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { markets, products, variants } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { shownBody } from "../governance/run.ts";
import { parsePrices, parsePriceUpdate, parseVariantIds, planProductPrices, type setMarketPrices, type setProductPrices } from "../markets/admin.ts";
import { productNode } from "./queries.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { priceListPriceNode, resolveMarketCatalogNode } from "./market-catalogs.ts";
import { findPriorGovRequest, mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";

type Money = { amount: string; currencyCode: string };
type Price = { variantId: string; price: Money; compareAtPrice?: Money | null };
type ProductArgs = {
  priceListId: string;
  pricesToAdd?: { productId: string; price: Money; compareAtPrice?: Money | null }[] | null;
  pricesToDeleteByProductIds?: string[] | null;
};
type Args = { priceListId: string } & (
  | (ProductArgs & { byProduct: true })
  | { prices: Price[] }
  | { variantIds: string[] }
  | { pricesToAdd: Price[]; variantIdsToDelete: string[] }
);

async function productPlan(ctx: AdminGraphqlCtx, args: ProductArgs, currency: string) {
  const add = args.pricesToAdd ?? [];
  const remove = args.pricesToDeleteByProductIds ?? [];
  if (add.length > 250 || remove.length > 250) {
    throw new UserError(400, "Supply at most 250 products per list.", { field: add.length > 250 ? "pricesToAdd" : "pricesToDeleteByProductIds" });
  }
  const keys = [...add.map(p => p.productId), ...remove].map(id => parseTypedGid(id, "Product"));
  const rows = keys.length ? await ctx.db.select({ id: products.id, legacyId: products.legacyId }).from(products).where(and(
    eq(products.orgId, ctx.orgId), or(
      inArray(products.id, keys.flatMap(k => k?.kind === "uuid" ? [k.id] : [])),
      inArray(products.legacyId, keys.flatMap(k => k?.kind === "legacy" ? [k.legacyId] : [])),
    ),
  )) : [];
  const byLegacy = new Map(rows.map(p => [p.legacyId, p.id]));
  const byId = new Set(rows.map(p => p.id));
  const ids = keys.map((key, index) => {
    const id = key?.kind === "legacy" ? byLegacy.get(key.legacyId) : key?.id;
    if (!id || !byId.has(id)) {
      const field = index < add.length ? ["pricesToAdd", String(index), "productId"] : ["pricesToDeleteByProductIds", String(index - add.length)];
      throw new UserError(404, "Product does not exist.", { field, code: "PRODUCT_DOES_NOT_EXIST" });
    }
    return id;
  });
  const body = {
    pricesToAdd: add.map((row, i) => ({ ...row, productId: ids[i] })),
    pricesToDeleteByProductIds: ids.slice(add.length),
  };
  const { variantDigest } = await planProductPrices(ctx.db, ctx.orgId, body, currency);
  return { body, variantDigest };
}

async function plan(ctx: AdminGraphqlCtx, args: Args) {
  const list = parseTypedGid(args.priceListId, "PriceList");
  const [market] = list ? await ctx.db.select({ id: markets.id, currency: markets.currency, version: markets.version }).from(markets).where(and(
    eq(markets.orgId, ctx.orgId), eq(markets.isPrimary, false),
    list.kind === "uuid" ? eq(markets.id, list.id) : eq(markets.legacyId, list.legacyId),
  )) : [];
  if (!market) throw new UserError(404, "Price list not found.", { field: "priceListId", code: "PRICE_LIST_NOT_FOUND" });

  const target = { id: market.id, expectedVersion: market.version };
  const currency = market.currency.trim();
  if ("byProduct" in args) return { ...target, currency, ...await productPlan(ctx, args, currency) };
  const add = "prices" in args ? args.prices : "pricesToAdd" in args ? args.pricesToAdd : [];
  const remove = "variantIds" in args ? args.variantIds : "variantIdsToDelete" in args ? args.variantIdsToDelete : [];
  if (!add.length && !remove.length) {
    const field = "prices" in args ? "prices" : "variantIds" in args ? "variantIds" : "pricesToAdd";
    throw new UserError(400, "Supply at least one variant.", { field, code: "BLANK" });
  }
  if (add.length > 250 || remove.length > 250) throw new UserError(400, "Supply at most 250 variants per list.", { field: add.length > 250 ? "prices" : "variantIds" });

  // The governed actions store Shopify's numeric IDs even when the caller supplied native UUIDs.
  const keys = [...add.map(p => p.variantId), ...remove].map(raw => parseTypedGid(raw, "ProductVariant"));
  const uuids = keys.flatMap(k => k?.kind === "uuid" ? [k.id] : []);
  const rows = uuids.length ? await ctx.db.select({ id: variants.id, legacyId: variants.legacyId }).from(variants)
    .where(and(eq(variants.orgId, ctx.orgId), inArray(variants.id, uuids))) : [];
  const legacy = new Map(rows.map(v => [v.id, v.legacyId]));
  const ids = keys.map((key, index) => {
    const value = key?.kind === "uuid" ? legacy.get(key.id) : key?.legacyId;
    if (value === undefined) {
      const field = index < add.length ? ["prices", String(index), "variantId"] : ["variantIds", String(index - add.length)];
      throw new UserError(400, "A variant was not found.", { field, code: "VARIANT_NOT_FOUND" });
    }
    return adminGid("ProductVariant", value);
  });
  const prices = add.map((p, i) => ({ ...p, variantId: ids[i] }));
  const variantIds = ids.slice(add.length);
  if ("variantIds" in args) {
    parseVariantIds(variantIds);
    return { ...target, body: { variantIds } };
  }
  if ("prices" in args) {
    parsePrices(prices, currency);
    return { ...target, currency, body: { prices } };
  }
  const body = { pricesToAdd: prices, variantIdsToDelete: variantIds };
  parsePriceUpdate(body, currency);
  return { ...target, currency, body };
}

const errorCodes: Record<string, string> = {
  BLANK: "BLANK", VARIANT_NOT_FOUND: "VARIANT_NOT_FOUND", PRICE_NOT_FIXED: "PRICE_NOT_FIXED",
  PRICE_LIST_NOT_FOUND: "PRICE_LIST_NOT_FOUND", NOT_FOUND: "PRICE_LIST_NOT_FOUND",
  PRICES_TO_DELETE_PRICE_LIST_CURRENCY_MISMATCH: "PRICE_LIST_CURRENCY_MISMATCH",
  CURRENCY_CHANGED: "PRICE_LIST_CURRENCY_MISMATCH",
  PENDING_APPROVAL: "PENDING_APPROVAL", GOVERNANCE_DENIED: "GOVERNANCE_DENIED",
};

const productErrors: Record<string, string> = {
  NO_UPDATE_OPERATIONS_SPECIFIED: "NO_UPDATE_OPERATIONS_SPECIFIED", PRICE_LIMIT_EXCEEDED: "PRICE_LIMIT_EXCEEDED",
  PRICE_LIST_NOT_FOUND: "PRICE_LIST_DOES_NOT_EXIST", PRICE_LIST_DOES_NOT_EXIST: "PRICE_LIST_DOES_NOT_EXIST",
  DUPLICATE_ID_IN_INPUT: "DUPLICATE_ID_IN_INPUT", ID_MUST_BE_MUTUALLY_EXCLUSIVE: "ID_MUST_BE_MUTUALLY_EXCLUSIVE",
  PRICES_TO_DELETE_PRICE_LIST_CURRENCY_MISMATCH: "PRICES_TO_ADD_CURRENCY_MISMATCH",
  PRICES_TO_ADD_CURRENCY_MISMATCH: "PRICES_TO_ADD_CURRENCY_MISMATCH", PRODUCT_DOES_NOT_EXIST: "PRODUCT_DOES_NOT_EXIST",
  PENDING_APPROVAL: "PENDING_APPROVAL", GOVERNANCE_DENIED: "GOVERNANCE_DENIED",
};

function failure(args: Args, errors: GenericUserError[]) {
  return { userErrors: errors.map(({ field, message, code }) => {
    if ("byProduct" in args) return { field, message, code: productErrors[code] ?? null };
    if (field && "pricesToAdd" in args) {
      if (field[0] === "prices") field = ["pricesToAdd", ...field.slice(1)];
      if (field[0] === "variantIds") field = ["variantIdsToDelete", ...field.slice(1)];
    }
    return { field, message, code: errorCodes[code] ?? null };
  }) };
}

async function writtenProducts(ctx: AdminGraphqlCtx, ids: string[]) {
  if (!ids.length) return [];
  const rows = await ctx.db.select().from(products).where(and(eq(products.orgId, ctx.orgId), inArray(products.id, ids)));
  const byId = new Map(rows.map(row => [row.id, productNode(ctx, row)]));
  return ids.every(id => byId.has(id)) ? ids.map(id => byId.get(id)) : null;
}

async function mutate(_: unknown, args: Args, ctx: AdminGraphqlCtx) {
  const action = "variantIds" in args ? "cm.market.remove_prices" : "cm.market.set_prices";
  const field = ["priceListId"];
  try {
    const graphqlDigest = paramsDigest({ action, args });
    const prior = await findPriorGovRequest(ctx, action);
    if (prior && prior.graphqlDigest !== graphqlDigest) {
      throw new UserError(409, "The idempotency key was used with different parameters.", { field });
    }
    const params = prior ?? { graphqlDigest, ...await plan(ctx, args) };
    const result = await runGoverned(ctx, action, params, { field });
    if (!result.ok) return failure(args, result.userErrors);
    ctx.memo.clear();
    const priceList = () => resolveMarketCatalogNode(ctx, args.priceListId);
    if ("byProduct" in args) {
      const receipt = shownBody(result.result) as Awaited<ReturnType<typeof setProductPrices>>;
      return {
        priceList, userErrors: [],
        pricesToAddProducts: () => writtenProducts(ctx, receipt.added),
        pricesToDeleteProducts: () => writtenProducts(ctx, receipt.removed),
      };
    }
    const receipt = shownBody(result.result) as Partial<Awaited<ReturnType<typeof setMarketPrices>>>;
    const prices = () => receipt.prices?.map(row => priceListPriceNode(ctx, row));
    return {
      prices, pricesAdded: prices, deletedFixedPriceVariantIds: receipt.deletedFixedPriceVariantIds,
      priceList, userErrors: [],
    };
  } catch (error) {
    const errors = mapWriteError(error, field);
    if (!errors) throw error;
    return failure(args, errors);
  }
}

export const fixedPriceMutationResolvers = {
  priceListFixedPricesAdd: mutate,
  priceListFixedPricesDelete: mutate,
  priceListFixedPricesUpdate: mutate,
  priceListFixedPricesByProductUpdate: (_: unknown, args: ProductArgs, ctx: AdminGraphqlCtx) =>
    mutate(_, { ...args, byProduct: true }, ctx),
};
