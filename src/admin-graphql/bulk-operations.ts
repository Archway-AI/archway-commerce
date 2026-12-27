// Shopify 2026-10 bulk operations over Admin GraphQL: stagedUploadsCreate, bulkOperationRunQuery, bulkOperationRunMutation, bulkOperationCancel,
// bulkOperations, currentBulkOperation, bulkOperation and node(id). Each write is governed (cm.bulk_operation.*, cm.staged_upload.create). An app sees and cancels only
// its own operations; a staff or agent key, the shop's (those no app ran). The inner query or mutation is checked before anything is stored
// (src/bulk-operations/inner.ts), and the worker runs it later as its creator (src/bulk-operations/worker.ts).
import { GraphQLError, type GraphQLResolveInfo } from "graphql";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { bulkOperations, stagedUploads } from "../db/schema.ts";
import type { Actor } from "../governance/port.ts";
import { shownBody } from "../governance/run.ts";
import { iso } from "../format.ts";
import { checkBulkMutation, planBulkQuery } from "../bulk-operations/inner.ts";
import {
  bulkResultUrl, currentOperation, findOperation, isActive, operationGid, operationScope, shownStatus, stagedUploadIdOf, stagedUploadPath, stagedUploadUrl,
} from "../bulk-operations/store.ts";
import type { BulkOperationRow, BulkSigning, Reader } from "../bulk-operations/store.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { legacyIdFromString, parseTypedGid } from "./gids.ts";
import { paginateInSql, type PageArgs } from "./paging.ts";
import { searchId } from "./search.ts";
import { dateMatches, searchInSql } from "./sql-search.ts";
import { runGoverned } from "./mutations.ts";
import type { GenericUserError } from "./mutations.ts";

