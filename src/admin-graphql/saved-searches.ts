import { and, eq, notInArray, or, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { userError } from "../admin/input.ts";
import { accessDenied } from "../apps/guard.ts";
import { satisfies, savedSearchScopes } from "../apps/scopes.ts";
import { searchReceipt } from "../content/saved-searches.ts";
import { savedSearches as searches } from "../db/schema.ts";
import { shownBody } from "../governance/run.ts";
import { catalogSnapshot } from "./catalog-lifecycle.ts";
import type { SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { mapWriteError, runGoverned } from "./mutations.ts";
import { paginateInSql, type PageSort } from "./paging.ts";
import { shopNode } from "./queries.ts";
import { parseSearchQuery, type SearchExpr } from "./search.ts";
import { searchInSql, textMatches } from "./sql-search.ts";

type Receipt = ReturnType<typeof searchReceipt>;
type Operation = "create" | "update" | "delete";
type Input = { id?: string; resourceType?: string; name?: string | null; query?: string | null };
const action = "cm.saved_search.manage";

function authorize(ctx: AdminGraphqlCtx, resource: string, write = false) {
  const scopes = savedSearchScopes(resource);
  if (!scopes) throw userError(400, ["input", "resourceType"], "Unsupported search resource.", "INVALID");
  const need = write ? scopes : scopes.map(scope => scope.replace(/^write_/, "read_"));
  if (ctx.credential.app && !satisfies(ctx.credential.app.scopes, need)) throw accessDenied("savedSearch", need);
  if ((resource === "ORDER" || resource === "DRAFT_ORDER") && !ctx.canReadPii) {
    throw new GraphQLError("Customer data access is required for order searches.", { extensions: { code: "ACCESS_DENIED" } });
  }
}

function node(saved: Receipt) {
  const { name, query } = saved.savedSearchText;
  const filters: { key: string; value: string }[] = [];
  const terms: string[] = [];
  function visit(expr: SearchExpr | null, negative = false): void {
    if (!expr) return;
    if (expr.kind === "not") return visit(expr.expr, !negative);
    if (expr.kind === "and" || expr.kind === "or") {
      visit(expr.left, negative);
      visit(expr.right, negative);
      return;
    }
    const sign = negative ? "-" : "";
    const value = expr.value + (expr.prefix ? "*" : "");
    if (expr.kind === "term") terms.push(sign + value);
    else filters.push({ key: sign + expr.field, value: (expr.op === "=" ? "" : expr.op) + value });
  }
  visit(parseSearchQuery(query));
  return {
    __typename: "SavedSearch", id: adminGid("SavedSearch", saved.legacyId), legacyResourceId: saved.legacyId,
    name, query, resourceType: saved.resourceType, createdAt: saved.createdAt, filters, searchTerms: terms.join(" "),
  };
}

async function find(ctx: AdminGraphqlCtx, rawId: string) {
  const key = parseTypedGid(rawId, "SavedSearch");
  if (!key) return;
  const [row] = await ctx.db.select().from(searches).where(and(eq(searches.orgId, ctx.orgId),
    key.kind === "uuid" ? eq(searches.id, key.id) : eq(searches.legacyId, key.legacyId)));
  return row;
}

export async function resolveSavedSearchNode(ctx: AdminGraphqlCtx, id: string) {
  const row = await find(ctx, id);
  if (!row) return null;
  authorize(ctx, row.resourceType);
  return node(searchReceipt(row));
}

export async function savedQuery(ctx: AdminGraphqlCtx, id: string, resource: string) {
  authorize(ctx, resource);
  const row = await find(ctx, id);
  return row?.resourceType === resource ? row.query : undefined;
}

const resources: Record<string, string> = {
  products: "PRODUCT", productVariants: "PRODUCT", productsCount: "PRODUCT", includedProducts: "PRODUCT", includedProductsCount: "PRODUCT",
  collections: "COLLECTION", collectionsCount: "COLLECTION", discountNodes: "PRICE_RULE", discountNodesCount: "PRICE_RULE",
  files: "FILE", codes: "DISCOUNT_REDEEM_CODE", draftOrders: "DRAFT_ORDER", draftOrdersCount: "DRAFT_ORDER", inventoryTransfers: "INVENTORY_TRANSFER",
  orders: "ORDER", ordersCount: "ORDER", pages: "PAGE", urlRedirects: "URL_REDIRECT", urlRedirectsCount: "URL_REDIRECT",
};

function invalid(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

export async function expandSavedQuery(ctx: AdminGraphqlCtx, field: string, args: Record<string, unknown>) {
  const { savedSearchId, ...rest } = args;
  if (args.query != null) invalid("Choose either query or savedSearchId.");
  const resource = resources[field];
  if (!resource || typeof savedSearchId !== "string") invalid("Saved searches are unavailable for this resource.");
  const query = await savedQuery(ctx, savedSearchId, resource);
  if (!query) invalid("Saved search not found for this resource.");
  // PRODUCT searches refer to a product's title, ID and handle even on the variants connection.
  return field === "productVariants" ? { ...rest, parentQuery: query } : { ...rest, query };
}

function list(resource: string, method?: "automatic" | "code") {
  return (_parent: unknown, args: SearchPageArgs, ctx: AdminGraphqlCtx) => {
    authorize(ctx, resource);
    // The two discount lists share PRICE_RULE. Exclude searches that name only the other method.
    const other = method === "code" ? "automatic" : "code";
    const scope = and(eq(searches.orgId, ctx.orgId), eq(searches.resourceType, resource),
      method && notInArray(sql`lower(trim(${searches.query}))`, [`method:${other}`, `method:"${other}"`, `method:'${other}'`]))!;
    const match = searchInSql(args.query, (key, op, value, prefix) => {
      if (op !== "=" || !["name", "query", "code"].includes(key)) invalid("Unsupported saved search filter.");
      return textMatches(key === "name" ? searches.name : searches.query, value, prefix);
    }, (value, prefix) => or(textMatches(searches.name, value, prefix), textMatches(searches.query, value, prefix)));
    const sort: PageSort = { columns: [searches.legacyId] };
    if (args.sortKey === "CREATED_AT") sort.columns.unshift(searches.createdAt);
    if (args.sortKey === "CODE") sort.columns.unshift(searches.query);
    if (args.sortKey === "RELEVANCE") {
      if (!args.query?.trim()) invalid("Relevance requires a query.");
      sort.columns.unshift(sql`strpos(lower(${searches.query}), lower(${args.query})) = 0`);
    }
    return paginateInSql(ctx.db, searches, "SavedSearch", scope, and(scope, match), sort, args, row => node(searchReceipt(row)));
  };
}

export const savedSearchQueryResolvers = {
  automaticDiscountSavedSearches: list("PRICE_RULE", "automatic"),
  codeDiscountSavedSearches: list("PRICE_RULE", "code"),
  collectionSavedSearches: list("COLLECTION"),
  discountRedeemCodeSavedSearches: list("DISCOUNT_REDEEM_CODE"),
  draftOrderSavedSearches: list("DRAFT_ORDER"),
  fileSavedSearches: list("FILE"),
  orderSavedSearches: list("ORDER"),
  productSavedSearches: list("PRODUCT"),
  urlRedirectSavedSearches: list("URL_REDIRECT"),
};

async function plan(ctx: AdminGraphqlCtx, operation: Operation, input: Input) {
  const current = input.id == null ? undefined : await find(ctx, input.id);
  if (operation !== "create" && !current) throw userError(404, ["input", "id"], "Saved search not found.", "INVALID");
  const resourceType = current?.resourceType ?? input.resourceType!;
  authorize(ctx, resourceType, true);
  if (input.query != null) {
    try {
      if (!parseSearchQuery(input.query)) invalid("Empty query.");
    } catch {
      throw userError(400, ["input", "query"], "Enter a valid search query of up to 1000 characters.", "INVALID");
    }
  }
  const savedSearchText = { ...(input.name != null ? { name: input.name } : {}), ...(input.query != null ? { query: input.query } : {}) };
  return { body: {
    operation, resourceType, ...(current ? { id: current.id, expectedVersion: current.version } : {}),
    ...(operation === "delete" ? {} : { savedSearchText }),
  } };
}

function mutate(operation: Operation) {
  return async (_parent: unknown, { input }: { input: Input }, ctx: AdminGraphqlCtx) => {
    const extra = operation === "delete" ? { shop: await shopNode(ctx) } : {};
    const field = ["input"];
    try {
      const params = await catalogSnapshot(ctx, action, { operation, input }, () => plan(ctx, operation, input));
      authorize(ctx, (params.body as { resourceType: string }).resourceType, true);
      const ran = await runGoverned(ctx, action, params, { field });
      if (!ran.ok) return { ...extra, userErrors: ran.userErrors };
      const result = shownBody(ran.result) as { savedSearch: Receipt; deletedLegacyId: string };
      ctx.memo.clear();
      return operation === "delete"
        ? { ...extra, deletedSavedSearchId: adminGid("SavedSearch", result.deletedLegacyId), userErrors: [] }
        : { savedSearch: node(result.savedSearch), userErrors: [] };
    } catch (e) {
      const userErrors = mapWriteError(e, field);
      if (!userErrors) throw e;
      return { ...extra, userErrors };
    }
  };
}

export const savedSearchMutationResolvers = {
  savedSearchCreate: mutate("create"),
  savedSearchUpdate: mutate("update"),
  savedSearchDelete: mutate("delete"),
};
