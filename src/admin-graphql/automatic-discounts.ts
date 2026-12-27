import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { UserError, WriteError } from "../admin/input.ts";
import { discountView, getDiscount, shardUsesOf } from "../admin/pricing.ts";
import { discountCodes as discounts, discountRedeemCodes as codes } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import { countResult, type CountArgs, type SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { automaticPath, discountDetails, discountReceipt, isBasic, DISCOUNT_CODES, discountBody, discountErrors, discountNodeOf, type DiscountInput, type DiscountView } from "./discount-metafields.ts";
import { adminGid, isUuid, parseAdminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned, type GenericUserError } from "./mutations.ts";
import { ADMIN_DEFAULT_PAGE_SIZE, checkBound, connection, cursorKey } from "./paging.ts";
import { anyTextMatches, dateMatches, searchInSql, tagMatches, textMatches } from "./sql-search.ts";

const automatic = "DiscountAutomaticNode";
const code = "DiscountCodeNode";

export function automaticNode(d: DiscountView) {
  return {
    __typename: automatic,
    id: adminGid(automatic, d.id),
    createdAt: d.createdAt,
    automaticDiscount: { ...discountDetails(d), asyncUsageCount: d.usedCount },
  };
}

function discountNode(d: DiscountView) {
  // Shopify returns the method-specific GID even on a generic DiscountNode.
  const node = d.method === "code" ? discountNodeOf(d)! : automaticNode(d);
  return { __typename: "DiscountNode", id: node.id, createdAt: node.createdAt, discount: "codeDiscount" in node ? node.codeDiscount : node.automaticDiscount };
}

async function lookup(ctx: AdminGraphqlCtx, rawId: string) {
  const gid = parseAdminGid(rawId);
  if (!gid || !isUuid(gid.id) || ![automatic, code, "DiscountNode"].includes(gid.type)) return null;
  try {
    const d = await getDiscount(ctx.db, ctx.orgId, gid.id);
    if (gid.type !== "DiscountNode" && gid.type !== (d.method === "code" ? code : automatic)) return null;
    return d;
  } catch (error) {
    if (error instanceof WriteError && error.status === 404) return null;
    throw error;
  }
}

export async function resolveAutomaticNode(ctx: AdminGraphqlCtx, rawId: string) {
  const d = await lookup(ctx, rawId);
  return d?.method === "automatic" ? automaticNode(d) : null;
}

export async function resolveDiscountNode(ctx: AdminGraphqlCtx, rawId: string) {
  const d = await lookup(ctx, rawId);
  return d && discountNode(d);
}

type Operation = "create" | "update" | "activate" | "deactivate" | "delete";
type Args = { id?: string; automaticBasicDiscount?: DiscountInput };

async function plan(ctx: AdminGraphqlCtx, operation: Operation, args: Args) {
  if (operation === "create") return { body: await discountBody(ctx, args.automaticBasicDiscount!, undefined, "automatic") };
  const parsed = parseTypedGid(args.id, automatic);
  if (parsed?.kind !== "uuid") throw new UserError(400, "Expected a DiscountAutomaticNode ID", { field: "id" });
  const d = await getDiscount(ctx.db, ctx.orgId, parsed.id);
  if (d.method !== "automatic" || (operation === "update" && !isBasic(d))) throw new UserError(404, "Automatic discount not found", { field: "id" });
  const target = { id: d.id, expectedVersion: d.version };
  if (operation === "delete") return target;
  if (operation === "update") return { ...target, body: await discountBody(ctx, args.automaticBasicDiscount!, d, "automatic") };

  const now = new Date().toISOString();
  const ended = d.endsAt && d.endsAt <= now;
  if (operation === "activate") {
    return { ...target, body: { active: true, startsAt: d.startsAt! > now ? now : d.startsAt, endsAt: ended ? null : d.endsAt } };
  }
  // The native engine requires a strictly positive window, even on a disabled discount.
  const start = d.startsAt! >= now ? new Date(Date.parse(now) - 1).toISOString() : d.startsAt;
  return { ...target, body: { active: false, startsAt: start, endsAt: ended ? d.endsAt : now } };
}

function mutation(operation: Operation) {
  const deleting = operation === "delete";
  const action = deleting ? "cm.discount.delete" : operation === "create" ? "cm.discount.create" : "cm.discount.update";
  const field = operation === "create" || operation === "update" ? automaticPath : ["id"];
  const failure = (errors: GenericUserError[]) => ({
    [deleting ? "deletedAutomaticDiscountId" : "automaticDiscountNode"]: null, userErrors: discountErrors(errors, automaticPath),
  });
  return async (_p: unknown, args: Args, ctx: AdminGraphqlCtx) => {
    try {
      // The underlying actions also serve code discounts. Replay only the identical operation and inputs.
      const graphqlDigest = paramsDigest({ method: "automatic", operation, args });
      const prior = await findPriorGovRequest(ctx, action);
      const params = prior?.graphqlDigest === graphqlDigest ? prior : { graphqlDigest, ...await plan(ctx, operation, args) };
      const done = await runGoverned(ctx, action, params, { field, allowedCodes: DISCOUNT_CODES });
      if (!done.ok) return failure(done.userErrors);
      if (deleting) return { deletedAutomaticDiscountId: adminGid(automatic, (done.result.body as { id: string }).id), userErrors: [] };
      return { automaticDiscountNode: automaticNode(discountReceipt(done)), userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, error instanceof WriteError && error.status === 404 ? ["id"] : field, DISCOUNT_CODES);
      if (!errors) throw error;
      return failure(errors);
    }
  };
}

export const automaticMutationResolvers = {
  discountAutomaticBasicCreate: mutation("create"),
  discountAutomaticBasicUpdate: mutation("update"),
  discountAutomaticActivate: mutation("activate"),
  discountAutomaticDeactivate: mutation("deactivate"),
  discountAutomaticDelete: mutation("delete"),
};

function unsupported(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

function scope(ctx: AdminGraphqlCtx) {
  return eq(discounts.orgId, ctx.orgId);
}

const title = sql`coalesce(${discounts.title}, ${discounts.code})`;

function secondaryCode(value: string, prefix: boolean, exact = false) {
  return sql`exists (select 1 from ${codes} where ${codes.orgId} = ${discounts.orgId}
    and ${codes.discountId} = ${discounts.id} and ${textMatches(codes.code, value, prefix, exact)})`;
}

export function discountFilter(ctx: AdminGraphqlCtx, args: CountArgs) {
  if (args.savedSearchId != null) unsupported("Saved discount searches are unsupported.");
  const search = searchInSql(args.query, (field, op, value, prefix) => {
    if (field === "starts_at" || field === "ends_at" || field === "created_at" || field === "updated_at") {
      const date = value === "now" ? new Date().toISOString() : value;
      if (prefix) unsupported("Date prefixes are unsupported.");
      const dates = { starts_at: discounts.startsAt, ends_at: discounts.endsAt, created_at: discounts.createdAt, updated_at: discounts.updatedAt };
      return dateMatches(dates[field], op, date) ?? unsupported("Invalid discount date.");
    }
    if (op !== "=") unsupported("Discount comparisons require a date.");
    if (prefix && field !== "title" && field !== "code") unsupported("Only title and code filters support prefixes.");
    const values = value.toLowerCase().split(",");
    switch (field) {
      case "tag": return tagMatches(discounts.tags, value, false);
      case "tag_not": return sql`not ${tagMatches(discounts.tags, value, false)}`;
      case "title": return textMatches(title, value, prefix);
      case "code": return sql`(${textMatches(discounts.code, value, prefix, true)} or ${secondaryCode(value, prefix, true)})`;
      case "method": return inArray(sql`${discounts.method}`, values);
      case "type": case "discount_type": {
        if (field === "type" && values.some((v) => v === "all" || v === "all_with_app")) return sql`true`;
        const buyGet = field === "type" ? "bxgy" : "bogo";
        return inArray(sql`${discounts.kind}`, values.map((v) => v === buyGet ? "buy_x_get_y" : v));
      }
      case "discount_class": return inArray(sql`${discounts.class}`, values);
      case "status": return inArray(sql`case when not ${discounts.active} or ${discounts.endsAt} <= now() then 'expired'
        when ${discounts.startsAt} > now() then 'scheduled' else 'active' end`, values);
      default: return unsupported(`Unsupported discount filter: ${field}.`);
    }
  }, (value, prefix) => sql`(${anyTextMatches([title, discounts.code], value, prefix)} or ${secondaryCode(value, prefix)})`);
  return and(scope(ctx), search);
}

async function page(ctx: AdminGraphqlCtx, args: SearchPageArgs & CountArgs) {
  checkBound("first", args.first);
  checkBound("last", args.last);
  const sort = args.sortKey ?? "ID";
  const column = sort === "ID" ? null : sort === "TITLE" ? title : sort === "STARTS_AT" ? discounts.startsAt
    : sort === "CREATED_AT" ? discounts.createdAt : sort === "UPDATED_AT" ? discounts.updatedAt
    : sort === "ENDS_AT" ? sql`coalesce(${discounts.endsAt}, 'infinity'::timestamptz)` : unsupported("Unsupported discount sort key.");
  const kind = `DiscountNode:${sort}`;
  const columns = column ? [column, discounts.id] : [discounts.id];
  const tuple = sql.join(columns, sql`, `);
  const seek = (cursor: string | null | undefined, less: boolean) => {
    if (cursor == null) return undefined;
    const id = cursorKey(kind, cursor);
    if (!isUuid(id)) unsupported("Invalid discount cursor.");
    return sql`(${tuple}) ${less ? sql`<` : sql`>`} (select ${tuple} from ${discounts} where ${and(scope(ctx), eq(discounts.id, id))})`;
  };
  const reverse = Boolean(args.reverse);
  const fromEnd = args.first == null && args.last != null;
  const size = args.first ?? args.last ?? ADMIN_DEFAULT_PAGE_SIZE;
  const order = reverse === fromEnd ? asc : desc;
  const rows = await ctx.db.select().from(discounts)
    .where(and(discountFilter(ctx, args), seek(args.after, reverse), seek(args.before, !reverse)))
    .orderBy(...columns.map(order)).limit(size + 1);
  let items = rows.slice(0, size);
  if (fromEnd) items.reverse();
  let previous = Boolean(args.after) || (fromEnd && rows.length > size);
  const next = Boolean(args.before) || (!fromEnd && rows.length > size);
  if (!fromEnd && args.last != null && items.length > args.last) {
    items = items.slice(items.length - args.last);
    previous = true;
  }
  const extra = await shardUsesOf(ctx.db, ctx.orgId, items.filter((d) => d.method === "automatic").map((d) => d.id));
  return connection(kind, items, (d) => d.id,
    (d) => discountNode(discountView({ ...d, usedCount: d.usedCount + (extra.get(d.id) ?? 0) })), next, previous);
}

export const automaticQueryResolvers = {
  discountNode: (_p: unknown, args: { id: string }, ctx: AdminGraphqlCtx) => resolveDiscountNode(ctx, args.id),
  discountNodes: (_p: unknown, args: SearchPageArgs & CountArgs, ctx: AdminGraphqlCtx) => page(ctx, args),
  async discountNodesCount(_p: unknown, args: CountArgs, ctx: AdminGraphqlCtx) {
    const matching = ctx.db.select({ id: discounts.id }).from(discounts).where(discountFilter(ctx, args));
    const { limit = 10_000 } = args;
    if (limit != null) {
      if (limit < 0) unsupported("Count limit must be non-negative.");
      matching.limit(limit + 1);
    }
    const [result] = await ctx.db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(matching.as("matching"));
    return countResult(result.n, args);
  },
};
