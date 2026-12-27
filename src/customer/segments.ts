import { and, asc, count, eq, gt, gte, ilike, inArray, isNotNull, isNull, lt, lte, ne, not, or, sql, type SQL } from "drizzle-orm";
import { WriteError } from "../admin/input.ts";
import { hasTag } from "../admin/list-filters.ts";
import type { Queryable } from "../db/client.ts";
import { customerAddresses, customers, metafieldDefinitions, metafields, orders, shops } from "../db/schema.ts";
import { numberAsMinor } from "../money/money.ts";
import { isCountryCode } from "./zones.ts";

type State = typeof customers.$inferSelect.smsMarketingState;
const numericComparisons = { eq, ne, gt, gte, lt, lte };
type Comparison = keyof typeof numericComparisons;
const comparison = (op: unknown): op is Comparison => typeof op === "string" && Object.hasOwn(numericComparisons, op);

type OrderParameter =
  | { field: "count"; op: Comparison; value: number }
  | { field: "amount"; op: Comparison; value: string }
  | { field: "sum_amount"; op: Comparison; value: string }
  | { field: "date"; op: Comparison; value: string }
  | { field: "date"; op: "between"; value: [string, string] };
type OrderEvent = { field: "orders_placed"; op: "matches" | "not_matches"; value: OrderParameter[] };

type Predicate =
  | OrderEvent
  | { field: "customer_email_domain" | "customer_language"; op: "eq" | "ne"; value: string | null }
  | { field: "customer_added_date" | "first_order_date" | "last_order_date"; op: Comparison; value: string | null }
  | { field: "customer_metafield"; op: "eq" | "ne"; value: { namespace: string; key: string; boolean: boolean | null } }
  | { field: "email_marketing_state" | "sms_marketing_state"; op: "eq" | "ne"; value: State }
  | { field: "email_marketing_state"; op: "in"; value: State[] }
  | { field: "tag"; op: "has" | "not_has"; value: string }
  | { field: "tag"; op: "eq" | "ne"; value: null }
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

const minorAmount = (v: unknown): v is string => typeof v === "string" && /^(0|[1-9]\d{0,18})$/.test(v) && BigInt(v) <= 9223372036854775807n;
const dateValue = (v: unknown): v is string => typeof v === "string" && (
  /^(today|yesterday|-\d{1,6}d|-\d{1,5}w|-\d{1,4}m|-\d{1,3}y)$/.test(v) || (v.length === 10 && timestamp(v + "T00:00Z"))
);

export function booleanMetafieldName(namespace: string, key: string) {
  if (!/^[a-zA-Z0-9_-]{1,255}$/.test(namespace) || /^app--/i.test(namespace) || !/^[a-zA-Z0-9_-]{1,64}$/.test(key)) return null;
  return `metafields.${namespace}.${key}`;
}

function orderParameter(raw: unknown): OrderParameter {
  if (!record(raw) || Object.keys(raw).length !== 3) throw invalid("invalid order parameter");
  const { field, op, value } = raw;
  if (field === "date" && op === "between" && Array.isArray(value) && value.length === 2 && dateValue(value[0]) && dateValue(value[1])) {
    return { field, op, value: [value[0], value[1]] };
  }
  if (comparison(op)) {
    if (field === "date" && dateValue(value)) return { field, op, value };
    if (field === "count" && integer(value)) return { field, op, value };
    if ((field === "amount" || field === "sum_amount") && minorAmount(value)) return { field, op, value };
  }
  throw invalid("invalid order parameter");
}

