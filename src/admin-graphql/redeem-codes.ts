// A code discount's codes in the Admin GraphQL API (db/0738): discountRedeemCodeBulkAdd, discountCodeRedeemCodeBulkDelete,
// Query.discountRedeemCodeBulkCreation, and the discount's own `codes` connection, paged in SQL over its first code and its bulk-added ones.
// The two mutations are governed actions (cm.discount.redeem_codes_add, cm.discount.redeem_codes_delete): one request, one transaction, per call.
import { and, eq, inArray, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { getDiscount } from "../admin/pricing.ts";
import { getBulkCreation, MAX_BULK_CODES, NO_CODE_DISCOUNT } from "../admin/redeem-codes.ts";
import type { BulkCreationRow } from "../admin/redeem-codes.ts";
import { userError, WriteError } from "../admin/input.ts";
import { discountCodes, discountRedeemCodes } from "../db/schema.ts";
import type { BulkCodeResult } from "../db/schema.ts";
import { selectionQuery } from "./bulk-selection.ts";
import { catalogSnapshot, completedJob } from "./catalog-lifecycle.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { countResult, type CountArgs } from "./connections.ts";
import { idMatches, numberMatches, searchInSql, textMatches } from "./sql-search.ts";
import { discountNodeOf } from "./discount-metafields.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import type { GenericUserError } from "./mutations.ts";
import { mapWriteError, runGoverned } from "./mutations.ts";
import type { PageArgs } from "./paging.ts";
import { ADMIN_DEFAULT_PAGE_SIZE, checkBound, connection, cursorKey, paginate } from "./paging.ts";

const DISCOUNT_CODES = new Set(["BLANK", "INVALID", "CONFLICT", "TAKEN", "TOO_LONG", "EXCEEDED_MAX", "MISSING_ARGUMENT", "TOO_MANY_ARGUMENTS", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);
const REDEEM_CODE = "DiscountRedeemCode";

type CodeRow = { id: string; code: string; used_count: number };
const redeemCodeNode = (r: { id: string; code: string; usedCount: number }) => ({ id: adminGid(REDEEM_CODE, r.id), code: r.code, asyncUsageCount: r.usedCount });

/** Shopify's `query` on a discount's codes, cut to what is cheap here: a code or part of one (`SUMMER`, `code:SUMMER`), matched case-insensitively. */
function codeQuery(query: string | null | undefined): string | null {
  const text = query?.trim();
  if (!text) return null;
  // A quoted term may hold spaces ("SUMMER 2026"); an unquoted one is a single word.
  const term = /^(?:code:)?(?:"([^"]+)"|'([^']+)'|([^\s":]+))$/i.exec(text);
  if (!term) throw new GraphQLError("Unsupported query: search a discount's codes by a code or part of one (code:<text>).", { extensions: { code: "BAD_USER_INPUT" } });
  return (term[1] ?? term[2] ?? term[3]).toUpperCase();
}

type CodesArgs = PageArgs & { query?: string | null; sortKey?: string | null; savedSearchId?: string | null };

