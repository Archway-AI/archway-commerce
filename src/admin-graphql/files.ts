import { and, eq, inArray, sql } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { userError } from "../admin/input.ts";
import { filenameSql, filePlan, fileTypes, type fileOperations, type fileReceipt } from "../content/file-batches.ts";
import { files } from "../db/schema.ts";
import { shownBody } from "../governance/run.ts";
import { catalogSnapshot } from "./catalog-lifecycle.ts";
import type { SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { fileNode } from "./file-nodes.ts";
import { parseAdminGid, parseTypedGid } from "./gids.ts";
import { mapWriteError, runGoverned } from "./mutations.ts";
import { paginateInSql, type PageSort } from "./paging.ts";
import { dateMatches, idMatches, numberMatches, searchInSql, textMatches } from "./sql-search.ts";

const updated = sql`coalesce(${files.updatedAt}, ${files.createdAt})`;
const size = sql`coalesce(${files.sizeBytes}, 0)`;

export const fileQueryResolvers = {
  files: (_parent: unknown, args: SearchPageArgs, ctx: AdminGraphqlCtx) => {
    const filter = searchInSql(args.query, (key, op, value, prefix) => {
      switch (key) {
        case "id": {
          const type = parseAdminGid(value)?.type;
          if (!type || type === "File") return idMatches(files.legacyId, files.id, value, "File", op);
          const kind = Object.entries(fileTypes).find(([, name]) => name === type)?.[0];
          return kind ? and(sql`${files.kind} = ${kind}`, idMatches(files.legacyId, files.id, value, type, op)) : sql`false`;
        }
        case "filename": return textMatches(filenameSql, value, prefix);
        case "media_type":
        case "file_type": return sql`${files.kind} = ${value.toLowerCase() === "file" ? "generic_file" : value.toLowerCase()}`;
        case "status": return sql`${value.toUpperCase() === "READY"}`;
        case "created_at": return dateMatches(files.createdAt, op, value);
        case "updated_at": return dateMatches(updated, op, value);
        case "original_upload_size": return numberMatches(size, op, value);
      }
    }, (value, prefix) => textMatches(filenameSql, value, prefix));
    const sort: PageSort = { columns: [files.legacyId] };
    switch (args.sortKey) {
      case "FILENAME": sort.columns.unshift(sql`lower(${filenameSql})`); break;
      case "CREATED_AT": sort.columns.unshift(files.createdAt); break;
      case "UPDATED_AT": sort.columns.unshift(updated); break;
      case "ORIGINAL_UPLOAD_SIZE": sort.columns.unshift(size); break;
      case "RELEVANCE": {
        const term = args.query?.trim().toLowerCase();
        if (!term) throw new GraphQLError("RELEVANCE requires a query.", { extensions: { code: "BAD_USER_INPUT" } });
        sort.columns.unshift(sql`case when lower(${filenameSql}) = ${term} then 0 when starts_with(lower(${filenameSql}), ${term}) then 1 else 2 end`);
      }
    }
    return paginateInSql(ctx.db, files, "File", eq(files.orgId, ctx.orgId), filter, sort, args, fileNode);
  },
};

type Operation = typeof fileOperations[number];
type Input = Record<string, unknown> & { id?: string };
type Args = { files?: Input[]; fileIds?: string[] };
const allowedCodes = new Set(["INVALID", "FILE_DOES_NOT_EXIST", "FILE_LOCKED", "TOO_MANY_ARGUMENTS", "MISSING_ARGUMENTS",
  "INVALID_FILENAME_EXTENSION", "INVALID_FILENAME", "FILENAME_ALREADY_EXISTS", "UNACCEPTABLE_ASSET", "ALT_VALUE_LIMIT_EXCEEDED",
  "MISMATCHED_FILENAME_AND_ORIGINAL_SOURCE", "INVALID_IMAGE_SOURCE_URL", "MISSING_FILENAME_FOR_DUPLICATE_MODE_REPLACE", "UNSUPPORTED_FILE_REFERENCE"]);

async function plan(ctx: AdminGraphqlCtx, operation: Operation, args: Args) {
  if (operation === "create") return filePlan(ctx.db, ctx.orgId, operation, args.files!);
  const inputs: Input[] = args.files ?? args.fileIds!.map((id) => ({ id }));
  const field = operation === "delete" ? "fileIds" : "files";
  if (inputs.length > 250) throw userError(400, [field], "Select at most 250 files.", "TOO_MANY_ARGUMENTS");
  const targets = inputs.map(({ id }, i) => {
    const type = parseAdminGid(id)?.type;
    const target = type && parseTypedGid(id, type);
    if (!target) throw userError(400, [field, i], "File not found.", "FILE_DOES_NOT_EXIST");
    return { type, target };
  });
  const legacy = targets.flatMap(({ target }) => target.kind === "legacy" ? [target.legacyId] : []);
  const byLegacy = new Map<bigint, string>();
  if (legacy.length) {
    const rows = await ctx.db.select({ id: files.id, legacyId: files.legacyId }).from(files)
      .where(and(eq(files.orgId, ctx.orgId), inArray(files.legacyId, legacy)));
    for (const row of rows) byLegacy.set(row.legacyId, row.id);
  }
  return filePlan(ctx.db, ctx.orgId, operation, targets.map(({ type, target }, i) => {
    const id = target.kind === "legacy" ? byLegacy.get(target.legacyId) : target.id;
    if (!id) throw userError(400, [field, i], "File not found.", "FILE_DOES_NOT_EXIST");
    return { ...inputs[i], type, id };
  }));
}

function mutate(operation: Operation) {
  return async (_parent: unknown, args: Args, ctx: AdminGraphqlCtx) => {
    const field = [operation === "delete" ? "fileIds" : "files"];
    const action = "cm.file.batch";
    try {
      const params = await catalogSnapshot(ctx, action, { operation, ...args }, () => plan(ctx, operation, args));
      const ran = await runGoverned(ctx, action, params, { field, allowedCodes });
      if (!ran.ok) return { userErrors: ran.userErrors };
      const receipt = shownBody(ran.result) as { files: ReturnType<typeof fileReceipt>[] };
      ctx.memo.clear();
      const nodes = receipt.files.map(fileNode);
      return operation === "delete" ? { deletedFileIds: nodes.map((node) => node.id), userErrors: [] } : { files: nodes, userErrors: [] };
    } catch (error) {
      const userErrors = mapWriteError(error, field, allowedCodes);
      if (!userErrors) throw error;
      return { userErrors };
    }
  };
}

export const fileMutationResolvers = {
  fileCreate: mutate("create"),
  fileUpdate: mutate("update"),
  fileDelete: mutate("delete"),
};
