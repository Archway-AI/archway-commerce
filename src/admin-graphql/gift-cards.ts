import { and, count, eq, getTableColumns, inArray, or, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { UserError } from "../admin/input.ts";
import { giftCards, orderGiftCards } from "../db/schema.ts";
import { gid } from "../format.ts";
import { parseExpiresOn, parseNote, presentGiftCard, spendable } from "../giftcards/store.ts";
import type { GiftCard } from "../giftcards/store.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { personalFilter } from "../governance/pii.ts";
import type { Params } from "../governance/port.ts";
import { rateMemo, shopMarkets, unpackMarkets } from "../markets/store.ts";
import { CURRENCIES } from "../money/currencies.ts";
import { countResult } from "./connections.ts";
import type { CountArgs, SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { once } from "./context.ts";
import { parseMoneyToMinor, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import type { GenericUserError } from "./mutations.ts";
import { paginateInSql } from "./paging.ts";
import type { PageSort } from "./paging.ts";
import { resolveNodeById } from "./queries.ts";
import { dateMatches, idMatches, searchInSql, textMatches } from "./sql-search.ts";

// Keep bearer material, internal keys and private notes out of the query result itself.
function projection(ctx: AdminGraphqlCtx) {
  return {
    codeSha256: sql<string>`''`, applicationKey: sql<string>`''`, issuedBy: sql<string>`''`,
    ...(!ctx.canReadPii ? { note: sql<string | null>`null` } : {}),
  };
}

async function findCard(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseTypedGid(rawId, "GiftCard");
  if (!id) return null;
  const target = id.kind === "legacy" ? eq(giftCards.legacyId, id.legacyId) : eq(giftCards.id, id.id);
  const [card] = await ctx.db.select({ ...getTableColumns(giftCards), ...projection(ctx) }).from(giftCards)
    .where(and(eq(giftCards.orgId, ctx.orgId), target));
  return card ?? null;
}

// Checkout requires a currency match. Markets without a current rate fall back to the shop currency.
function activeCurrencies(ctx: AdminGraphqlCtx) {
  return once(ctx, "gift-card-currencies", async () => {
    const [shop] = await shopMarkets(ctx.db, ctx.orgId);
    if (!shop) return new Set<string>();
    const currencies = new Set([shop.currency]);
    const rates = rateMemo(shop.currency, shop.rates);
    for (const market of unpackMarkets(shop.markets)) {
      if (market.enabled && !market.isPrimary && market.countries.length && rates.get(`${shop.currency}/${market.currency}`)) {
        currencies.add(market.currency);
      }
    }
    return currencies;
  });
}

function cardNode(ctx: AdminGraphqlCtx, card: GiftCard) {
  const shown = presentGiftCard(card);
  return {
    __typename: "GiftCard",
    id: shown.admin_graphql_api_id,
    lastCharacters: shown.lastCharacters,
    maskedCode: shown.maskedCode,
    initialValue: shown.initialValue,
    balance: shown.balance,
    enabled: shown.enabled,
    isRedeemable: async () => spendable(card, new Date()) && (await activeCurrencies(ctx)).has(card.currency.trim()),
    crossCurrencyRedemptionStrategy: "NONE",
    note: ctx.canReadPii ? shown.note : null,
    expiresOn: shown.expiresOn,
    deactivatedAt: shown.deactivatedAt,
    createdAt: shown.createdAt,
    updatedAt: shown.updatedAt,
    order: async () => {
      const [link] = await ctx.db.select({ orderId: orderGiftCards.orderId }).from(orderGiftCards)
        .where(and(eq(orderGiftCards.orgId, ctx.orgId), eq(orderGiftCards.giftCardId, card.id)));
      return link ? resolveNodeById(ctx, gid("Order", link.orderId)) : null;
    },
  };
}

export async function resolveGiftCardNode(ctx: AdminGraphqlCtx, rawId: string) {
  const card = await findCard(ctx, rawId);
  return card ? cardNode(ctx, card) : null;
}

function unsupported(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

const wholeCurrencies = [...CURRENCIES.values()].filter(c => c.exponent === 0).map(c => c.code);

function giftCardFilter(ctx: AdminGraphqlCtx, args: CountArgs) {
  if (args.savedSearchId != null) unsupported("Saved searches are unavailable for gift cards.");
  const search = searchInSql(args.query, (field, op, value, prefix) => {
    switch (field) {
      case "id": return idMatches(giftCards.legacyId, giftCards.id, value, "GiftCard", op);
      case "created_at": return dateMatches(giftCards.createdAt, op, value);
      case "updated_at": return dateMatches(giftCards.updatedAt, op, value);
      // The stored timestamp is exclusive. The public date is inclusive.
      case "expires_on": return dateMatches(sql`${giftCards.expiresAt} - interval '24 hours'`, op, value);
      case "note": return personalFilter(ctx.canReadPii, textMatches(giftCards.note, value, prefix));
      case "balance_status":
        switch (value.toLowerCase()) {
          case "empty": return eq(giftCards.balanceMinor, 0n);
          case "full": return eq(giftCards.balanceMinor, giftCards.initialMinor);
          case "partial": return sql`${giftCards.balanceMinor} > 0 and ${giftCards.balanceMinor} < ${giftCards.initialMinor}`;
          case "full_or_partial": return sql`${giftCards.balanceMinor} > 0`;
          default: unsupported("Unsupported gift card balance status.");
        }
      case "initial_value": {
        if (!/^\d+(\.\d{1,2})?$/.test(value)) unsupported("Use a decimal initial value.");
        const cents = parseMoneyToMinor(value, "CAD");
        return sql`${giftCards.initialMinor} ${sql.raw(op)} case when ${inArray(giftCards.currency, wholeCurrencies)}
          then ${value}::numeric else ${String(cents)}::numeric end`;
      }
      case "status":
        switch (value.toLowerCase()) {
          case "disabled": return eq(giftCards.status, "disabled");
          case "enabled": return eq(giftCards.status, "active");
          case "expired": return sql`${giftCards.expiresAt} <= now()`;
          default: unsupported("Unsupported gift card status.");
        }
      default: unsupported(`Unsupported gift card filter: ${field}.`);
    }
  }, (value, prefix) => or(
    textMatches(giftCards.lastCharacters, value, prefix),
    personalFilter(ctx.canReadPii, textMatches(giftCards.note, value, prefix)),
  ));
  return and(eq(giftCards.orgId, ctx.orgId), search);
}

const sortColumns: Record<string, SQLWrapper> = {
  BALANCE: giftCards.balanceMinor, INITIAL_VALUE: giftCards.initialMinor,
  CREATED_AT: giftCards.createdAt, UPDATED_AT: giftCards.updatedAt,
  DISABLED_AT: sql`coalesce(${giftCards.disabledAt}, 'infinity'::timestamptz)`,
  EXPIRES_ON: sql`coalesce(${giftCards.expiresAt}, 'infinity'::timestamptz)`,
};

export const giftCardQueryResolvers = {
  giftCard: (_parent: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) => resolveGiftCardNode(ctx, id),
  giftCards: (_parent: unknown, args: SearchPageArgs & CountArgs, ctx: AdminGraphqlCtx) => {
    const column = sortColumns[args.sortKey ?? ""];
    if (args.sortKey && args.sortKey !== "ID" && !column) unsupported(`Unsupported gift card sort key: ${args.sortKey}.`);
    const sort: PageSort = { columns: column ? [column, giftCards.legacyId] : [giftCards.legacyId] };
    return paginateInSql(ctx.db, giftCards, "GiftCard", eq(giftCards.orgId, ctx.orgId), giftCardFilter(ctx, args), sort, args,
      card => cardNode(ctx, card), projection(ctx));
  },
  giftCardsCount: async (_parent: unknown, args: CountArgs, ctx: AdminGraphqlCtx) => {
    const { limit = 10_000 } = args;
    if (limit != null && limit < 0) unsupported("Count limit must be non-negative.");
    const rows = ctx.db.select({ id: giftCards.id }).from(giftCards).where(giftCardFilter(ctx, args));
    if (limit != null) rows.limit(limit + 1);
    const [result] = await ctx.db.select({ n: count() }).from(rows.as("matching"));
    return countResult(result.n, args);
  },
};

type Args = { id: string; input?: { expiresOn?: string | null; note?: string | null } };
type Action = "cm.gift_card.update" | "cm.gift_card.disable";

async function prepare(ctx: AdminGraphqlCtx, args: Args) {
  const current = await findCard(ctx, args.id);
  if (!current) throw new UserError(404, "Gift card not found.", { field: "id", code: "GIFT_CARD_NOT_FOUND" });
  const target = { id: current.id, expectedVersion: current.version };
  if (!args.input) return target;
  const patch: { note?: string | null; expiresAt?: string | null } = {};
  if (args.input.note !== undefined) patch.note = parseNote(args.input.note, "input.note");
  if (args.input.expiresOn !== undefined) {
    const value = args.input.expiresOn;
    const expires = parseExpiresOn(value, "input.expiresOn");
    if (expires && value && !/^\d{4}-(0[1-9]|1[0-2])-/.test(value)) {
      throw new UserError(400, "Invalid expiration date.", { field: "input.expiresOn" });
    }
    patch.expiresAt = expires?.toISOString() ?? null;
  }
  if (!Object.keys(patch).length) throw new UserError(400, "Supply note or expiresOn.", { field: "input" });
  return { ...target, patch };
}

const deactivateCodes = new Set(["GIFT_CARD_NOT_FOUND", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);

function mutation(action: Action) {
  return async (_parent: unknown, args: Args, ctx: AdminGraphqlCtx) => {
    const field = args.input ? ["input"] : ["id"];
    const failed = (errors: GenericUserError[]) => ({
      giftCard: null,
      userErrors: errors.map(error => ({ ...error, code: deactivateCodes.has(error.code) ? error.code : null })),
    });
    try {
      if (args.input?.note !== undefined && !ctx.canReadPii) {
        throw new UserError(403, "Customer data access is required.", { field: "input.note" });
      }
      const graphqlDigest = paramsDigest(args);
      const prior = await findPriorGovRequest(ctx, action);
      const params: Params = prior?.graphqlDigest === graphqlDigest ? prior : { graphqlDigest, ...await prepare(ctx, args) };
      const ran = await runGoverned(ctx, action, params, { field });
      if (!ran.ok) return failed(ran.userErrors);
      const giftCard = await resolveGiftCardNode(ctx, gid("GiftCard", params.id as string));
      return { giftCard, userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, field);
      if (!errors) throw error;
      return failed(errors);
    }
  };
}

export const giftCardMutationResolvers = {
  giftCardUpdate: mutation("cm.gift_card.update"),
  giftCardDeactivate: mutation("cm.gift_card.disable"),
};
