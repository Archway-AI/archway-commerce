import { and, eq } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { satisfies } from "../apps/scopes.ts";
import { returnLines } from "../db/schema.ts";
import { shownBody } from "../governance/run.ts";
import { minorAsNumber, sumMinor } from "../money/money.ts";
import { checkRefund, parseStoredRefundParams, refuseReplacementCard, RefundError } from "../orders/refund.ts";
import { projectedReceipt, type ProcessPlan, type ProcessReceipt } from "../returns/process.ts";
import type { DispositionInput, disposeReturn } from "../returns/reverse.ts";
import { noteOf, returnDetail, type OrderRow } from "../returns/store.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseMoneyToMinor, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { findLocationByGid } from "./queries.ts";
import { returnNode, visibleReturn } from "./returns.ts";
import { reverseLinesForReceipt } from "./reverse.ts";

type Disposition = {
  reverseFulfillmentOrderLineItemId: string;
  quantity: number;
  locationId?: string | null;
  dispositionType: DispositionInput["dispositionType"];
};

type IssueRefund = {
  orderTransactions: { transactionAmount: { amount: unknown; currencyCode: string }; parentId: string }[];
  allowOverRefunding?: boolean | null;
  refundMethods?: unknown[] | null;
};

type ProcessInput = {
  returnId: string;
  returnLineItems?: { id: string; quantity: number; dispositions?: Disposition[] | null }[] | null;
  exchangeLineItems?: unknown[] | null;
  refundDuties?: unknown[] | null;
  refundShipping?: unknown;
  tipLineId?: string | null;
  financialTransfer?: { issueRefund?: IssueRefund | null } | null;
  note?: string | null;
  notifyCustomer?: boolean | null;
};

