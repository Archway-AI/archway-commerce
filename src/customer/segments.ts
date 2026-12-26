import { and, asc, count, eq, gt, gte, ilike, inArray, isNotNull, isNull, lt, lte, ne, not, or, sql, type SQL } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { hasTag } from "../admin/list-filters.ts";
import type { Queryable } from "../db/client.ts";
import { customerAddresses, customers, orders, shops } from "../db/schema.ts";
import { numberAsMinor } from "../money/money.ts";
import { isCountryCode } from "./zones.ts";

type State = typeof customers.$inferSelect.smsMarketingState;
const numericComparisons = { eq, ne, gt, gte, lt, lte };
type Comparison = keyof typeof numericComparisons;
const comparison = (op: unknown): op is Comparison => typeof op === "string" && Object.hasOwn(numericComparisons, op);

type Predicate =
  | { field: "email_marketing_state" | "sms_marketing_state"; op: "eq"; value: State }
  | { field: "email_marketing_state"; op: "in"; value: State[] }
  | { field: "tag"; op: "has" | "not_has"; value: string }
  | { field: "tax_exempt"; op: "eq"; value: boolean }
  | { field: "orders_count"; op: Comparison; value: number }
  | { field: "amount_spent_minor"; op: Comparison; value: string | number }
  | { field: "last_order_days_ago"; op: "gte" | "lte"; value: number }
  | { field: "country_code" | "created_after" | "created_before"; op: "eq"; value: string }
  | { field: "search"; op: "contains"; value: string };

export type QueryAst = { combinator: "all" | "any"; predicates: (Predicate | QueryAst)[] };

const state = (v: unknown): v is State => v === "subscribed" || v === "not_subscribed" || v === "unsubscribed" || v === "pending";
const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const text = (v: unknown): v is string => typeof v === "string" && v.length <= 255 && !!v.trim() && !v.includes("\0") && v.isWellFormed();
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const invalid = (reason: string) => new WriteError(400, `Invalid queryAst: ${reason}`);

function timestamp(v: unknown): v is string {
  if (typeof v !== "string" || !/^(?!0000)\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?(?:Z|[+-](?:0\d|1[0-5]):[0-5]\d)$/.test(v)) return false;
  // Date.parse alone silently rolls February 30 into March.
  return Number.isFinite(Date.parse(v)) && new Date(v.slice(0, 10)).toISOString().startsWith(v.slice(0, 10));
}

