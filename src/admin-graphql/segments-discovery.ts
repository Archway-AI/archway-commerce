import { and, asc, desc, eq, gt, isNull, lt, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { customers } from "../db/schema.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { ADMIN_DEFAULT_PAGE_SIZE, checkBound, connection, cursorKey, paginate, type PageArgs } from "./paging.ts";

// Offer only filters that the segment expression parser can execute.
const filters = [
  { __typename: "SegmentAssociationFilter", queryName: "customer_tags", localizedName: "Customer tags", multiValue: true },
  { __typename: "SegmentEnumFilter", queryName: "email_subscription_status", localizedName: "Email subscription status", multiValue: false },
  { __typename: "SegmentEnumFilter", queryName: "sms_subscription_status", localizedName: "SMS subscription status", multiValue: false },
  { __typename: "SegmentIntegerFilter", queryName: "number_of_orders", localizedName: "Number of orders", multiValue: false, minRange: 0 },
  { __typename: "SegmentFloatFilter", queryName: "amount_spent", localizedName: "Amount spent", multiValue: false, minRange: 0 },
];

function searchText(text: string) {
  if (!text.trim() || text.includes("\0") || !text.isWellFormed()) {
    throw new GraphQLError("Enter a search term.", { extensions: { code: "BAD_REQUEST" } });
  }
  return text.trim().toLowerCase();
}

export function availableFilters(args: PageArgs & { search?: string }) {
  const needle = args.search === undefined ? "" : searchText(args.search);
  const matching = filters.filter(f => f.queryName.includes(needle) || f.localizedName.toLowerCase().includes(needle));
  return paginate("SegmentFilter", matching, f => f.queryName, args);
}

export type SuggestionArgs = PageArgs & { search: string; filterQueryName?: string | null; functionParameterQueryName?: string | null };

export async function valueSuggestions(ctx: AdminGraphqlCtx, args: SuggestionArgs) {
  const needle = searchText(args.search);
  if (args.functionParameterQueryName != null) {
    throw new GraphQLError("Function parameters aren't supported.", { extensions: { code: "BAD_USER_INPUT" } });
  }
  const kind = "SegmentValue";
  if (args.filterQueryName === "email_subscription_status" || args.filterQueryName === "sms_subscription_status") {
    const states = ["NOT_SUBSCRIBED", "PENDING", "SUBSCRIBED", "UNSUBSCRIBED"];
    const matches = states.map(queryName => ({ queryName, localizedValue: queryName[0] + queryName.slice(1).toLowerCase().replaceAll("_", " ") }))
      .filter(s => s.queryName.toLowerCase().includes(needle) || s.localizedValue.toLowerCase().includes(needle));
    return paginate(kind, matches, s => s.queryName, args);
  }
  if (args.filterQueryName !== "customer_tags") {
    throw new GraphQLError("Unsupported segment value filter.", { extensions: { code: "BAD_USER_INPUT" } });
  }

  checkBound("first", args.first);
  checkBound("last", args.last);
  const tags = ctx.db.selectDistinct({ value: sql<string>`unnest(${customers.tags})`.as("tag") }).from(customers)
    .where(and(eq(customers.orgId, ctx.orgId), isNull(customers.redactedAt))).as("available_tags");
  const fromEnd = args.first == null && args.last != null;
  const size = args.first ?? args.last ?? ADMIN_DEFAULT_PAGE_SIZE;
  const rows = await ctx.db.select().from(tags).where(and(
    sql`strpos(lower(${tags.value}), ${needle}) > 0`,
    sql`length(${tags.value}) <= 255 and ${tags.value} = btrim(${tags.value})
      and ${tags.value} !~ '[[:cntrl:]]' and strpos(${tags.value}, chr(39)) = 0 and strpos(${tags.value}, chr(92)) = 0`,
    args.after ? gt(tags.value, cursorKey(kind, args.after)) : undefined,
    args.before ? lt(tags.value, cursorKey(kind, args.before)) : undefined,
  )).orderBy((fromEnd ? desc : asc)(tags.value)).limit(size + 1);
  const more = rows.length > size;
  if (more) rows.pop();
  if (fromEnd) rows.reverse();
  const trim = args.last == null ? 0 : Math.max(0, rows.length - args.last);
  return connection(kind, rows.slice(trim), row => row.value, row => ({ queryName: row.value, localizedValue: row.value }),
    Boolean(args.before) || (!fromEnd && more), Boolean(args.after) || (fromEnd && more) || trim > 0);
}
