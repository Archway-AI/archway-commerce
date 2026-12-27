import { and, eq } from "drizzle-orm";
import { govRequests } from "../db/schema.ts";
import { paramsDigest } from "../governance/canonical.ts";
import type { Params } from "../governance/port.ts";
import { completedJob } from "./catalog-lifecycle.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, runGoverned } from "./mutations.ts";
import { findOrderByGid, orderNode } from "./queries.ts";

const action = "cm.order.cancel";
const allowedCodes = new Set(["GOVERNANCE_DENIED", "PENDING_APPROVAL", "NOT_FOUND", "INVALID", "INTERNAL_ERROR"]);

type Cancel = {
  orderId: string;
  reason: string;
  restock: boolean;
  notifyCustomer?: boolean | null;
  staffNote?: string | null;
  refundMethod?: { originalPaymentMethodsRefund?: boolean | null; storeCreditRefund?: { expiresAt?: string | null } | null } | null;
};

function failed(field: string, message: string, code = "INVALID") {
  return { orderCancelUserErrors: [{ code, field: [field], message }] };
}

function completed(ctx: AdminGraphqlCtx, requestId: string, orderId: string) {
  return {
    __typename: "OrderCancelJobResult", id: adminGid("OrderCancelJobResult", requestId), status: "SUCCEEDED", done: true, errors: [],
    order: async () => {
      const row = await findOrderByGid(ctx, adminGid("Order", orderId));
      return row ? orderNode(ctx, row) : null;
    },
  };
}

export async function orderCancelResultNode(ctx: AdminGraphqlCtx, rawId: string) {
  const key = parseTypedGid(rawId, "OrderCancelJobResult");
  if (key?.kind !== "uuid") return null;
  const [row] = await ctx.db.select({ params: govRequests.params }).from(govRequests).where(and(
    eq(govRequests.orgId, ctx.orgId), eq(govRequests.id, key.id), eq(govRequests.requesterId, ctx.credential.actor.id),
    eq(govRequests.action, action), eq(govRequests.status, "executed"),
  ));
  const params = row?.params as Params | undefined;
  if (!params?.inputDigest || typeof params.idOrNumber !== "string") return null;
  const order = await findOrderByGid(ctx, adminGid("Order", params.idOrNumber));
  return order ? completed(ctx, key.id, order.id) : null;
}

export const orderCancelMutationResolvers = {
  async orderCancel(_: unknown, args: Cancel, ctx: AdminGraphqlCtx) {
    const order = await findOrderByGid(ctx, args.orderId);
    if (!order) return failed("orderId", "Order not found.", "NOT_FOUND");
    // A separate governed refund may require another approval. Never cancel
    // first and leave a requested refund unapplied.
    if (args.refundMethod?.originalPaymentMethodsRefund || args.refundMethod?.storeCreditRefund) {
      return failed("refundMethod", "Use refundCreate separately before cancelling with no refund.");
    }
    if (args.staffNote && Array.from(args.staffNote).length > 255) return failed("staffNote", "Enter at most 255 characters.");
    const body = {
      reason: args.reason.toLowerCase(), restock: args.restock,
      notifyCustomer: args.notifyCustomer ?? false, staffNote: args.staffNote ?? null,
    };
    const inputDigest = paramsDigest({ idOrNumber: order.id, body });
    const prior = await findPriorGovRequest(ctx, action);
    if (prior && prior.inputDigest !== inputDigest) return failed("orderId", "This key already identifies a different cancellation.");
    const params = prior ?? { idOrNumber: order.id, expectedVersion: order.version, body, inputDigest };
    const run = await runGoverned(ctx, action, params, { field: ["orderId"], allowedCodes });
    if (!run.ok) return { orderCancelUserErrors: run.userErrors };
    return { job: completedJob(run.request.id), jobResult: completed(ctx, run.request.id, order.id), orderCancelUserErrors: [] };
  },
};