function predicate(node: Record<string, unknown>): Predicate {
  const { field, op, value } = node;
  if (Object.keys(node).length !== 3 || !Object.hasOwn(node, "field") || !Object.hasOwn(node, "op") || !Object.hasOwn(node, "value")) {
    throw invalid("expected exactly field, op and value");
  }
  switch (field) {
    case "orders_placed":
      if ((op === "matches" || op === "not_matches") && Array.isArray(value) && value.length <= 4) {
        const params = Array.from(value, orderParameter);
        if (new Set(params.map(p => p.field)).size === params.length) return { field, op, value: params };
      }
      break;
    case "customer_metafield":
      if ((op === "eq" || op === "ne") && record(value) && Object.keys(value).length === 3) {
        const { namespace, key, boolean } = value;
        if (typeof namespace === "string" && typeof key === "string" && booleanMetafieldName(namespace, key)
          && (boolean === null || (op === "eq" && typeof boolean === "boolean"))) return { field, op, value: { namespace, key, boolean } };
      }
      break;
    case "customer_email_domain":
    case "customer_language": {
      const pattern = field === "customer_language" ? /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i : /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
      if ((op === "eq" || op === "ne") && (value === null || (text(value) && pattern.test(value)))) return { field, op, value };
      break;
    }
    case "customer_added_date":
    case "first_order_date":
    case "last_order_date":
      if (comparison(op) && (dateValue(value) || (field !== "customer_added_date" && value === null && (op === "eq" || op === "ne")))) return { field, op, value };
      break;
    case "email_marketing_state":
      if (op === "in" && Array.isArray(value) && value.length >= 1 && value.length <= 4 && value.every(state)) return { field, op, value };
      if ((op === "eq" || op === "ne") && state(value)) return { field, op, value };
      break;
    case "sms_marketing_state":
      if ((op === "eq" || op === "ne") && state(value)) return { field, op, value };
      break;
    case "tag":
      if ((op === "eq" || op === "ne") && value === null) return { field, op, value };
      if ((op === "has" || op === "not_has") && text(value)) return { field, op, value: value.trim() };
      break;
    case "tax_exempt":
      if (op === "eq" && typeof value === "boolean") return { field, op, value };
      break;
    case "orders_count":
      if (comparison(op) && integer(value)) return { field, op, value };
      break;
    case "amount_spent_minor":
      if (comparison(op) && (integer(value) || minorAmount(value))) return { field, op, value };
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

function calendarDate(value: string, zone: SQL): SQL {
  const today = sql`(now() at time zone ${zone})::date`;
  if (value === "today") return today;
  if (value === "yesterday") return sql`(${today} - 1)`;
  if (!value.startsWith("-")) return sql`${value}::date`;
  const unit = { d: "days", w: "weeks", m: "months", y: "years" }[value.slice(-1)];
  return sql`(${today} + ${value.slice(0, -1) + " " + unit}::interval)::date`;
}

function orderEventMatch(event: OrderEvent, amount: SQL, zone: SQL) {
  const day = sql`(${orders.placedAt} at time zone ${zone})::date`;
  const date = event.value.find(p => p.field === "date");
  const window = !date ? sql`true` : date.op === "between"
    ? sql`${day} between ${calendarDate(date.value[0], zone)} and ${calendarDate(date.value[1], zone)}`
    : numericComparisons[date.op](day, calendarDate(date.value, zone));
  const perOrder = event.value.find(p => p.field === "amount");
  const total = event.value.find(p => p.field === "sum_amount");
  const frequency = event.value.find(p => p.field === "count");
  const eligible = perOrder ? and(window, numericComparisons[perOrder.op](amount, BigInt(perOrder.value)))! : window;
  const n = sql`count(*) filter (where ${eligible})`;
  const matches = and(gt(n, 0),
    frequency && numericComparisons[frequency.op](n, frequency.value),
    total && numericComparisons[total.op](sql`sum(${amount}) filter (where ${eligible})`, BigInt(total.value)));
  // Missing FX in the relevant window makes both MATCHES and NOT MATCHES indeterminate.
  return perOrder || total
    ? sql`case when count(*) filter (where ${window} and ${amount} is null) = 0 then ${matches} end`
    : matches!;
}

function segmentExpressions(db: Queryable, orgId: string, queries: QueryAst[], redacted: boolean,
  customerIds?: readonly string[], since?: Date | null, timezone?: string) {
  const zone = timezone ? sql`${timezone}::text`
    : sql`coalesce((select ${shops.ianaTimezone} from ${shops} where ${shops.orgId} = ${orgId}), 'UTC')`;
  // A membership batch can reuse an event window across multiple saved segments, including NOT MATCHES.
  const events: OrderEvent[] = [];
  const positions = new Map<string, number>();
  function collect(node: QueryAst | Predicate) {
    if ("combinator" in node) return node.predicates.forEach(collect);
    if (node.field !== "orders_placed") return;
    const key = JSON.stringify(node.value);
    if (!positions.has(key)) positions.set(key, events.push(node));
  }
  queries.forEach(collect);
  // Non-cancelled order totals in the shop currency. If any conversion is
  // unavailable, spend is unknown, so neither threshold may match.
  const amount = sql`case when ${orders.currency} = ${shops.currency} then ${orders.totalMinor}
    when ${orders.shopCurrency} = ${shops.currency} then ${orders.shopTotalMinor} end`;
  const stats = db.select({
    customerId: orders.customerId,
    events: sql`array[${sql.join(events.map(event => orderEventMatch(event, amount, zone)), sql`, `)}]::boolean[]`.as("order_events"),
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

  const n = sql`coalesce(${stats.n}, 0)`;
  const spent = sql`case when ${stats.customerId} is null then 0 else ${stats.spent} end`;

  function compile(node: QueryAst | Predicate): SQL {
    if ("combinator" in node) {
      const conditions = node.predicates.map(compile);
      return (node.combinator === "all" ? and(...conditions) : or(...conditions))!;
    }
    const { field, op, value } = node;
    switch (field) {
      case "email_marketing_state": return op === "in" ? inArray(emailState, value) : numericComparisons[op](emailState, value);
      case "sms_marketing_state": return numericComparisons[op](customers.smsMarketingState, value);
      case "tag": {
        if (value === null) return numericComparisons[op](sql`cardinality(${customers.tags})`, 0);
        const tag = hasTag(value, customers.tags)!;
        return op === "has" ? tag : not(tag);
      }
      case "customer_email_domain":
      case "customer_language": {
        if (redacted) return sql`false`;
        const column = field === "customer_email_domain" ? sql`nullif(split_part(lower(${customers.email}), '@', 2), '')`
          : value?.includes("-") ? sql`lower(${customers.locale})` : sql`nullif(split_part(lower(${customers.locale}), '-', 1), '')`;
        return value === null ? (op === "eq" ? isNull(column) : isNotNull(column)) : numericComparisons[op](column, value.toLowerCase());
      }
      case "customer_metafield": {
        if (redacted) return sql`false`;
        const d = metafieldDefinitions;
        const m = metafields;
        const test = value.boolean === null ? (op === "eq" ? isNull(m.value) : isNotNull(m.value)) : eq(m.value, String(value.boolean));
        // Recheck ownership at evaluation, including when testing for an absent value.
        return sql`exists (select 1 from ${d} left join ${m}
          on ${m.orgId} = ${d.orgId} and ${m.ownerType} = ${d.ownerType} and ${m.ownerId} = ${customers.id}
          and ${m.namespace} = ${d.namespace} and ${m.key} = ${d.key} and ${m.type} = ${d.type}
          where ${d.orgId} = ${customers.orgId} and ${d.appId} is null and ${d.ownerType} = 'CUSTOMER'
          and ${d.type} = 'boolean' and ${d.namespace} = ${value.namespace} and ${d.key} = ${value.key} and ${test})`;
      }
      case "orders_placed": {
        const matches = sql`case when ${stats.customerId} is null then false else (${stats.events})[${positions.get(JSON.stringify(node.value))}::int] end`;
        return op === "matches" ? matches : not(matches);
      }
      case "customer_added_date":
      case "first_order_date":
      case "last_order_date": {
        const column = field === "customer_added_date" ? customers.createdAt : field === "first_order_date" ? stats.firstOrder : stats.lastOrder;
        if (value === null) return op === "eq" ? isNull(column) : isNotNull(column);
        return numericComparisons[op](sql`(${column} at time zone ${zone})::date`, calendarDate(value, zone));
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

  return { compile, n, spent, stats };
}

function astUsesField(node: QueryAst | Predicate, fields: ReadonlySet<string>): boolean {
  if ("combinator" in node) return node.predicates.some((child) => astUsesField(child, fields));
  return fields.has(node.field);
}

const ORDER_FIELDS: ReadonlySet<string> = new Set(["orders_count", "amount_spent_minor", "last_order_days_ago", "orders_placed", "first_order_date", "last_order_date"]);
const ADDRESS_FIELDS: ReadonlySet<string> = new Set(["country_code"]);

type Page = { first: number; offset: number; redacted: boolean };

const defaultAddress = and(eq(customerAddresses.orgId, customers.orgId), eq(customerAddresses.customerId, customers.id), eq(customerAddresses.isDefault, true));

/** One evaluation of the customer's order history and default address for the entire batch. */
export async function segmentMemberships(db: Queryable, orgId: string, customerId: string, queries: QueryAst[], since: Date | null) {
  const { stats, compile } = segmentExpressions(db, orgId, queries, false, [customerId], since);
  const tests = queries.map(query => sql`coalesce(${compile(query)}, false)`);
  const base = db.select({ flags: sql<boolean[]>`array[${sql.join(tests, sql`, `)}]::boolean[]` }).from(customers);
  if (queries.some(query => astUsesField(query, ORDER_FIELDS))) base.leftJoin(stats, eq(stats.customerId, customers.id));
  if (queries.some(query => astUsesField(query, ADDRESS_FIELDS))) base.leftJoin(customerAddresses, defaultAddress);
  const [row] = await base.where(and(eq(customers.orgId, orgId), eq(customers.id, customerId), isNull(customers.redactedAt)));
  return row?.flags;
}

/** Only identifiers and numeric projections cross the audience boundary. Fetch personal data for the page alone. */
export function segmentAudience(db: Queryable, orgId: string, queries: QueryAst[], since: Date | null, timezone?: string) {
  const { stats, compile, n, spent } = segmentExpressions(db, orgId, queries, false, undefined, since, timezone);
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
  const { stats, compile, n, spent } = segmentExpressions(db, orgId, [query], redacted);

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
