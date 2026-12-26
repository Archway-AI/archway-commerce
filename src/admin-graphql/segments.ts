// Customer segment queries are filter expressions. No text supplied by clients is executable SQL.
import { and, count, eq, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { UserError, WriteError } from "../admin/input.ts";
import { parseQueryAst, type QueryAst } from "../customer/segments.ts";
import { customerSegments as segments } from "../db/schema.ts";
import { gid, iso } from "../format.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import { CurrencyError } from "../money/currencies.ts";
import { fromMinor, toMinor } from "../money/money.ts";
import { countResult, type CountArgs, type SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { paginateInSql, type PageSort } from "./paging.ts";
import { loadShopRow } from "./queries.ts";
import { dateMatches, idMatches, searchInSql, textMatches } from "./sql-search.ts";

function invalid(message: string): never {
  throw new UserError(400, message, { field: "query" });
}

// Limit the grammar to predicates with an exact native representation. The native parser
// checks the final tree, including its subscription states, integer ranges and group sizes.
function parseQuery(source: string, currency: string): QueryAst {
  if (source.length > 8192) invalid("The segment query is too long.");
  const tokens: string[] = [];
  const input = source.trim();
  const token = /\s*([a-z_][a-z_0-9]*|\d+(?:\.\d+)?\b|'[^'\\\x00-\x1f]*'|>=|<=|[()=<>])/iy;
  while (token.lastIndex < input.length) {
    const match = token.exec(input);
    if (!match) invalid("Unsupported segment syntax.");
    tokens.push(match[1]);
  }
  let at = 0;
  const take = (word: string) => {
    if (tokens[at]?.toUpperCase() !== word) return false;
    at++;
    return true;
  };
  const literal = () => {
    const value = tokens[at++];
    if (!value?.startsWith("'") || value.length < 3) invalid("Expected a single-quoted string.");
    const inner = value.slice(1, -1);
    if (inner !== inner.trim()) invalid("Leading and trailing spaces in segment values are unsupported.");
    return inner;
  };

  function atom(depth: number): object {
    if (take("(")) {
      if (depth >= 4) invalid("Segment groups are nested too deeply.");
      const expression = disjunction(depth + 1);
      if (!take(")")) invalid("Expected a closing parenthesis.");
      return expression;
    }
    const field = tokens[at++]?.toLowerCase();
    if (field === "customer_tags") {
      const inverse = take("NOT");
      if (!take("CONTAINS")) invalid("Tags require CONTAINS or NOT CONTAINS.");
      return { field: "tag", op: inverse ? "not_has" : "has", value: literal() };
    }
    if (field === "email_subscription_status" || field === "sms_subscription_status") {
      if (!take("=")) invalid("Subscription status requires equality.");
      return { field: field === "email_subscription_status" ? "email_marketing_state" : "sms_marketing_state",
        op: "eq", value: literal().toLowerCase() };
    }
    const operator = tokens[at++];
    const number = tokens[at++];
    if (field === "number_of_orders") {
      if (!/^\d{1,16}$/.test(number)) invalid("Expected an integer order count.");
      const n = Number(number);
      if (!Number.isSafeInteger(n)) invalid("The order count is too large.");
      if (operator === "=") return { field: "orders_count", op: "eq", value: n };
      if (operator === ">" || operator === ">=") return { field: "orders_count", op: "gte", value: n + (operator === ">" ? 1 : 0) };
      if (operator === "<" || operator === "<=") return { field: "orders_count", op: "lte", value: n - (operator === "<" ? 1 : 0) };
    }
    if (field === "amount_spent" && (operator === ">=" || operator === "<=")) {
      if (!/^\d{1,19}(\.\d{1,2})?$/.test(number)) invalid("Expected a decimal amount.");
      return { field: "amount_spent_minor", op: operator === ">=" ? "gte" : "lte", value: String(toMinor(number, currency)) };
    }
    invalid("Unsupported segment filter or operator.");
  }

  function conjunction(depth: number): object {
    const predicates = [atom(depth)];
    while (take("AND")) predicates.push(atom(depth));
    return predicates.length === 1 ? predicates[0] : { combinator: "all", predicates };
  }

  function disjunction(depth: number): object {
    const predicates = [conjunction(depth)];
    while (take("OR")) predicates.push(conjunction(depth));
    return predicates.length === 1 ? predicates[0] : { combinator: "any", predicates };
  }

  try {
    const expression = disjunction(0);
    if (at !== tokens.length) invalid("Unexpected text after the segment filter.");
    return parseQueryAst("combinator" in expression ? expression : { combinator: "all", predicates: [expression] });
  } catch (error) {
    if (error instanceof UserError) throw error;
    if (error instanceof WriteError || error instanceof CurrencyError) invalid("Invalid segment value or group size.");
    throw error;
  }
}

function queryText(raw: unknown, currency: string) {
  function render(node: QueryAst["predicates"][number]): string {
    if ("combinator" in node) {
      return node.predicates.map((child) => "combinator" in child ? `(${render(child)})` : render(child))
        .join(node.combinator === "all" ? " AND " : " OR ");
    }
    switch (node.field) {
      case "tag":
        if (/['\\\x00-\x1f]/.test(node.value)) break;
        return `customer_tags ${node.op === "has" ? "CONTAINS" : "NOT CONTAINS"} '${node.value}'`;
      case "email_marketing_state":
        if (node.op === "in") break;
        return `email_subscription_status = '${node.value.toUpperCase()}'`;
      case "sms_marketing_state": return `sms_subscription_status = '${node.value.toUpperCase()}'`;
      case "orders_count": return `number_of_orders ${{ gte: ">=", eq: "=", lte: "<=" }[node.op]} ${node.value}`;
      case "amount_spent_minor": return `amount_spent ${node.op === "gte" ? ">=" : "<="} ${fromMinor(BigInt(node.value), currency)}`;
    }
    throw new GraphQLError("This native segment has no supported Shopify filter expression.", { extensions: { code: "UNSUPPORTED_SEGMENT_QUERY" } });
  }
  return render(parseQueryAst(raw));
}

function requirePersonalAccess(ctx: AdminGraphqlCtx) {
  if (!ctx.canReadPii) {
    throw new GraphQLError("Customer data access is required for segments.", { extensions: { code: "ACCESS_DENIED" } });
  }
}

async function currencyOf(ctx: AdminGraphqlCtx) {
  const shop = await loadShopRow(ctx);
  if (!shop) throw new UserError(404, "Shop not found.");
  return shop.currency.trim();
}

async function find(ctx: AdminGraphqlCtx, rawId: string) {
  const ref = parseTypedGid(rawId, "Segment");
  if (!ref) return null;
  const [row] = await ctx.db.select().from(segments).where(and(eq(segments.orgId, ctx.orgId),
    ref.kind === "uuid" ? eq(segments.id, ref.id) : eq(segments.legacyId, ref.legacyId)));
  return row ?? null;
}

function segmentNode(ctx: AdminGraphqlCtx, row: typeof segments.$inferSelect) {
  return {
    __typename: "Segment", id: gid("Segment", row.legacyId), name: row.name,
    createdAt: iso(row.createdAt), creationDate: iso(row.createdAt), lastEditDate: iso(row.updatedAt),
    query: async () => queryText(row.queryAst, await currencyOf(ctx)),
  };
}

export async function resolveSegmentNode(ctx: AdminGraphqlCtx, rawId: string) {
  requirePersonalAccess(ctx);
  const row = await find(ctx, rawId);
  return row ? segmentNode(ctx, row) : null;
}

function list(ctx: AdminGraphqlCtx, args: SearchPageArgs) {
  requirePersonalAccess(ctx);
  const scope = eq(segments.orgId, ctx.orgId);
  const filter = searchInSql(args.query, (field, op, value, prefix) => {
    switch (field) {
      case "id": return idMatches(segments.legacyId, segments.id, value, "Segment", op);
      case "created_at": return dateMatches(segments.createdAt, op, value);
      case "name": return textMatches(segments.name, value, prefix);
      default: throw new GraphQLError("Unsupported segment search filter.", { extensions: { code: "BAD_USER_INPUT" } });
    }
  }, (value, prefix) => textMatches(segments.name, value, prefix));
  const sort: PageSort = { columns: [segments.legacyId] };
  switch (args.sortKey ?? "CREATION_DATE") {
    case "ID": break;
    case "CREATION_DATE": sort.columns = [segments.createdAt, segments.legacyId]; break;
    case "LAST_EDIT_DATE": sort.columns = [segments.updatedAt, segments.legacyId]; break;
    case "RELEVANCE": {
      if (!args.query?.trim()) throw new GraphQLError("Relevance sorting requires a query.", { extensions: { code: "BAD_USER_INPUT" } });
      sort.columns = [sql`-ts_rank_cd(to_tsvector('simple', ${segments.name}), websearch_to_tsquery('simple', ${args.query}))`, segments.legacyId];
      break;
    }
  }
  return paginateInSql(ctx.db, segments, "Segment", scope, and(scope, filter), sort, args, (row) => segmentNode(ctx, row));
}

export const segmentQueryResolvers = {
  segment: (_p: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) => resolveSegmentNode(ctx, id),
  segments: (_p: unknown, args: SearchPageArgs, ctx: AdminGraphqlCtx) => list(ctx, args),
  segmentsCount: async (_p: unknown, args: CountArgs, ctx: AdminGraphqlCtx) => {
    requirePersonalAccess(ctx);
    const { limit = 10_000 } = args;
    if (limit != null && limit < 0) throw new GraphQLError("Count limit must be non-negative.", { extensions: { code: "BAD_USER_INPUT" } });
    const rows = ctx.db.select({ id: segments.id }).from(segments).where(eq(segments.orgId, ctx.orgId));
    if (limit != null) rows.limit(limit + 1);
    const [result] = await ctx.db.select({ n: count() }).from(rows.as("matching"));
    return countResult(result.n, args);
  },
};

type Args = { id?: string; name?: string | null; query?: string | null };

async function plan(ctx: AdminGraphqlCtx, args: Args, deleting: boolean) {
  const current = args.id == null ? null : await find(ctx, args.id);
  if (args.id != null && !current) throw new UserError(404, "Segment not found.", { field: "id" });
  const target = current ? { id: current.id, expectedVersion: current.version } : {};
  if (deleting) return target;
  if (args.name == null && args.query == null) throw new UserError(400, "Give a name or a query.", { field: "name" });
  if (args.name != null && (!args.name.trim() || args.name.trim().length > 120 || !args.name.isWellFormed() || args.name.includes("\0"))) {
    throw new UserError(400, "Name must contain 1 to 120 characters.", { field: "name" });
  }
  const currency = await currencyOf(ctx);
  if (current && args.query == null) queryText(current.queryAst, currency);
  return { ...target, body: {
    ...(args.name == null ? {} : { name: args.name.trim() }),
    ...(args.query == null ? {} : { queryAst: parseQuery(args.query, currency) }),
  } };
}

function mutate(action: "cm.customer_segment.create" | "cm.customer_segment.update" | "cm.customer_segment.delete") {
  const deleting = action === "cm.customer_segment.delete";
  const result = deleting ? "deletedSegmentId" : "segment";
  return async (_p: unknown, args: Args, ctx: AdminGraphqlCtx) => {
    requirePersonalAccess(ctx);
    const field = [deleting ? "id" : args.name != null ? "name" : "query"];
    try {
      const digest = paramsDigest(args);
      const prior = await findPriorGovRequest(ctx, action);
      const params: Params = prior?.graphqlDigest === digest ? prior : { graphqlDigest: digest, ...await plan(ctx, args, deleting) };
      const ran = await runGoverned(ctx, action, params, { field });
      if (!ran.ok) return { [result]: null, userErrors: ran.userErrors };
      const saved = shownBody(ran.result) as { segment: { legacyId: string } };
      const id = gid("Segment", saved.segment.legacyId);
      return { [result]: deleting ? id : await resolveSegmentNode(ctx, id), userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field);
      if (!userErrors) throw error;
      return { [result]: null, userErrors };
    }
  };
}

export const segmentMutationResolvers = {
  segmentCreate: mutate("cm.customer_segment.create"),
  segmentUpdate: mutate("cm.customer_segment.update"),
  segmentDelete: mutate("cm.customer_segment.delete"),
};
