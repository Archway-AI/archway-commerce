import { and, eq, inArray } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { markets, variants } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { shownBody } from "../governance/run.ts";
import { parsePrices, parsePriceUpdate, parseVariantIds, type setMarketPrices } from "../markets/admin.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { priceListPriceNode, resolveMarketCatalogNode } from "./market-catalogs.ts";
import { findPriorGovRequest, mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";

type Money = { amount: string; currencyCode: string };
type Price = { variantId: string; price: Money; compareAtPrice?: Money | null };
type Args = { priceListId: string } & (
  | { prices: Price[] }
  | { variantIds: string[] }
  | { pricesToAdd: Price[]; variantIdsToDelete: string[] }
);

async function plan(ctx: AdminGraphqlCtx, args: Args) {
  const list = parseTypedGid(args.priceListId, "PriceList");
  const [market] = list ? await ctx.db.select({ id: markets.id, currency: markets.currency }).from(markets).where(and(
    eq(markets.orgId, ctx.orgId), eq(markets.isPrimary, false),
    list.kind === "uuid" ? eq(markets.id, list.id) : eq(markets.legacyId, list.legacyId),
  )) : [];
  if (!market) throw new UserError(404, "Price list not found.", { field: "priceListId", code: "PRICE_LIST_NOT_FOUND" });

  const { id } = market;
  const currency = market.currency.trim();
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
    return { id, body: { variantIds } };
  }
  if ("prices" in args) {
    parsePrices(prices, currency);
    return { id, currency, body: { prices } };
  }
  const body = { pricesToAdd: prices, variantIdsToDelete: variantIds };
  parsePriceUpdate(body, currency);
  return { id, currency, body };
}

const errorCodes: Record<string, string> = {
  BLANK: "BLANK", VARIANT_NOT_FOUND: "VARIANT_NOT_FOUND", PRICE_NOT_FIXED: "PRICE_NOT_FIXED",
  PRICE_LIST_NOT_FOUND: "PRICE_LIST_NOT_FOUND", NOT_FOUND: "PRICE_LIST_NOT_FOUND",
  PRICES_TO_DELETE_PRICE_LIST_CURRENCY_MISMATCH: "PRICE_LIST_CURRENCY_MISMATCH",
  CURRENCY_CHANGED: "PRICE_LIST_CURRENCY_MISMATCH",
  PENDING_APPROVAL: "PENDING_APPROVAL", GOVERNANCE_DENIED: "GOVERNANCE_DENIED",
};

function failure(args: Args, errors: GenericUserError[]) {
  return { userErrors: errors.map(({ field, message, code }) => {
    if (field && "pricesToAdd" in args) {
      if (field[0] === "prices") field = ["pricesToAdd", ...field.slice(1)];
      if (field[0] === "variantIds") field = ["variantIdsToDelete", ...field.slice(1)];
    }
    return { field, message, code: errorCodes[code] ?? null };
  }) };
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
    const receipt = shownBody(result.result) as Partial<Awaited<ReturnType<typeof setMarketPrices>>>;
    const prices = () => receipt.prices?.map(row => priceListPriceNode(ctx, row));
    return {
      prices, pricesAdded: prices, deletedFixedPriceVariantIds: receipt.deletedFixedPriceVariantIds,
      priceList: () => resolveMarketCatalogNode(ctx, args.priceListId), userErrors: [],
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
};
