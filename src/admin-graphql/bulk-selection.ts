import { userError } from "../admin/input.ts";
import type { Params } from "../governance/port.ts";
import { catalogSnapshot, completedJob } from "./catalog-lifecycle.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { mapWriteError, runGoverned } from "./mutations.ts";
import { savedQuery } from "./saved-searches.ts";
import { checkInputSize } from "./paging.ts";

export type Selection = { ids?: string[] | null; search?: string | null; savedSearchId?: string | null; tags?: string[] };

// The read parser tolerates incomplete expressions. A write must consume a complete filter,
// since an ignored token could expand the selection to the whole shop.
export async function selectionQuery(ctx: AdminGraphqlCtx, resource: "DRAFT_ORDER" | "PRICE_RULE" | "DISCOUNT_REDEEM_CODE", args: Selection, fields: string[]) {
  const supplied = [args.ids, args.savedSearchId, args.search].filter(value => value != null).length;
  if (supplied !== 1) throw userError(400, null, "Give exactly one selection.", supplied ? "TOO_MANY_ARGUMENTS" : "MISSING_ARGUMENT");
  if (args.ids) {
    if (!args.ids.length) throw userError(400, ["ids"], "Select at least one ID.", "BLANK");
    return;
  }
  const raw = args.savedSearchId != null ? await savedQuery(ctx, args.savedSearchId, resource) : args.search;
  if (raw == null) throw userError(400, ["savedSearchId"], "Saved search not found for this resource.", "INVALID");
  const query = raw.trim();
  const match = /^([a-z_]+):("[^"*\\\r\n]+"|'[^'*\\\r\n]+'|[\p{L}\p{N}_-]+)$/u.exec(query);
  if (!match || !fields.includes(match[1]) || !match[2].replace(/^['"]|['"]$/g, "").trim()) {
    throw userError(400, [args.savedSearchId != null ? "savedSearchId" : "search"], `Use one filter from ${fields.join(", ")} or supply IDs.`, "INVALID");
  }
  return query;
}

export async function bulkJob(
  ctx: AdminGraphqlCtx, action: "cm.discount.bulk" | "cm.draft_order.bulk", args: Selection,
  intent: Params, prepare: () => Promise<Params>, allowedCodes?: Set<string>,
) {
  const field = [args.ids ? "ids" : args.savedSearchId != null ? "savedSearchId" : "search"];
  if (args.ids) checkInputSize("ids", args.ids.length);
  if (args.tags) checkInputSize("tags", args.tags.length);
  try {
    const params = await catalogSnapshot(ctx, action, { ...intent, ...args }, prepare);
    const ran = await runGoverned(ctx, action, params, { field, allowedCodes, fallbackCode: "INVALID" });
    if (!ran.ok) return { job: null, userErrors: ran.userErrors };
    ctx.memo.clear();
    return { job: completedJob(ran.request.id), userErrors: [] };
  } catch (e) {
    const userErrors = mapWriteError(e, field, allowedCodes);
    if (!userErrors) throw e;
    return { job: null, userErrors };
  }
}