const QUERY_CODES = new Set(["INVALID", "OPERATION_IN_PROGRESS", "LIMIT_REACHED", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);
const MUTATION_CODES = new Set([
  "INTERNAL_FILE_SERVER_ERROR", "INVALID_MUTATION", "INVALID_STAGED_UPLOAD_FILE", "NO_SUCH_FILE", "OPERATION_IN_PROGRESS", "LIMIT_REACHED", "PENDING_APPROVAL", "GOVERNANCE_DENIED",
]);

const signingOf = (ctx: AdminGraphqlCtx): BulkSigning => ctx.bulkSigning ?? { publicUrl: "" };
const readerOf = (ctx: AdminGraphqlCtx): Reader => ({ appId: ctx.credential.app?.appId ?? null });
const appScopes = (ctx: AdminGraphqlCtx) => (ctx.credential.app ? { scopes: [...ctx.credential.app.scopes].sort() } : {});
const refusal = (field: string, message: string, code: string): GenericUserError[] => [{ field: [field], message, code }];

/**
 * Shopify's BulkOperation. Its links go only to a reader who may read what it holds: an operation run with the right to read personal data gives no
 * link to a key without it. The query text goes to its creator, or a reader who may read personal data (a query can name a customer in its search).
 */
export function bulkOperationNode(ctx: AdminGraphqlCtx, row: BulkOperationRow, now = new Date()) {
  const status = shownStatus(row, now);
  const links = status !== "expired" && (ctx.canReadPii || !row.canReadPii) && !(row.urlExpiresAt && row.urlExpiresAt <= now);
  return {
    __typename: "BulkOperation",
    id: operationGid(row), status: status.toUpperCase(), errorCode: row.errorCode, type: row.type.toUpperCase(),
    query: ctx.canReadPii || (row.actor as Actor).id === ctx.credential.actor.id ? row.query : "",
    objectCount: String(row.objectCount), rootObjectCount: String(row.rootObjectCount), fileSize: row.fileSize === null ? null : String(row.fileSize),
    url: links && row.status === "completed" ? bulkResultUrl(signingOf(ctx), row, false) : null,
    partialDataUrl: links && row.status !== "completed" ? bulkResultUrl(signingOf(ctx), row, true) : null,
    createdAt: iso(row.createdAt), completedAt: row.completedAt ? iso(row.completedAt) : null,
  };
}

async function byGid(ctx: AdminGraphqlCtx, id: string): Promise<BulkOperationRow | null> {
  const typed = parseTypedGid(id, "BulkOperation");
  if (!typed) return null;
  return findOperation(ctx.db, ctx.orgId, readerOf(ctx), typed.kind === "legacy" ? { legacyId: typed.legacyId } : { id: typed.id });
}

export const resolveBulkOperationNode = async (ctx: AdminGraphqlCtx, id: string) => {
  const row = await byGid(ctx, id);
  return row ? bulkOperationNode(ctx, row) : null;
};

/** The operation a governed run created, as the caller reads it. */
async function created(ctx: AdminGraphqlCtx, result: Parameters<typeof shownBody>[0]) {
  const { bulkOperation } = shownBody(result) as { bulkOperation: { id: string } };
  const row = await findOperation(ctx.db, ctx.orgId, readerOf(ctx), { id: bulkOperation.id });
  return row ? bulkOperationNode(ctx, row) : null;
}

type ListArgs = PageArgs & { query?: string | null; sortKey?: "CREATED_AT" | "COMPLETED_AT" | null };

function invalidFilter(message: string): never {
  throw new GraphQLError(message, { extensions: { code: "BAD_USER_INPUT" } });
}

function operationPage(ctx: AdminGraphqlCtx, args: ListArgs) {
  const now = new Date();
  const op = bulkOperations;
  const scope = operationScope(ctx.orgId, readerOf(ctx));
  const search = searchInSql(args.query, (field, operator, value, prefix) => {
    if (prefix || !value) return invalidFilter("Bulk operation filters require a complete value.");
    if (field === "created_at") {
      return dateMatches(op.createdAt, operator, value) ?? invalidFilter("Invalid bulk operation creation date.");
    }
    if (field === "id") {
      const id = legacyIdFromString(searchId(value, "BulkOperation"));
      if (id == null) return invalidFilter("Expected a numeric bulk operation ID.");
      return sql`${op.legacyId} ${sql.raw(operator)} ${id.toString()}::bigint`;
    }
    if (operator !== "=") return invalidFilter("Only created_at and id support comparisons.");
    const normalized = value.toLowerCase();
    if (field === "operation_type" && (normalized === "query" || normalized === "mutation")) return eq(op.type, normalized);
    if (field === "status" && ["created", "running", "canceling", "canceled", "completed", "expired", "failed"].includes(normalized)) {
      // Filter on the same status as the node, including the instant at which a result expires.
      return sql`case when ${op.status} = 'completed' and ${op.urlExpiresAt} <= ${now.toISOString()}::timestamptz
        then 'expired' else ${op.status} end = ${normalized}`;
    }
    return invalidFilter("Unsupported bulk operation filter or value. Use id, created_at, status or operation_type.");
  }, () => invalidFilter("Use a named bulk operation filter."));
  // Incomplete operations follow finished ones by default. A non-null key keeps a cursor
  // on either side of that boundary usable in both directions.
  const sort = args.sortKey === "COMPLETED_AT" ? sql`coalesce(${op.completedAt}, '-infinity'::timestamptz)` : op.createdAt;
  return paginateInSql(ctx.db, op, "BulkOperation", scope, and(scope, search),
    { columns: [sort, op.legacyId], descending: true }, args, row => bulkOperationNode(ctx, row, now), {
      // bulkResultUrl needs presence only. The JSONL itself can be several MB per row.
      resultFallback: sql<string | null>`case when ${op.resultFallback} is not null then '' end`,
      partialFallback: sql<string | null>`case when ${op.partialFallback} is not null then '' end`,
    });
}

export const bulkOperationQueryResolvers: Record<string, (parent: unknown, args: any, ctx: AdminGraphqlCtx) => unknown> = {
  bulkOperation: (_p, { id }: { id: string }, ctx) => resolveBulkOperationNode(ctx, id),
  bulkOperations: (_p, args: ListArgs, ctx) => operationPage(ctx, args),
  currentBulkOperation: async (_p, { type }: { type?: "QUERY" | "MUTATION" | null }, ctx) => {
    const row = await currentOperation(ctx.db, ctx.orgId, readerOf(ctx), type === "MUTATION" ? "mutation" : "query");
    return row ? bulkOperationNode(ctx, row) : null;
  },
};

type Resolver = (parent: unknown, args: any, ctx: AdminGraphqlCtx, info: GraphQLResolveInfo) => unknown;

export const bulkOperationMutationResolvers: Record<string, Resolver> = {
  bulkOperationRunQuery: async (_p, { query, groupObjects }: { query: string; groupObjects?: boolean | null }, ctx, info) => {
    const planned = planBulkQuery(info.schema, query, ctx.credential.app?.scopes);
    if (!planned.ok) return { bulkOperation: null, userErrors: refusal("query", planned.refusal.message, planned.refusal.code) };
    const ran = await runGoverned(ctx, "cm.bulk_operation.run_query", { body: { query, groupObjects: groupObjects === true, ...appScopes(ctx) } },
      { field: ["query"], allowedCodes: QUERY_CODES, fallbackCode: "INVALID" });
    if (!ran.ok) return { bulkOperation: null, userErrors: ran.userErrors };
    return { bulkOperation: await created(ctx, ran.result), userErrors: [] };
  },

  bulkOperationRunMutation: async (_p, { mutation, stagedUploadPath: path }: { mutation: string; stagedUploadPath: string }, ctx, info) => {
    const checked = checkBulkMutation(info.schema, mutation, ctx.credential.app?.scopes);
    if (!checked.ok) return { bulkOperation: null, userErrors: refusal("mutation", checked.refusal.message, checked.refusal.code) };
    // The file must be one this caller uploaded: another app's (or the shop's) staged file is no file at all.
    const uploadId = stagedUploadIdOf(ctx.orgId, path);
    const appId = readerOf(ctx).appId;
    const [upload] = uploadId ? await ctx.db.select({ id: stagedUploads.id }).from(stagedUploads).where(and(
      eq(stagedUploads.orgId, ctx.orgId), eq(stagedUploads.id, uploadId), isNotNull(stagedUploads.uploadedAt), appId ? eq(stagedUploads.appId, appId) : isNull(stagedUploads.appId),
    )) : [];
    if (!upload) return { bulkOperation: null, userErrors: refusal("stagedUploadPath", "The staged upload file does not exist.", "NO_SUCH_FILE") };
    const ran = await runGoverned(ctx, "cm.bulk_operation.run_mutation", { body: { mutation, stagedUploadPath: path, ...appScopes(ctx) } },
      { field: ["mutation"], allowedCodes: MUTATION_CODES, fallbackCode: "INVALID_MUTATION" });
    if (!ran.ok) return { bulkOperation: null, userErrors: ran.userErrors };
    return { bulkOperation: await created(ctx, ran.result), userErrors: [] };
  },

  bulkOperationCancel: async (_p, { id }: { id: string }, ctx) => {
    const row = await byGid(ctx, id);
    if (!row) return { bulkOperation: null, userErrors: refusal("id", "Bulk operation does not exist", "NOT_FOUND") };
    if (!isActive(row.status)) return { bulkOperation: bulkOperationNode(ctx, row), userErrors: refusal("id", `A bulk operation cannot be canceled when it is ${row.status}`, "INVALID") };
    const ran = await runGoverned(ctx, "cm.bulk_operation.cancel", { id: row.id }, { field: ["id"] });
    if (!ran.ok) return { bulkOperation: null, userErrors: ran.userErrors };
    // The payload answers what the cancel did: a running operation it asked to stop is CANCELING, even if the worker has stopped it since.
    const left = (shownBody(ran.result) as { bulkOperation: { status: BulkOperationRow["status"] } }).bulkOperation.status;
    const shown = left === "canceling" ? { ...row, status: left } : await findOperation(ctx.db, ctx.orgId, readerOf(ctx), { id: row.id });
    return { bulkOperation: shown && bulkOperationNode(ctx, shown), userErrors: [] };
  },

  stagedUploadsCreate: async (_p, { input }: { input: { resource: string; filename: string; mimeType: string; httpMethod?: string | null }[] }, ctx) => {
    const signing = signingOf(ctx);
    if (!signing.secret) return { stagedTargets: null, userErrors: refusal("input", "Staged uploads need the deployment's signing secret (ARCHWAY_CUSTOMER_SECRET).", "INVALID") };
    const unsupported = input.findIndex((u) => u.resource !== "BULK_MUTATION_VARIABLES");
    if (unsupported >= 0) {
      return { stagedTargets: null, userErrors: [{ field: ["input", String(unsupported), "resource"], message: `${input[unsupported].resource} uploads are not supported here: only BULK_MUTATION_VARIABLES.`, code: "INVALID" }] };
    }
    const ran = await runGoverned(ctx, "cm.staged_upload.create", { body: { uploads: input.map((u) => ({ filename: u.filename, mimeType: u.mimeType })) } }, { field: ["input"] });
    if (!ran.ok) return { stagedTargets: null, userErrors: ran.userErrors };
    const ids = (shownBody(ran.result) as { stagedUploads: { id: string }[] }).stagedUploads.map((u) => u.id);
    const rows = await ctx.db.select().from(stagedUploads).where(and(eq(stagedUploads.orgId, ctx.orgId), inArray(stagedUploads.id, ids)));
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
      stagedTargets: ids.map((id) => byId.get(id)!).map((row) => ({
        url: stagedUploadUrl(signing, row), resourceUrl: null,
        parameters: [
          { name: "key", value: stagedUploadPath(row) }, { name: "Content-Type", value: row.mimeType },
          { name: "success_action_status", value: "201" }, { name: "acl", value: "private" },
        ],
      })),
      userErrors: [],
    };
  },
};
