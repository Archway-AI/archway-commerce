// Customer segment queries are filter expressions. No text supplied by clients is executable SQL.
import { and, asc, count, desc, eq, gte, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { UserError, WriteError } from "../admin/input.ts";
import { ordersCutoff } from "../apps/guard.ts";
import { parseQueryAst, segmentAudience, segmentMemberships, type QueryAst } from "../customer/segments.ts";
import { customers, customerSegments as segments, orders } from "../db/schema.ts";
import { gid, iso, money } from "../format.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import { CurrencyError } from "../money/currencies.ts";
import { fromMinor, toMinor } from "../money/money.ts";
import { countResult, type CountArgs, type SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { legacyIdFromString, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { ADMIN_DEFAULT_PAGE_SIZE, checkBound, checkInputSize, connection, cursorKey, paginateInSql, type PageArgs, type PageSort } from "./paging.ts";
import { customerNode, findCustomerByGid, loadShopRow } from "./queries.ts";
import { availableFilters, booleanFilters, valueSuggestions, type SuggestionArgs } from "./segments-discovery.ts";
import { dateMatches, idMatches, searchInSql, textMatches } from "./sql-search.ts";

function invalid(message: string): never {
  throw new UserError(400, message, { field: "query" });
}

const operators = { gte: ">=", gt: ">", eq: "=", ne: "!=", lt: "<", lte: "<=" };
const comparisons = new Map(Object.entries(operators).map(([op, token]) => [token, op]));

// Limit the grammar to predicates with an exact native representation. The native parser
// checks the final tree, including its subscription states, integer ranges and group sizes.
async function parseQuery(ctx: AdminGraphqlCtx, source: string, currency: string): Promise<QueryAst> {
  if (source.length > 8192) invalid("The segment query is too long.");
  const tokens: string[] = [];
  const input = source.trim();
  const token = /\s*(metafields\.[a-z0-9_-]+\.[a-z0-9_-]+|[a-z_][a-z_0-9]*|\d{4}-\d\d-\d\d\b|-\d+[dwmy]\b|\d+(?:\.\d+)?\b|'[^'\\\x00-\x1f]*'|>=|<=|!=|[(),=<>])/iy;
  while (token.lastIndex < input.length) {
    const match = token.exec(input);
    if (!match) invalid("Unsupported segment syntax.");
    tokens.push(match[1]);
  }
  const booleans = tokens.some(t => t.startsWith("metafields.")) ? await booleanFilters(ctx) : [];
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

  const comparison = () => comparisons.get(tokens[at++]) ?? invalid("Unsupported segment operator.");
  const amount = (value: string) => {
    if (!/^\d{1,19}(\.\d{1,3})?$/.test(value)) invalid("Expected a decimal amount.");
    return String(toMinor(value, currency));
  };
  const nullOperator = () => {
    const op = take("NOT") ? "ne" : "eq";
    if (!take("NULL")) invalid("Expected NULL or NOT NULL.");
    return op;
  };
  function dateCondition(field: string) {
    if (!take("BETWEEN")) return { field, op: comparison(), value: tokens[at++]?.toLowerCase() };
    const from = tokens[at++]?.toLowerCase();
    if (!take("AND")) invalid("Expected AND between dates.");
    const to = tokens[at++]?.toLowerCase();
    if (field === "date") return { field, op: "between", value: [from, to] };
    return { combinator: "all", predicates: [{ field, op: "gte", value: from }, { field, op: "lte", value: to }] };
  }

  function orderParameter() {
    const field = tokens[at++]?.toLowerCase();
    if (field === "date") return dateCondition(field);
    const op = comparison();
    const token = tokens[at++];
    if (field === "count" && /^\d{1,16}$/.test(token)) return { field, op, value: Number(token) };
    if (field === "amount" || field === "sum_amount") return { field, op, value: amount(token) };
    invalid("Invalid orders_placed parameter.");
  }

  function atom(depth: number): object {
    if (take("(")) {
      if (depth >= 4) invalid("Segment groups are nested too deeply.");
      const expression = disjunction(depth + 1);
      if (!take(")")) invalid("Expected a closing parenthesis.");
      return expression;
    }
    const name = tokens[at++];
    const field = name?.toLowerCase();
    if (field === "customer_email_domain" || field === "customer_language") {
      if (take("IS")) return { field, op: nullOperator(), value: null };
      return { field, op: comparison(), value: literal() };
    }
    if (field === "customer_added_date" || field === "first_order_date" || field === "last_order_date") {
      if (take("IS")) return { field, op: nullOperator(), value: null };
      return dateCondition(field);
    }
    if (booleans.some(f => f.queryName === name)) {
      if (!take("IS")) invalid("Boolean metafields require IS.");
      const [, namespace, key] = name.split(".");
      const boolean = take("TRUE") ? true : take("FALSE") ? false : null;
      return { field: "customer_metafield", op: boolean === null ? nullOperator() : "eq", value: { namespace, key, boolean } };
    }
    if (field === "orders_placed") {
      if (take("IS")) return { field, op: nullOperator() === "eq" ? "not_matches" : "matches", value: [] };
      const op = take("NOT") ? "not_matches" : "matches";
      if (!take("MATCHES") || !take("(")) invalid("Expected MATCHES followed by a parameter list.");
      const value = [];
      if (!take(")")) {
        do { value.push(orderParameter()); } while (take(","));
        if (!take(")")) invalid("Expected a closing parenthesis after order parameters.");
      }
      return { field, op, value };
    }
    if (field === "customer_tags") {
      if (take("IS")) return { field: "tag", op: nullOperator(), value: null };
      const inverse = take("NOT");
      if (!take("CONTAINS")) invalid("Tags require CONTAINS or NOT CONTAINS.");
      return { field: "tag", op: inverse ? "not_has" : "has", value: literal() };
    }
    if (field === "email_subscription_status" || field === "sms_subscription_status") {
      return { field: field === "email_subscription_status" ? "email_marketing_state" : "sms_marketing_state",
        op: comparison(), value: literal().toLowerCase() };
    }
    if (field !== "number_of_orders" && field !== "amount_spent") invalid("Unsupported segment filter.");
    const numeric = (op: string) => {
      const value = tokens[at++];
      if (field === "number_of_orders") {
        if (!/^\d{1,16}$/.test(value)) invalid("Expected an integer order count.");
        const n = Number(value);
        if (!Number.isSafeInteger(n)) invalid("The order count is too large.");
        if (op === "gt" && n < Number.MAX_SAFE_INTEGER) return { field: "orders_count", op: "gte", value: n + 1 };
        if (op === "lt" && n > 0) return { field: "orders_count", op: "lte", value: n - 1 };
        return { field: "orders_count", op, value: n };
      }
      return { field: "amount_spent_minor", op, value: amount(value) };
    };
    if (take("BETWEEN")) {
      const lower = numeric("gte");
      if (!take("AND")) invalid("Expected AND between numeric bounds.");
      return { combinator: "all", predicates: [lower, numeric("lte")] };
    }
    return numeric(comparison());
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
      case "customer_language":
      case "customer_email_domain":
      case "customer_added_date":
      case "first_order_date":
      case "last_order_date": {
        if (node.value === null) return `${node.field} IS ${node.op === "ne" ? "NOT " : ""}NULL`;
        const literal = node.field === "customer_language" || node.field === "customer_email_domain";
        return `${node.field} ${operators[node.op]} ${literal ? `'${node.value}'` : node.value}`;
      }
      case "customer_metafield": {
        const { namespace, key, boolean } = node.value;
        const value = boolean === null ? (node.op === "ne" ? "NOT NULL" : "NULL") : String(boolean).toUpperCase();
        return `metafields.${namespace}.${key} IS ${value}`;
      }
      case "orders_placed": {
        const parameters = node.value.map(p => {
          if (p.op === "between") return `date BETWEEN ${p.value[0]} AND ${p.value[1]}`;
          const value = p.field === "amount" || p.field === "sum_amount" ? fromMinor(BigInt(p.value), currency) : p.value;
          return `${p.field} ${operators[p.op]} ${value}`;
        });
        return `orders_placed ${node.op === "matches" ? "" : "NOT "}MATCHES (${parameters.join(", ")})`;
      }
      case "tag":
        if (node.value === null) return `customer_tags IS ${node.op === "ne" ? "NOT " : ""}NULL`;
        if (/['\\\x00-\x1f]/.test(node.value)) break;
        return `customer_tags ${node.op === "has" ? "CONTAINS" : "NOT CONTAINS"} '${node.value}'`;
      case "email_marketing_state":
        if (node.op === "in") break;
        return `email_subscription_status ${operators[node.op]} '${node.value.toUpperCase()}'`;
      case "sms_marketing_state": return `sms_subscription_status ${operators[node.op]} '${node.value.toUpperCase()}'`;
      case "orders_count": return `number_of_orders ${operators[node.op]} ${node.value}`;
      case "amount_spent_minor": return `amount_spent ${operators[node.op]} ${fromMinor(BigInt(node.value), currency)}`;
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

function badInput(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

type MembersArgs = SearchPageArgs & { segmentId?: string | null; queryId?: string | null; timezone?: string | null };

async function members(ctx: AdminGraphqlCtx, args: MembersArgs) {
  requirePersonalAccess(ctx);
  checkBound("first", args.first);
  checkBound("last", args.last);
  if (args.queryId != null) badInput("Asynchronous segment queries aren't supported.");
  let timezone: string | undefined;
  if (args.timezone != null) {
    if (/^[+-]/.test(args.timezone)) badInput("Invalid segment timezone.");
    try { timezone = new Intl.DateTimeFormat("en", { timeZone: args.timezone }).resolvedOptions().timeZone; }
    catch { badInput("Invalid segment timezone."); }
  }
  const currency = await currencyOf(ctx);
  const queries: QueryAst[] = [];
  if (args.segmentId != null) {
    const segment = await find(ctx, args.segmentId);
    if (!segment) badInput("Segment not found.");
    queries.push(parseQueryAst(segment.queryAst));
  }
  if (args.query != null) {
    try { queries.push(await parseQuery(ctx, args.query, currency)); }
    catch (error) {
      if (error instanceof UserError) badInput(error.message);
      throw error;
    }
  }
  const since = ordersCutoff(ctx.credential);
  const audience = ctx.db.$with("audience").as(segmentAudience(ctx.db, ctx.orgId, queries, since, timezone));
  const sort = () => {
    switch (args.sortKey ?? "created_at") {
      case "created_at": return sql`${audience.createdAt}`;
      case "first_order_date": return sql`coalesce(${audience.firstOrder}, '-infinity'::timestamptz)`;
      case "last_order_date": return sql`coalesce(${audience.lastOrder}, '-infinity'::timestamptz)`;
      case "number_of_orders": return sql`${audience.ordersCount}::bigint`;
      case "amount_spent": return sql`coalesce(${audience.spentMinor}::numeric, -1)`;
      default: return badInput("Unsupported member sort key.");
    }
  };
  const key = sort();
  const kind = "CustomerSegmentMember";
  const seek = (raw: string | null | undefined, less: boolean) => {
    if (raw == null) return undefined;
    const id = legacyIdFromString(cursorKey(kind, raw));
    if (id == null) badInput("Invalid segment member cursor.");
    return sql`(${key}, ${audience.legacyId}) ${less ? sql`<` : sql`>`}
      (select ${key}, ${audience.legacyId} from ${audience} where ${audience.legacyId} = ${id})`;
  };
  const fromEnd = args.first == null && args.last != null;
  const size = args.first ?? args.last ?? ADMIN_DEFAULT_PAGE_SIZE;
  const direction = Boolean(args.reverse) !== fromEnd ? desc : asc;
  const rows = await ctx.db.with(audience).select({
    customer: customers, ordersCount: audience.ordersCount, spentMinor: audience.spentMinor,
  }).from(audience).innerJoin(customers, and(eq(customers.orgId, ctx.orgId), eq(customers.id, audience.id)))
    .where(and(seek(args.after, Boolean(args.reverse)), seek(args.before, !args.reverse)))
    .orderBy(direction(key), direction(audience.legacyId)).limit(size + 1);
  const more = rows.length > size;
  if (more) rows.pop();
  if (fromEnd) rows.reverse();
  const trim = args.last == null ? 0 : Math.max(0, rows.length - args.last);
  const page = rows.slice(trim);

  // One batched lookup if the client asks for lastOrderId. The cutoff and exclusions match the segment evaluator.
  const lastOrders = async () => {
    const list = await ctx.db.selectDistinctOn([orders.customerId], { customerId: orders.customerId, legacyId: orders.legacyId })
      .from(orders).where(and(eq(orders.orgId, ctx.orgId), inArray(orders.customerId, page.map(row => row.customer.id)),
        ne(orders.status, "cancelled"), isNull(orders.cancelledAt), since ? gte(orders.createdAt, since) : undefined))
      .orderBy(orders.customerId, desc(orders.placedAt), desc(orders.legacyId));
    return new Map(list.map(order => [order.customerId, gid("Order", order.legacyId)]));
  };
  let latest: ReturnType<typeof lastOrders> | undefined;
  const result = connection(kind, page, row => String(row.customer.legacyId), ({ customer, ordersCount, spentMinor }) => ({
    ...customerNode(ctx, customer), __typename: kind, id: gid(kind, customer.legacyId),
    numberOfOrders: ordersCount, amountSpent: spentMinor == null ? null : money(spentMinor, currency),
    lastOrderId: async () => (await (latest ??= lastOrders())).get(customer.id) ?? null,
  }), Boolean(args.before) || (!fromEnd && more), Boolean(args.after) || (fromEnd && more) || trim > 0);

  const totals = async () => {
    const [row] = await ctx.db.with(audience).select({
      n: count(),
      orders: sql<string>`coalesce(sum(${audience.ordersCount}::numeric), 0)`,
      total: sql<string | null>`case when count(*) = count(${audience.spentMinor}) then coalesce(sum(${audience.spentMinor}::numeric), 0) end`,
    }).from(audience);
    return row;
  };
  let summary: ReturnType<typeof totals> | undefined;
  return {
    ...result, totalCount: async () => (await (summary ??= totals())).n,
    statistics: { attributeStatistics: async ({ attributeName }: { attributeName: string }) => {
      if (attributeName !== "amount_spent" && attributeName !== "number_of_orders") badInput("Unsupported segment statistic.");
      const row = await (summary ??= totals());
      if (attributeName === "amount_spent" && row.total == null) badInput("Shop currency conversion is unavailable.");
      const sum = attributeName === "amount_spent" ? Number(fromMinor(BigInt(row.total!), currency)) : Number(row.orders);
      return { sum, average: row.n === 0 ? 0 : sum / row.n };
    } },
  };
}

type MembershipArgs = { segmentIds: string[]; customerId: string };

async function membership(ctx: AdminGraphqlCtx, args: MembershipArgs) {
  requirePersonalAccess(ctx);
  checkInputSize("segmentIds", args.segmentIds.length);
  const customer = await findCustomerByGid(ctx, args.customerId);
  if (!customer || customer.redactedAt != null) badInput("Customer not found.");
  const ids = args.segmentIds.map(id => parseTypedGid(id, "Segment") ?? badInput("Invalid segment ID."));
  if (!ids.length) return { memberships: [] };
  const found = await ctx.db.select().from(segments).where(and(eq(segments.orgId, ctx.orgId), or(
    inArray(segments.id, ids.flatMap(ref => ref.kind === "uuid" ? [ref.id] : [])),
    inArray(segments.legacyId, ids.flatMap(ref => ref.kind === "legacy" ? [ref.legacyId] : [])),
  )));
  const byId = new Map(found.flatMap(row => [[row.id, row] as const, [String(row.legacyId), row] as const]));
  const requested = ids.map(ref => byId.get(ref.kind === "uuid" ? ref.id : String(ref.legacyId)) ?? badInput("Segment not found."));
  const flags = await segmentMemberships(ctx.db, ctx.orgId, customer.id, requested.map(row => parseQueryAst(row.queryAst)), ordersCutoff(ctx.credential));
  if (!flags) badInput("Customer not found.");
  return { memberships: requested.map((row, index) => ({ segmentId: gid("Segment", row.legacyId), isMember: flags[index] })) };
}

export const segmentQueryResolvers = {
  customerSegmentMembers: (_p: unknown, args: MembersArgs, ctx: AdminGraphqlCtx) => members(ctx, args),
  customerSegmentMembership: (_p: unknown, args: MembershipArgs, ctx: AdminGraphqlCtx) => membership(ctx, args),
  segmentFilters: (_p: unknown, args: PageArgs, ctx: AdminGraphqlCtx) => {
    requirePersonalAccess(ctx);
    return availableFilters(ctx, args);
  },
  segmentFilterSuggestions: (_p: unknown, args: PageArgs & { search: string }, ctx: AdminGraphqlCtx) => {
    requirePersonalAccess(ctx);
    return availableFilters(ctx, args);
  },
  segmentValueSuggestions: (_p: unknown, args: SuggestionArgs, ctx: AdminGraphqlCtx) => {
    requirePersonalAccess(ctx);
    return valueSuggestions(ctx, args);
  },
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
    ...(args.query == null ? {} : { queryAst: await parseQuery(ctx, args.query, currency) }),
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