/** A discount's codes: its first code and every code added to it, in id order (or code order), paged by keyset so 20 million codes page like 20. */
export async function discountCodesConnection(ctx: AdminGraphqlCtx, discountId: string, args: CodesArgs) {
  checkBound("first", args.first);
  checkBound("last", args.last);
  if (args.savedSearchId) throw new GraphQLError("Saved searches are not supported on a discount's codes.", { extensions: { code: "BAD_USER_INPUT" } });
  const byCode = args.sortKey === "CODE";
  // By id (uuid order, which the (org_id, discount_id, id) index reads in order) or by code. A cursor names its order, so one sort's cursor is refused by the other.
  const kind = byCode ? `${REDEEM_CODE}:code` : REDEEM_CODE;
  const key = sql.raw(byCode ? "code" : "id");
  const term = codeQuery(args.query);
  const cursor = (raw: string | null | undefined) => {
    if (!raw) return null;
    const value = cursorKey(kind, raw);
    if (!byCode && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) throw new GraphQLError("Invalid cursor.", { extensions: { code: "BAD_USER_INPUT" } });
    return value;
  };
  const after = cursor(args.after);
  const before = cursor(args.before);
  const descending = Boolean(args.reverse);
  const fromEnd = args.first == null && args.last != null;
  const size = args.first ?? args.last ?? ADMIN_DEFAULT_PAGE_SIZE;
  const ascending = descending === fromEnd;
  const typed = (value: string) => (byCode ? sql`${value}::text` : sql`${value}::uuid`);
  const seek = (value: string | null, lessThan: boolean) => (value === null ? sql`true` : lessThan ? sql`${key} < ${typed(value)}` : sql`${key} > ${typed(value)}`);
  // Each branch seeks, orders and stops on its own, so a page reads a page of rows from the index, not every code of the discount.
  const order = sql.raw(ascending ? "asc" : "desc");
  const page = sql`${seek(after, descending)} and ${seek(before, !descending)} and (${term}::text is null or strpos(code, ${term}::text) > 0) order by ${key} ${order} limit ${size + 1}`;
  const rows = (await ctx.db.execute<CodeRow>(sql`
    select id::text as id, code, used_count from (
      (select d.id, d.code, d.used_count + coalesce((select sum(s.used_count)::int from base.cm__discount_code_use_shards s where s.org_id = d.org_id and s.discount_id = d.id), 0) as used_count
         from base.cm__discount_codes d where d.org_id = ${ctx.orgId} and d.id = ${discountId} and d.code is not null and ${page})
      union all
      (select id, code, used_count from base.cm__discount_redeem_codes where org_id = ${ctx.orgId} and discount_id = ${discountId} and ${page})
    ) c
    order by ${key} ${order}
    limit ${size + 1}`)).rows;
  const more = rows.length > size;
  let items = more ? rows.slice(0, size) : rows;
  if (fromEnd) items = items.reverse();
  let hasPreviousPage = Boolean(after) || (fromEnd && more);
  const hasNextPage = Boolean(before) || (!fromEnd && more);
  if (!fromEnd && args.last != null && items.length > args.last) {
    items = items.slice(items.length - args.last);
    hasPreviousPage = true;
  }
  return connection(kind, items, (r) => (byCode ? r.code : r.id), (r) => redeemCodeNode({ id: r.id, code: r.code, usedCount: r.used_count }), hasNextPage, hasPreviousPage);
}

/** How many codes a discount has and how often they were used, its first code included. */
export async function discountCodeTotals(ctx: AdminGraphqlCtx, discountId: string): Promise<{ codes: number; uses: number }> {
  const [row] = (await ctx.db.execute<{ codes: number; uses: number }>(sql`
    select (d.code is not null)::int + coalesce(r.n, 0) as codes,
      d.used_count + coalesce((select sum(s.used_count)::int from base.cm__discount_code_use_shards s where s.org_id = d.org_id and s.discount_id = d.id), 0) + coalesce(r.uses, 0) as uses
    from base.cm__discount_codes d
    left join lateral (select count(*)::int as n, sum(used_count)::int as uses from base.cm__discount_redeem_codes x where x.org_id = d.org_id and x.discount_id = d.id) r on true
    where d.org_id = ${ctx.orgId} and d.id = ${discountId}`)).rows;
  return row ?? { codes: 0, uses: 0 };
}

async function codeDiscountNodeOf(ctx: AdminGraphqlCtx, discountId: string) {
  // The schema's DiscountCode union holds DiscountCodeBasic only: another kind of discount is null here, as in codeDiscountNode.
  try {
    return discountNodeOf(await getDiscount(ctx.db, ctx.orgId, discountId));
  } catch (error) {
    if (error instanceof WriteError && error.status === 404) return null;
    throw error;
  }
}

