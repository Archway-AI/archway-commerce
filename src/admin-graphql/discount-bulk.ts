import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { userError } from "../admin/input.ts";
import { discountBatchInput, discountBatchLimit, type DiscountBulkOperation } from "../admin/pricing.ts";
import { discountCodes as discounts } from "../db/schema.ts";
import { discountFilter } from "./automatic-discounts.ts";
import { bulkJob, selectionQuery, type Selection } from "./bulk-selection.ts";
import type { SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { DISCOUNT_CODES } from "./discount-metafields.ts";
import { isUuid, parseAdminGid } from "./gids.ts";
import { ADMIN_DEFAULT_PAGE_SIZE, checkBound, connection, cursorKey } from "./paging.ts";
import { textMatches } from "./sql-search.ts";

type Method = "code" | "automatic" | "any";
const errors = new Set([...DISCOUNT_CODES, "EXCEEDED_MAX", "TOO_MANY_ARGUMENTS", "MISSING_ARGUMENT"]);

async function prepare(ctx: AdminGraphqlCtx, operation: DiscountBulkOperation, method: Method, args: Selection) {
  const query = await selectionQuery(ctx, "PRICE_RULE", args, ["code", "title", "tag", "method", "status"]);
  const limit = discountBatchLimit(operation);
  const field = args.ids ? "ids" : args.savedSearchId != null ? "savedSearchId" : "search";
  const keys = args.ids?.map((id, i) => {
    const gid = parseAdminGid(id);
    if (!gid || !isUuid(gid.id) || !["DiscountCodeNode", "DiscountAutomaticNode", "DiscountNode"].includes(gid.type)) {
      throw userError(400, ["ids", i], "Expected a discount ID.", "INVALID");
    }
    return gid;
  });
  const where = keys ? inArray(discounts.id, keys.map(key => key.id)) : discountFilter(ctx, { query });
  const rows = await ctx.db.select({ id: discounts.id, method: discounts.method, expectedVersion: discounts.version })
    .from(discounts).where(and(eq(discounts.orgId, ctx.orgId), method === "any" ? undefined : eq(discounts.method, method), where))
    .orderBy(discounts.id).limit(limit + 1);
  if (rows.length > limit) throw userError(400, [field], `Select at most ${limit} discounts.`, "EXCEEDED_MAX");
  const found = new Map(rows.map(row => [row.id, row.method === "code" ? "DiscountCodeNode" : "DiscountAutomaticNode"]));
  keys?.forEach((key, i) => {
    if (!found.has(key.id) || (key.type !== "DiscountNode" && key.type !== found.get(key.id))) {
      throw userError(404, ["ids", i], "Discount not found for this operation.", "INVALID");
    }
  });
  if (!rows.length) throw userError(400, [field], "No matching discounts.", "INVALID");
  const targets = rows.map(({ id, expectedVersion }) => ({ id, expectedVersion }));
  const body = { operation, method, targets, ...(args.tags ? { tags: args.tags } : {}) };
  discountBatchInput(body);
  return { body };
}

function batch(operation: DiscountBulkOperation, method: Method) {
  return (_parent: unknown, args: Selection, ctx: AdminGraphqlCtx) =>
    bulkJob(ctx, "cm.discount.bulk", args, { operation, method }, () => prepare(ctx, operation, method, args), errors);
}

export const discountBulkMutationResolvers = {
  discountAutomaticBulkDelete: batch("delete", "automatic"),
  discountCodeBulkDelete: batch("delete", "code"),
  discountCodeBulkActivate: batch("activate", "code"),
  discountCodeBulkDeactivate: batch("deactivate", "code"),
  discountBulkTagsAdd: batch("addTags", "any"),
  discountBulkTagsRemove: batch("removeTags", "any"),
};

export async function discountTags(_parent: unknown, args: SearchPageArgs, ctx: AdminGraphqlCtx) {
  checkBound("first", args.first);
  checkBound("last", args.last);
  const source = ctx.db.select({ value: sql<string>`unnest(${discounts.tags})`.as("value") }).from(discounts)
    .where(eq(discounts.orgId, ctx.orgId)).as("discount_tags");
  const term = args.query?.trim();
  const normalized = sql`lower(${source.value})`;
  const tags = ctx.db.select({
    name: sql<string>`min(${source.value})`.as("name"), normalized: sql<string>`${normalized}`.as("normalized"),
  }).from(source).where(term ? textMatches(source.value, term.replace(/\*$/, ""), term.endsWith("*")) : undefined)
    .groupBy(normalized).as("names");

  // A tag stored on several discounts has one case-insensitive identity, independent of those discounts' IDs.
  const title = args.sortKey === "TITLE";
  const kind = title ? "discountTags.title" : "discountTags.id";
  const key = title ? tags.normalized : sql<string>`encode(sha256(convert_to(${tags.normalized}, 'UTF8')), 'hex')`;
  const reverse = Boolean(args.reverse);
  const seek = (cursor: string | null | undefined, less: boolean) => {
    if (!cursor) return;
    const value = cursorKey(kind, cursor);
    return less ? sql`${key} < ${value}` : sql`${key} > ${value}`;
  };
  const fromEnd = args.first == null && args.last != null;
  const size = args.first ?? args.last ?? ADMIN_DEFAULT_PAGE_SIZE;
  const rows = await ctx.db.select({ tag: tags.name, key }).from(tags)
    .where(and(seek(args.after, reverse), seek(args.before, !reverse)))
    .orderBy(reverse === fromEnd ? asc(key) : desc(key)).limit(size + 1);
  let items = rows.slice(0, size);
  if (fromEnd) items.reverse();
  let previous = Boolean(args.after) || (fromEnd && rows.length > size);
  const next = Boolean(args.before) || (!fromEnd && rows.length > size);
  if (!fromEnd && args.last != null && items.length > args.last) {
    items = items.slice(items.length - args.last);
    previous = true;
  }
  return connection(kind, items, row => row.key, row => row.tag, next, previous);
}
