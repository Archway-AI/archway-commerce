import { and, asc, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { booleanMetafieldName } from "../customer/segments.ts";
import { customers, metafieldDefinitions } from "../db/schema.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { ADMIN_DEFAULT_PAGE_SIZE, checkBound, connection, cursorKey, paginate, type PageArgs } from "./paging.ts";

// Offer only filters that the segment expression parser can execute.
const filters = [
  { __typename: "SegmentAssociationFilter", queryName: "customer_tags", localizedName: "Customer tags", multiValue: true },
  { __typename: "SegmentEnumFilter", queryName: "email_subscription_status", localizedName: "Email subscription status", multiValue: false },
  { __typename: "SegmentEnumFilter", queryName: "sms_subscription_status", localizedName: "SMS subscription status", multiValue: false },
  { __typename: "SegmentIntegerFilter", queryName: "number_of_orders", localizedName: "Number of orders", multiValue: false, minRange: 0 },
  { __typename: "SegmentFloatFilter", queryName: "amount_spent", localizedName: "Amount spent", multiValue: false, minRange: 0 },
  { __typename: "SegmentStringFilter", queryName: "customer_email_domain", localizedName: "Customer email domain", multiValue: false },
  { __typename: "SegmentStringFilter", queryName: "customer_language", localizedName: "Customer language", multiValue: false },
  { __typename: "SegmentDateFilter", queryName: "customer_added_date", localizedName: "Customer added date", multiValue: false },
  { __typename: "SegmentDateFilter", queryName: "first_order_date", localizedName: "First order date", multiValue: false },
  { __typename: "SegmentDateFilter", queryName: "last_order_date", localizedName: "Last order date", multiValue: false },
  {
    __typename: "SegmentEventFilter", queryName: "orders_placed", localizedName: "Orders placed", multiValue: false, returnValueType: "Boolean",
    parameters: [
      { queryName: "count", localizedName: "Count", localizedDescription: "Number of qualifying orders", parameterType: "Integer", minRange: 0 },
      { queryName: "amount", localizedName: "Amount", localizedDescription: "Total of an individual order in shop currency", parameterType: "Float", minRange: 0 },
      { queryName: "sum_amount", localizedName: "Sum of amounts", localizedDescription: "Combined amount of qualifying orders in shop currency", parameterType: "Float", minRange: 0 },
      { queryName: "date", localizedName: "Date", localizedDescription: "Day the order was placed", parameterType: "Date" },
    ].map(p => ({ ...p, optional: true, acceptsMultipleValues: false })),
  },
];

export async function booleanFilters(ctx: AdminGraphqlCtx) {
  const d = metafieldDefinitions;
  const definitions = await ctx.db.select({ name: d.name, namespace: d.namespace, key: d.key }).from(d)
    .where(and(eq(d.orgId, ctx.orgId), eq(d.ownerType, "CUSTOMER"), isNull(d.appId), eq(d.type, "boolean")))
    .orderBy(asc(d.namespace), asc(d.key));
  return definitions.flatMap(definition => {
    const queryName = booleanMetafieldName(definition.namespace, definition.key);
    return queryName ? [{ __typename: "SegmentBooleanFilter", queryName, localizedName: definition.name, multiValue: false }] : [];
  });
}

function searchText(text: string) {
  if (!text.trim() || text.includes("\0") || !text.isWellFormed()) {
    throw new GraphQLError("Enter a search term.", { extensions: { code: "BAD_REQUEST" } });
  }
  return text.trim().toLowerCase();
}

export async function availableFilters(ctx: AdminGraphqlCtx, args: PageArgs & { search?: string }) {
  const needle = args.search === undefined ? "" : searchText(args.search);
  const matching = [...filters, ...await booleanFilters(ctx)].filter(f => f.queryName.toLowerCase().includes(needle) || f.localizedName.toLowerCase().includes(needle));
  return paginate("SegmentFilter", matching, f => f.queryName, args);
}

export type SuggestionArgs = PageArgs & { search: string; filterQueryName?: string | null; functionParameterQueryName?: string | null };

export async function valueSuggestions(ctx: AdminGraphqlCtx, args: SuggestionArgs) {
  const needle = searchText(args.search);
  const { filterQueryName: filter, functionParameterQueryName: parameter } = args;
  const kind = "SegmentValue";
  const choices = (options: string[]) => paginate(kind,
    options.filter(v => v.toLowerCase().includes(needle)).map(queryName => ({ queryName, localizedValue: queryName })),
    s => s.queryName, args);
  if (parameter != null) {
    if (filter === "orders_placed" && parameter === "date") return choices(["today", "yesterday"]);
    if (filter === "orders_placed" && ["count", "amount", "sum_amount"].includes(parameter)) return choices([]);
    throw new GraphQLError("Unsupported segment function parameter.", { extensions: { code: "BAD_USER_INPUT" } });
  }
  if (filter === "customer_email_domain") return choices(["gmail.com", "yahoo.com", "yahoo.ca", "hotmail.com", "aol.com", "msn.com", "live.com", "outlook.com"]);
  if (filters.some(f => f.queryName === filter && f.__typename === "SegmentDateFilter")) return choices(["today", "yesterday"]);
  if (filter?.startsWith("metafields.") && (await booleanFilters(ctx)).some(f => f.queryName === filter)) return choices(["TRUE", "FALSE"]);
  if (args.filterQueryName === "email_subscription_status" || args.filterQueryName === "sms_subscription_status") {
    const states = ["NOT_SUBSCRIBED", "PENDING", "SUBSCRIBED", "UNSUBSCRIBED"];
    const matches = states.map(queryName => ({ queryName, localizedValue: queryName[0] + queryName.slice(1).toLowerCase().replaceAll("_", " ") }))
      .filter(s => s.queryName.toLowerCase().includes(needle) || s.localizedValue.toLowerCase().includes(needle));
    return paginate(kind, matches, s => s.queryName, args);
  }
  if (filter !== "customer_tags" && filter !== "customer_language") {
    throw new GraphQLError("Unsupported segment value filter.", { extensions: { code: "BAD_USER_INPUT" } });
  }

  checkBound("first", args.first);
  checkBound("last", args.last);
  const source = filter === "customer_language" ? sql<string>`lower(${customers.locale})` : sql<string>`unnest(${customers.tags})`;
  const values = ctx.db.selectDistinct({ value: source.as("suggestion") }).from(customers)
    .where(and(eq(customers.orgId, ctx.orgId), isNull(customers.redactedAt))).as("available_values");
  const fromEnd = args.first == null && args.last != null;
  const size = args.first ?? args.last ?? ADMIN_DEFAULT_PAGE_SIZE;
  const rows = await ctx.db.select().from(values).where(and(
    filter === "customer_language" ? sql`${values.value} ~ '^[a-z]{2,3}(-[a-z0-9]{2,8})*$'` : undefined,
    sql`strpos(lower(${values.value}), ${needle}) > 0`,
    sql`length(${values.value}) <= 255 and ${values.value} = btrim(${values.value})
      and ${values.value} !~ '[[:cntrl:]]' and strpos(${values.value}, chr(39)) = 0 and strpos(${values.value}, chr(92)) = 0`,
    args.after ? gt(values.value, cursorKey(kind, args.after)) : undefined,
    args.before ? lt(values.value, cursorKey(kind, args.before)) : undefined,
  )).orderBy((fromEnd ? desc : asc)(values.value)).limit(size + 1);
  const more = rows.length > size;
  if (more) rows.pop();
  if (fromEnd) rows.reverse();
  const trim = args.last == null ? 0 : Math.max(0, rows.length - args.last);
  return connection(kind, rows.slice(trim), row => row.value, row => ({ queryName: row.value, localizedValue: row.value }),
    Boolean(args.before) || (!fromEnd && more), Boolean(args.after) || (fromEnd && more) || trim > 0);
}
