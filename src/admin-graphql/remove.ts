import { UserError } from "../admin/input.ts";
import { shownBody } from "../governance/run.ts";
import { validateRemovePlan, type RemovePlan } from "../returns/remove.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { returnNode, visibleReturn, withReturnReceipt, type ReturnResult } from "./returns.ts";

type RemoveArgs = {
  returnId: string;
  returnLineItems?: RemovePlan["returnLineItems"] | null;
  exchangeLineItems?: RemovePlan["exchangeLineItems"] | null;
};

const codes = new Set([
  "INVALID", "INVALID_STATE", "NOT_FOUND", "NOT_EDITABLE", "BLANK", "FEATURE_NOT_ENABLED",
  "MISSING_PERMISSION", "PENDING_APPROVAL", "GOVERNANCE_DENIED",
]);

function lineId(value: string, type: "ReturnLineItem" | "ExchangeLineItem", field: string) {
  const parsed = parseTypedGid(value, type);
  if (parsed?.kind !== "uuid") throw new UserError(404, "Line not found.", { field });
  return parsed.id;
}

export async function removeFromReturn(_: unknown, args: RemoveArgs, ctx: AdminGraphqlCtx) {
  const field = ["returnId"];
  try {
    const target = await visibleReturn(ctx, args.returnId);
    if (!target) throw new UserError(404, "Return not found.", { field });
    const { ret, order } = target;
    const prior = await findPriorGovRequest(ctx, "cm.return.remove");
    const plan: RemovePlan = {
      id: ret.id, expectedVersion: typeof prior?.expectedVersion === "number" ? prior.expectedVersion : ret.version,
      returnLineItems: (args.returnLineItems ?? []).map((item, index) => ({
        returnLineItemId: lineId(item.returnLineItemId, "ReturnLineItem", `returnLineItems[${index}].returnLineItemId`),
        quantity: item.quantity,
      })),
      exchangeLineItems: (args.exchangeLineItems ?? []).map((item, index) => ({
        exchangeLineItemId: lineId(item.exchangeLineItemId, "ExchangeLineItem", `exchangeLineItems[${index}].exchangeLineItemId`),
        quantity: item.quantity,
      })),
    };
    validateRemovePlan(plan);
    const ran = await runGoverned(ctx, "cm.return.remove", plan, { field, allowedCodes: codes });
    if (!ran.ok) return { return: null, userErrors: ran.userErrors };
    ctx.memo.clear();
    const resultCtx = withReturnReceipt(ctx, ret, ran.request, shownBody(ran.result) as ReturnResult);
    return { return: returnNode(resultCtx, order, resultCtx.returnReceipt.row), userErrors: [] };
  } catch (error) {
    const userErrors = mapWriteError(error, field, codes);
    if (!userErrors) throw error;
    return { return: null, userErrors };
  }
}