function bulkCreationNode(ctx: AdminGraphqlCtx, row: BulkCreationRow) {
  let live: Promise<Map<string, { id: string; code: string; usedCount: number }>> | undefined;
  // A code deleted since the creation is null here, as Shopify's discountRedeemCode is for a code that is gone.
  const liveCodes = () => live ??= (async () => {
    const ids = row.codes.flatMap((c) => (c.redeemCodeId ? [c.redeemCodeId] : []));
    const found = ids.length
      ? await ctx.db.select({ id: discountRedeemCodes.id, code: discountRedeemCodes.code, usedCount: discountRedeemCodes.usedCount }).from(discountRedeemCodes)
        .where(and(eq(discountRedeemCodes.orgId, ctx.orgId), inArray(discountRedeemCodes.id, ids)))
      : [];
    return new Map(found.map((r) => [r.id, r]));
  })();
  const indexed = row.codes.map((c, i) => ({ ...c, index: i }));
  return {
    id: adminGid("DiscountRedeemCodeBulkCreation", row.id),
    createdAt: new Date(row.createdAt).toISOString(),
    done: row.done,
    codesCount: row.codesCount,
    importedCount: row.importedCount,
    failedCount: row.failedCount,
    codes: (args: PageArgs) => paginate("DiscountRedeemCodeBulkCreationCode", indexed, (c) => String(c.index), args, (c: BulkCodeResult & { index: number }) => ({
      code: c.code,
      errors: c.errors,
      discountRedeemCode: async () => {
        const r = c.redeemCodeId ? (await liveCodes()).get(c.redeemCodeId) : undefined;
        return r ? redeemCodeNode(r) : null;
      },
    })),
    discountCode: () => codeDiscountNodeOf(ctx, row.discountId),
  };
}

const noDiscount = (field: string[]): GenericUserError => ({ field, message: NO_CODE_DISCOUNT, code: "INVALID" });

/** The uuid of a DiscountCodeNode gid of a code discount in this shop, or null. */
async function codeDiscountId(ctx: AdminGraphqlCtx, gid: string): Promise<string | null> {
  const parsed = parseTypedGid(gid, "DiscountCodeNode");
  if (parsed?.kind !== "uuid") return null;
  const [row] = await ctx.db.select({ id: discountCodes.id }).from(discountCodes)
    .where(and(eq(discountCodes.orgId, ctx.orgId), eq(discountCodes.id, parsed.id), eq(discountCodes.method, "code")));
  return row?.id ?? null;
}

export const redeemCodeMutationResolvers = {
  async discountRedeemCodeBulkAdd(_parent: unknown, { discountId, codes }: { discountId: string; codes: { code: string }[] }, ctx: AdminGraphqlCtx) {
    // Shopify answers more than 250 codes with a top-level error and no data.
    if (codes.length > MAX_BULK_CODES) {
      throw new GraphQLError(`The input array size of ${codes.length} is greater than the maximum allowed of ${MAX_BULK_CODES}.`, { extensions: { code: "MAX_INPUT_SIZE_EXCEEDED", argumentName: "codes" } });
    }
    try {
      const id = await codeDiscountId(ctx, discountId);
      if (!id) return { bulkCreation: null, userErrors: [noDiscount(["discountId"])] };
      const done = await runGoverned(ctx, "cm.discount.redeem_codes_add", { id, codes: codes.map((c) => c.code) }, { field: ["codes"], allowedCodes: DISCOUNT_CODES });
      if (!done.ok) return { bulkCreation: null, userErrors: done.userErrors };
      const row = await getBulkCreation(ctx.db, ctx.orgId, (done.result.body as { id: string }).id);
      return { bulkCreation: row ? bulkCreationNode(ctx, row) : null, userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, ["codes"], DISCOUNT_CODES);
      if (!errors) throw error;
      return { bulkCreation: null, userErrors: errors };
    }
  },

  async discountCodeRedeemCodeBulkDelete(_parent: unknown, args: { discountId: string; ids?: string[] | null; search?: string | null; savedSearchId?: string | null }, ctx: AdminGraphqlCtx) {
    const refused = (field: string[], message: string, code: string) => ({ job: null, userErrors: [{ field, message, code }] });
    const field = [args.savedSearchId != null ? "savedSearchId" : args.search != null ? "search" : "ids"];
    if (field[0] === "ids" && !args.ids?.length) return refused(field, "Provide the ids of the codes to delete", "MISSING_ARGUMENT");
    try {
      const action = "cm.discount.redeem_codes_delete";
      const params = await catalogSnapshot(ctx, action, args, async () => {
        const id = await codeDiscountId(ctx, args.discountId);
        if (!id) throw userError(404, ["discountId"], NO_CODE_DISCOUNT, "INVALID");
        const query = await selectionQuery(ctx, "DISCOUNT_REDEEM_CODE", args, ["code"]);
        if (query == null) {
          return { id, ids: args.ids!.map(gid => {
            const parsed = parseTypedGid(gid, REDEEM_CODE);
            if (parsed?.kind !== "uuid") throw userError(400, ["ids"], "A code id is not a code of this discount", "INVALID");
            return parsed.id;
          }) };
        }
        // A partial-code search must use the same match as the connection, including its protected first code.
        const term = codeQuery(query);
        if (!term) throw userError(400, field, "A code is required.", "INVALID");
        const primary = await ctx.db.select({ id: discountCodes.id }).from(discountCodes).where(and(
          eq(discountCodes.orgId, ctx.orgId), eq(discountCodes.id, id), sql`strpos(${discountCodes.code}, ${term}) > 0`));
        if (primary.length) throw userError(400, field, "The selection includes the discount's first code.", "INVALID");
        const c = discountRedeemCodes;
        const rows = await ctx.db.select({ id: c.id }).from(c).where(and(eq(c.orgId, ctx.orgId), eq(c.discountId, id),
          sql`strpos(${c.code}, ${term}) > 0`)).orderBy(c.id).limit(MAX_BULK_CODES + 1);
        if (!rows.length || rows.length > MAX_BULK_CODES) throw userError(400, field, `Select 1 to ${MAX_BULK_CODES} additional codes.`, "INVALID");
        return { id, ids: rows.map(row => row.id) };
      });
      const done = await runGoverned(ctx, action, params, { field, allowedCodes: DISCOUNT_CODES });
      if (!done.ok) return { job: null, userErrors: done.userErrors };
      ctx.memo.clear();
      return { job: completedJob(done.request.id), userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, field, DISCOUNT_CODES);
      if (!errors) throw error;
      return { job: null, userErrors: errors };
    }
  },
};