const codes = new Set(["INVALID", "INVALID_STATE", "NOT_FOUND", "BLANK", "FEATURE_NOT_ENABLED", "MISSING_PERMISSION", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);
const refundPath = "input.financialTransfer.issueRefund";

function unsupported(field: string): never {
  throw new UserError(422, "This return processing option is unavailable.", { field, code: "FEATURE_NOT_ENABLED" });
}

function lineId(gid: string, type: string, field: string) {
  const id = parseTypedGid(gid, type);
  if (id?.kind !== "uuid") throw new UserError(404, "Line not found.", { field });
  return id.id;
}

async function disposition(ctx: AdminGraphqlCtx, input: Disposition, path: string, parent?: string) {
  const key = path + ".reverseFulfillmentOrderLineItemId";
  const id = lineId(input.reverseFulfillmentOrderLineItemId, "ReverseFulfillmentOrderLineItem", key);
  if (parent && parent !== id) throw new UserError(422, "Disposition belongs to another return line.", { field: key });
  if (input.quantity < 1) throw new UserError(422, "Quantity must be positive.", { field: path + ".quantity" });
  const location = input.locationId == null ? null : await findLocationByGid(ctx, input.locationId);
  if (input.locationId != null && !location) throw new UserError(404, "Location not found.", { field: path + ".locationId" });
  if (input.dispositionType === "RESTOCKED" && !location) {
    throw new UserError(422, "Select a restocking location.", { field: path + ".locationId", code: "BLANK" });
  }
  return { returnLineItemId: id, dispositionType: input.dispositionType, quantity: input.quantity, locationId: location?.id ?? null };
}

export async function reverseFulfillmentOrderDispose(_: unknown, args: { dispositionInputs: Disposition[] }, ctx: AdminGraphqlCtx) {
  const field = ["dispositionInputs"];
  try {
    if (!args.dispositionInputs.length) throw new UserError(422, "Provide a disposition.", { field, code: "BLANK" });
    const dispositions = [];
    for (const [i, value] of args.dispositionInputs.entries()) dispositions.push(await disposition(ctx, value, "dispositionInputs[" + i + "]"));
    const [line] = await ctx.db.select({ returnId: returnLines.returnId }).from(returnLines)
      .where(and(eq(returnLines.orgId, ctx.orgId), eq(returnLines.id, dispositions[0].returnLineItemId)));
    const target = line && await visibleReturn(ctx, adminGid("Return", line.returnId));
    if (!target) throw new UserError(404, "Line not found.", { field: [...field, "0", "reverseFulfillmentOrderLineItemId"] });
    const { ret, order } = target;
    const prior = await findPriorGovRequest(ctx, "cm.return.dispose");
    const params = { id: ret.id, expectedVersion: prior?.expectedVersion ?? ret.version, dispositions };
    const ran = await runGoverned(ctx, "cm.return.dispose", params, { field, allowedCodes: codes });
    if (!ran.ok) return { reverseFulfillmentOrderLineItems: null, userErrors: ran.userErrors };
    ctx.memo.clear();
    const saved = shownBody(ran.result) as Awaited<ReturnType<typeof disposeReturn>>;
    const ids = [...new Set(dispositions.map(item => item.returnLineItemId))];
    const nodes = await reverseLinesForReceipt(ctx, order, ret, ids, saved.dispositions);
    return { reverseFulfillmentOrderLineItems: nodes, userErrors: [] };
  } catch (error) {
    const userErrors = mapWriteError(error, field, codes);
    if (!userErrors) throw error;
    return { reverseFulfillmentOrderLineItems: null, userErrors };
  }
}

function refundParams(order: OrderRow, plan: ProcessPlan, refund: IssueRefund, notify: boolean) {
  if (refund.allowOverRefunding) unsupported(refundPath + ".allowOverRefunding");
  if (refund.refundMethods?.length) unsupported(refundPath + ".refundMethods");
  const prefix = refundPath + ".orderTransactions";
  if (!refund.orderTransactions.length) throw new UserError(422, "Provide an original transaction.", { field: prefix, code: "BLANK" });
  const transactions = refund.orderTransactions.map(({ parentId, transactionAmount }, i) => {
    const path = prefix + "[" + i + "]";
    const id = lineId(parentId, "OrderTransaction", path + ".parentId");
    if (transactionAmount.currencyCode !== order.currency) {
      throw new UserError(422, "Currency must match the original payment.", { field: path + ".transactionAmount.currencyCode" });
    }
    const minor = parseMoneyToMinor(transactionAmount.amount, order.currency);
    if (!minor || minor < 0n || minor > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new UserError(422, "Provide a positive refund amount.", { field: path + ".transactionAmount.amount" });
    }
    return { parentId: id, amountMinor: minorAsNumber(minor) };
  });
  const amount = sumMinor(transactions.map(tx => BigInt(tx.amountMinor)));
  if (amount > BigInt(Number.MAX_SAFE_INTEGER)) throw new UserError(422, "Refund is too large.", { field: prefix });
  return {
    idOrNumber: order.id, returnId: plan.id, amountMinor: minorAsNumber(amount),
    reason: plan.note ?? "Refund for processed return", transactions, notify, surface: "graphql", processReturn: plan,
  };
}

export async function returnProcess(_: unknown, { input }: { input: ProcessInput }, ctx: AdminGraphqlCtx) {
  const field = ["input"];
  try {
    const app = ctx.credential.app;
    if (input.financialTransfer && app && !satisfies(app.scopes, ["write_orders"])) {
      throw new UserError(403, "Refunds require write_orders.", { field: "input.financialTransfer", code: "MISSING_PERMISSION" });
    }
    const target = await visibleReturn(ctx, input.returnId);
    if (!target) throw new UserError(404, "Return not found.", { field: "input.returnId" });
    const { ret, order } = target;
    if (input.exchangeLineItems?.length) unsupported("input.exchangeLineItems");
    if (input.refundDuties?.length) unsupported("input.refundDuties");
    if (input.refundShipping != null) unsupported("input.refundShipping");
    if (input.tipLineId != null) unsupported("input.tipLineId");
    const refund = input.financialTransfer?.issueRefund;
    if (input.financialTransfer && !refund) throw new UserError(422, "Choose a financial transfer.", { field: "input.financialTransfer" });
    if (refund && ctx.runtime.gov.mode === "base") unsupported("input.financialTransfer");
    if (!input.returnLineItems?.length) throw new UserError(422, "Provide at least one return line.", { field: "input.returnLineItems", code: "BLANK" });
    const action = refund ? "cm.payment.refund" : "cm.return.process";
    const prior = await findPriorGovRequest(ctx, action);
    const previous = (refund ? prior?.processReturn : prior) as ProcessPlan | undefined;
    const plan: ProcessPlan = {
      id: ret.id, expectedVersion: previous?.expectedVersion ?? ret.version, note: noteOf(input.note, "input.note"),
      returnLineItems: [], dispositions: [], notifyCustomer: input.notifyCustomer === true,
    };
    for (const [i, item] of input.returnLineItems.entries()) {
      const path = "input.returnLineItems[" + i + "]";
      const id = lineId(item.id, "ReturnLineItem", path + ".id");
      if (item.quantity < 1) throw new UserError(422, "Quantity must be positive.", { field: path + ".quantity" });
      plan.returnLineItems.push({ returnLineItemId: id, quantity: item.quantity });
      let remaining = item.quantity;
      for (const [j, raw] of (item.dispositions ?? []).entries()) {
        const child = path + ".dispositions[" + j + "]";
        plan.dispositions.push(await disposition(ctx, raw, child, id));
        remaining -= raw.quantity;
        if (remaining < 0) throw new UserError(422, "Disposition exceeds processed quantity.", { field: child + ".quantity" });
      }
    }
    if (!prior) projectedReceipt(await returnDetail(ctx.db, ctx.orgId, ret.id), plan);
    const params = refund ? refundParams(order, plan, refund, input.notifyCustomer === true) : plan;
    if (refund && !prior) {
      const asked = parseStoredRefundParams(params);
      await checkRefund(ctx.db, ctx.orgId, asked);
      await refuseReplacementCard(ctx.db, ctx.orgId, asked, ctx.canReadPii, true);
    }
    const ran = await runGoverned(ctx, action, params, { field, allowedCodes: codes });
    if (!ran.ok) return { return: null, userErrors: ran.userErrors };
    ctx.memo.clear();
    const { processedReturn: saved } = shownBody(ran.result) as { processedReturn: ProcessReceipt };
    const row = { ...ret, status: "open" as const, closedAt: null };
    const received = new Map(saved.returnLineItems.map(line => [line.id, line.processedQuantity]));
    const restocked = new Map(saved.returnLineItems.map(line => [line.id, line.restockedQuantity]));
    const returnReceipt = {
      row, money: saved.money, received, restocked, deliveries: saved.deliveries, dispositions: saved.dispositions, requestId: ran.request.id,
      asOf: ran.request.firstRunAt ?? new Date(saved.updatedAt),
    };
    return { return: returnNode({ ...ctx, memo: new Map(), returnReceipt }, order, row), userErrors: [] };
  } catch (error) {
    if (error instanceof RefundError && error.userErrors?.length) {
      const userErrors = error.userErrors.map(issue => {
        const [name, index, key] = issue.field ?? [];
        const path = ["input", "financialTransfer", "issueRefund", "orderTransactions"];
        if (name === "transactions" && index) path.push(index, key === "parentId" ? key : "transactionAmount");
        return { field: path, code: "INVALID", message: issue.message };
      });
      return { return: null, userErrors };
    }
    const userErrors = mapWriteError(error, field, codes);
    if (!userErrors) throw error;
    return { return: null, userErrors };
  }
}