function predicate(node: Record<string, unknown>): Predicate {
  const { field, op, value } = node;
  if (Object.keys(node).length !== 3 || !Object.hasOwn(node, "field") || !Object.hasOwn(node, "op") || !Object.hasOwn(node, "value")) {
    throw invalid("expected exactly field, op and value");
  }
  switch (field) {
    case "email_marketing_state":
      if (op === "in" && Array.isArray(value) && value.length >= 1 && value.length <= 4 && value.every(state)) return { field, op, value };
      if (op === "eq" && state(value)) return { field, op, value };
      break;
    case "sms_marketing_state":
      if (op === "eq" && state(value)) return { field, op, value };
      break;
    case "tag":
      if ((op === "has" || op === "not_has") && text(value)) return { field, op, value: value.trim() };
      break;
    case "tax_exempt":
      if (op === "eq" && typeof value === "boolean") return { field, op, value };
      break;
    case "orders_count":
      if (comparison(op) && integer(value)) return { field, op, value };
      break;
    case "amount_spent_minor":
      if (comparison(op) && (integer(value) || (typeof value === "string" && /^(0|[1-9]\d{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n))) return { field, op, value };
      break;
    case "last_order_days_ago":
      if ((op === "gte" || op === "lte") && integer(value)) return { field, op, value };
      break;
    case "country_code":
      if (op === "eq" && typeof value === "string" && /^[A-Za-z]{2}$/.test(value) && isCountryCode(value.toUpperCase())) return { field, op, value: value.toUpperCase() };
      break;
    case "created_after":
    case "created_before":
      if (op === "eq" && timestamp(value)) return { field, op, value };
      break;
    case "search":
      if (op === "contains" && text(value)) return { field, op, value: value.trim() };
      break;
    default: throw invalid("unknown field");
  }
  throw invalid(`invalid operator or value for ${field}`);
}

export function parseQueryAst(input: unknown): QueryAst {
  let leaves = 0;
  function group(node: unknown, depth: number): QueryAst {
    if (depth > 4) throw invalid("at most 4 levels of groups");
    if (!record(node) || Object.keys(node).length !== 2 || !Object.hasOwn(node, "combinator") || !Object.hasOwn(node, "predicates")) {
      throw invalid("expected exactly combinator and predicates");
    }
    const { combinator, predicates } = node;
    if (combinator !== "all" && combinator !== "any") throw invalid("combinator must be all or any");
    if (!Array.isArray(predicates) || !predicates.length || predicates.length > 20) throw invalid("expected 1 to 20 predicates");
    return { combinator, predicates: Array.from(predicates, child => {
      if (!record(child)) throw invalid("expected a predicate or group");
      if (Object.hasOwn(child, "combinator")) return group(child, depth + 1);
      if (++leaves > 20) throw invalid("at most 20 predicates across all groups");
      return predicate(child);
    }) };
  }
  return group(input, 1);
}

// Email currently records opt-in and opt-out decisions only. A customer without a
// decision is not_subscribed. Pending can match only once email supports it.
const emailState = sql<State>`case when ${customers.acceptsMarketing} then 'subscribed'
  when ${customers.marketingConsentAt} is not null then 'unsubscribed' else 'not_subscribed' end`;

function orderStats(db: Queryable, orgId: string, customerIds?: readonly string[], since?: Date | null) {
  // Non-cancelled order totals in the shop currency. If any conversion is
  // unavailable, spend is unknown, so neither threshold may match.
  const amount = sql`case when ${orders.currency} = ${shops.currency} then ${orders.totalMinor}
    when ${orders.shopCurrency} = ${shops.currency} then ${orders.shopTotalMinor} end`;
  return db.select({
    customerId: orders.customerId,
    n: count().as("order_count"),
    spent: sql`case when count(${amount}) = count(*) then sum(${amount}) end`.as("order_spend"),
    firstOrder: sql`min(${orders.placedAt})`.as("first_order"),
    lastOrder: sql`max(${orders.placedAt})`.as("last_order"),
    days: sql`floor(extract(epoch from (now() - max(${orders.placedAt}))) / 86400)`.as("days_ago"),
  }).from(orders).innerJoin(shops, eq(shops.orgId, orders.orgId))
    .where(and(
      eq(orders.orgId, orgId),
      since ? gte(orders.createdAt, since) : undefined,
      customerIds ? inArray(orders.customerId, [...customerIds]) : isNotNull(orders.customerId),
      ne(orders.status, "cancelled"),
      isNull(orders.cancelledAt),
    ))
    .groupBy(orders.customerId).as("stats");
}

function astUsesField(node: QueryAst | Predicate, fields: ReadonlySet<string>): boolean {
  if ("combinator" in node) return node.predicates.some((child) => astUsesField(child, fields));
  return fields.has(node.field);
}

const ORDER_FIELDS: ReadonlySet<string> = new Set(["orders_count", "amount_spent_minor", "last_order_days_ago"]);
const ADDRESS_FIELDS: ReadonlySet<string> = new Set(["country_code"]);

type Page = { first: number; offset: number; redacted: boolean };

function segmentExpressions(stats: ReturnType<typeof orderStats>, redacted: boolean) {
  const n = sql`coalesce(${stats.n}, 0)`;
  const spent = sql`case when ${stats.customerId} is null then 0 else ${stats.spent} end`;

  function compile(node: QueryAst | Predicate): SQL {
    if ("combinator" in node) {
      const conditions = node.predicates.map(compile);
      return (node.combinator === "all" ? and(...conditions) : or(...conditions))!;
    }
    const { field, op, value } = node;
    switch (field) {
      case "email_marketing_state": return op === "in" ? inArray(emailState, value) : eq(emailState, value);
      case "sms_marketing_state": return eq(customers.smsMarketingState, value);
      case "tag": {
        const tag = hasTag(value, customers.tags)!;
        return op === "has" ? tag : not(tag);
      }
      case "tax_exempt": return eq(customers.taxExempt, value);
      case "orders_count": return numericComparisons[op](n, value);
      case "amount_spent_minor": {
        const minor = typeof value === "number" ? numberAsMinor(value) : BigInt(value);
        return numericComparisons[op](spent, minor);
      }
      case "last_order_days_ago": return op === "gte" ? gte(stats.days, value) : lte(stats.days, value);
      case "country_code": return redacted ? sql`false` : eq(customerAddresses.countryCode, value);
      case "created_after": return gt(customers.createdAt, sql`${value}::timestamptz`);
      case "created_before": return lt(customers.createdAt, sql`${value}::timestamptz`);
      case "search": {
        if (redacted) return sql`false`;
        const pattern = `%${value.replace(/[\\%_]/g, "\\$&")}%`;
        return or(ilike(customers.email, pattern), ilike(sql`concat_ws(' ', ${customers.firstName}, ${customers.lastName})`, pattern))!;
      }
    }
  }

  return { compile, n, spent };
}

const defaultAddress = and(eq(customerAddresses.orgId, customers.orgId), eq(customerAddresses.customerId, customers.id), eq(customerAddresses.isDefault, true));

/** One evaluation of the customer's order history and default address for the entire batch. */
export async function segmentMemberships(db: Queryable, orgId: string, customerId: string, queries: QueryAst[], since: Date | null) {
  const stats = orderStats(db, orgId, [customerId], since);
  const { compile } = segmentExpressions(stats, false);
  const tests = queries.map(query => sql`coalesce(${compile(query)}, false)`);
  const base = db.select({ flags: sql<boolean[]>`array[${sql.join(tests, sql`, `)}]::boolean[]` }).from(customers);
  if (queries.some(query => astUsesField(query, ORDER_FIELDS))) base.leftJoin(stats, eq(stats.customerId, customers.id));
  if (queries.some(query => astUsesField(query, ADDRESS_FIELDS))) base.leftJoin(customerAddresses, defaultAddress);
  const [row] = await base.where(and(eq(customers.orgId, orgId), eq(customers.id, customerId), isNull(customers.redactedAt)));
  return row?.flags;
}

/** Only identifiers and numeric projections cross the audience boundary. Fetch personal data for the page alone. */
export function segmentAudience(db: Queryable, orgId: string, queries: QueryAst[], since: Date | null) {
  const stats = orderStats(db, orgId, undefined, since);
  const { compile, n, spent } = segmentExpressions(stats, false);
  const rows = db.select({
    id: customers.id, legacyId: customers.legacyId, createdAt: customers.createdAt,
    ordersCount: sql<string>`${n}::text`.as("orders_count"),
    spentMinor: sql<string | null>`(${spent})::text`.as("spent_minor"),
    firstOrder: stats.firstOrder, lastOrder: stats.lastOrder,
  }).from(customers).leftJoin(stats, eq(stats.customerId, customers.id));
  if (queries.some(query => astUsesField(query, ADDRESS_FIELDS))) rows.leftJoin(customerAddresses, defaultAddress);
  return rows.where(and(eq(customers.orgId, orgId), isNull(customers.redactedAt), ...queries.map(compile)));
}

export async function evaluateSegment(db: Queryable, orgId: string, ast: unknown, { first, offset, redacted }: Page) {
  const query = parseQueryAst(ast);
  const needsOrders = astUsesField(query, ORDER_FIELDS);
  const needsAddress = astUsesField(query, ADDRESS_FIELDS);
  const stats = orderStats(db, orgId);
  const { compile, n, spent } = segmentExpressions(stats, redacted);

  // Fast path: when no predicate references order metrics, skip aggregating the entire cm__orders table
  // and compute ordersCount / totalSpentMinor only for the returned page's customer IDs.
  if (!needsOrders) {
    const baseQuery = db.select({ id: customers.id }).from(customers);
    const joined = needsAddress
      ? baseQuery.leftJoin(customerAddresses, defaultAddress)
      : baseQuery;
    const matches = db.$with("matches").as(joined.where(and(eq(customers.orgId, orgId), isNull(customers.redactedAt), compile(query))));
    const total = db.select({ n: count().as("total") }).from(matches).as("totals");
    const page = db.select().from(matches).orderBy(asc(matches.id)).limit(first).offset(offset).as("page");
    const rows = await db.with(matches).select({
      total: total.n,
      id: customers.id, tags: customers.tags, taxExempt: customers.taxExempt, acceptsMarketing: customers.acceptsMarketing,
      marketingConsentSource: customers.marketingConsentSource, createdAt: customers.createdAt, version: customers.version,
      email: redacted ? sql<null>`null` : customers.email,
      firstName: redacted ? sql<null>`null` : customers.firstName,
      lastName: redacted ? sql<null>`null` : customers.lastName,
      note: redacted ? sql<null>`null` : customers.note,
    }).from(total).leftJoin(page, sql`true`).leftJoin(customers, and(eq(customers.orgId, orgId), eq(customers.id, page.id))).orderBy(asc(page.id));
    const pageIds = rows.map((r) => r.id).filter((id): id is string => Boolean(id));
    const pageStats = pageIds.length
      ? await db.select({
          customerId: orders.customerId,
          ordersCount: count(),
          totalSpentMinor: sql<string | null>`(case when count(case when ${orders.currency} = ${shops.currency} then ${orders.totalMinor} when ${orders.shopCurrency} = ${shops.currency} then ${orders.shopTotalMinor} end) = count(*) then sum(case when ${orders.currency} = ${shops.currency} then ${orders.totalMinor} when ${orders.shopCurrency} = ${shops.currency} then ${orders.shopTotalMinor} end) end)::text`,
        }).from(orders).innerJoin(shops, eq(shops.orgId, orders.orgId))
          .where(and(eq(orders.orgId, orgId), inArray(orders.customerId, pageIds), ne(orders.status, "cancelled"), isNull(orders.cancelledAt)))
          .groupBy(orders.customerId)
      : [];
    const byCustomer = new Map(pageStats.map((s) => [s.customerId!, { ordersCount: Number(s.ordersCount), totalSpentMinor: s.totalSpentMinor }]));
    return {
      total: rows[0].total,
      customers: rows.flatMap(({ total: _, ...customer }) => customer.id
        ? [{ ...customer, ...(byCustomer.get(customer.id) ?? { ordersCount: 0, totalSpentMinor: "0" }) }]
        : []),
    };
  }

  // A single snapshot gives the correct total even for an empty page. Only
  // materialize ids and metrics, then fetch the customer fields for this page.
  const baseOrderQuery = db.select({
    id: customers.id,
    ordersCount: n.mapWith(Number).as("orders_count"),
    totalSpentMinor: sql<string | null>`(${spent})::text`.as("total_spent_minor"),
  }).from(customers).leftJoin(stats, eq(stats.customerId, customers.id));
  const matches = db.$with("matches").as(
    (needsAddress
      ? baseOrderQuery.leftJoin(customerAddresses, defaultAddress)
      : baseOrderQuery
    ).where(and(eq(customers.orgId, orgId), isNull(customers.redactedAt), compile(query))),
  );
  const total = db.select({ n: count().as("total") }).from(matches).as("totals");
  const page = db.select().from(matches).orderBy(asc(matches.id)).limit(first).offset(offset).as("page");
  const rows = await db.with(matches).select({
    total: total.n,
    id: customers.id, tags: customers.tags, taxExempt: customers.taxExempt, acceptsMarketing: customers.acceptsMarketing,
    marketingConsentSource: customers.marketingConsentSource, createdAt: customers.createdAt, version: customers.version,
    email: redacted ? sql<null>`null` : customers.email,
    firstName: redacted ? sql<null>`null` : customers.firstName,
    lastName: redacted ? sql<null>`null` : customers.lastName,
    note: redacted ? sql<null>`null` : customers.note,
    ordersCount: page.ordersCount, totalSpentMinor: page.totalSpentMinor,
  }).from(total).leftJoin(page, sql`true`).leftJoin(customers, and(eq(customers.orgId, orgId), eq(customers.id, page.id))).orderBy(asc(page.id));
  return {
    total: rows[0].total,
    customers: rows.flatMap(({ total: _, ...customer }) => customer.id ? [customer] : []),
  };
}