export const redeemCodeQueryResolvers = {
  discountCodesCount: async (_parent: unknown, args: CountArgs, ctx: AdminGraphqlCtx) => {
    const { limit = 10_000 } = args;
    if (limit != null && limit < 0) throw new GraphQLError("Count limit must be non-negative.", { extensions: { code: "BAD_USER_INPUT" } });
    const code = sql`c.code`;
    const filter = searchInSql(args.query, (field, op, value, prefix) => {
      switch (field) {
        case "id": return idMatches(sql`null::bigint`, sql`c.id`, value, REDEEM_CODE, op);
        case "times_used": return numberMatches(sql`c.uses`, op, value);
        case "code": return textMatches(code, value, prefix, true);
        default: throw new GraphQLError("Unsupported discount code filter: " + field, { extensions: { code: "BAD_USER_INPUT" } });
      }
    }, (value, prefix) => textMatches(code, value, prefix));
    // The first code belongs to the discount itself. Additional codes have independent counters.
    const [row] = (await ctx.db.execute<{ total: number }>(sql`
      select count(*)::int as total from (
        select 1 from (
          select d.id, d.code, d.used_count + coalesce((
            select sum(s.used_count) from base.cm__discount_code_use_shards s
            where s.org_id = d.org_id and s.discount_id = d.id
          ), 0) as uses
          from base.cm__discount_codes d where d.org_id = ${ctx.orgId} and d.code is not null
          union all
          select id, code, used_count from base.cm__discount_redeem_codes where org_id = ${ctx.orgId}
        ) c where ${filter ?? sql`true`} limit ${limit == null ? null : limit + 1}
      ) matches`)).rows;
    return countResult(row.total, args);
  },
  async discountRedeemCodeBulkCreation(_parent: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) {
    const parsed = parseTypedGid(id, "DiscountRedeemCodeBulkCreation");
    if (parsed?.kind !== "uuid") return null;
    const row = await getBulkCreation(ctx.db, ctx.orgId, parsed.id);
    return row ? bulkCreationNode(ctx, row) : null;
  },
};
