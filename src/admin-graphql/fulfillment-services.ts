// Admin GraphQL: fulfillmentServiceCreate, and the fulfilment request mutations (fulfillmentOrderSubmitFulfillmentRequest, ...AcceptFulfillmentRequest,
// ...RejectFulfillmentRequest). Each runs its governed action (src/fulfillment/services.ts); a paused or refused write is a userError.
import { and, eq, gte } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { ordersCutoff } from "../apps/guard.ts";
import { fulfillmentOrders, fulfillmentServices, locations, orders } from "../db/schema.ts";
import { shownBody } from "../governance/run.ts";
import { NOT_SERVICE_APP, ownsRequestTarget } from "../fulfillment/services.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { mapWriteError, runGoverned } from "./mutations.ts";
import type { GenericUserError } from "./mutations.ts";
import { fulfillmentOrderNode, locationNode } from "./queries.ts";

const SERVICE_CODES = new Set(["TAKEN", "BLANK", "INVALID", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);
const REQUEST_CODES = new Set(["FULFILLMENT_ORDER_NOT_FOUND", "FULFILLMENT_ORDER_NOT_SPLITTABLE", "INVALID_FULFILLMENT_ORDER", "INVALID_REQUEST_STATUS", "INVALID", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);

type ServiceRow = typeof fulfillmentServices.$inferSelect;
type CreateArgs = { name: string; callbackUrl?: string | null; trackingSupport?: boolean | null; inventoryManagement?: boolean | null; requiresShippingMethod?: boolean | null };
type SubmitArgs = { id: string; message?: string | null; notifyCustomer?: boolean | null; fulfillmentOrderLineItems?: { id: string; quantity: number }[] | null };
type AcceptArgs = { id: string; message?: string | null; estimatedShippedAt?: string | null };
type RejectArgs = { id: string; reason?: string | null; message?: string | null; lineItems?: { fulfillmentOrderLineItemId: string; message?: string | null }[] | null };

export function fulfillmentServiceNode(ctx: AdminGraphqlCtx, s: ServiceRow) {
  return {
    __typename: "FulfillmentService",
    id: adminGid("FulfillmentService", s.legacyId),
    serviceName: s.name,
    handle: s.handle,
    callbackUrl: s.callbackUrl,
    trackingSupport: s.trackingSupport,
    inventoryManagement: s.inventoryManagement,
    fulfillmentOrdersOptIn: s.fulfillmentOrdersOptIn,
    requiresShippingMethod: true,
    type: "THIRD_PARTY",
    createdAt: s.createdAt.toISOString(),
    location: async () => {
      const [loc] = await ctx.db.select().from(locations).where(and(eq(locations.orgId, ctx.orgId), eq(locations.id, s.locationId)));
      return loc ? locationNode(ctx, loc) : null;
    },
  };
}

/** The fulfilment order a gid names, with its order, inside the caller's order window. */
async function targetOrder(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseTypedGid(rawId, "FulfillmentOrder");
  if (!id) throw new UserError(400, "Expected a FulfillmentOrder ID", { field: "id" });
  const condition = id.kind === "uuid" ? eq(fulfillmentOrders.id, id.id) : eq(fulfillmentOrders.legacyId, id.legacyId);
  const since = ordersCutoff(ctx.credential);
  const [target] = await ctx.db.select({ order: orders, fulfillmentOrder: fulfillmentOrders }).from(fulfillmentOrders)
    .innerJoin(orders, and(eq(orders.orgId, fulfillmentOrders.orgId), eq(orders.id, fulfillmentOrders.orderId)))
    .where(and(eq(fulfillmentOrders.orgId, ctx.orgId), condition, since ? gte(orders.createdAt, since) : undefined));
  if (!target) throw new UserError(404, "Fulfillment order not found", { field: "id", code: "FULFILLMENT_ORDER_NOT_FOUND" });
  return target;
}

async function foNode(ctx: AdminGraphqlCtx, order: typeof orders.$inferSelect, id: string) {
  const [fo] = await ctx.db.select().from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, ctx.orgId), eq(fulfillmentOrders.id, id)));
  return fo ? fulfillmentOrderNode(ctx, order, { ...fo, id: adminGid("FulfillmentOrder", fo.legacyId), storedId: fo.id }) : null;
}

/** Runs one fulfilment request action and answers with the fulfilment order as it is after, under `key`. */
async function requestMutation(ctx: AdminGraphqlCtx, rawId: string, action: "cm.fulfillment_order.submit_request" | "cm.fulfillment_order.accept_request" | "cm.fulfillment_order.reject_request",
  body: Record<string, unknown>, shape: (fo: unknown) => Record<string, unknown>, empty: Record<string, unknown>) {
  const fail = (userErrors: GenericUserError[]) => ({ ...empty, userErrors });
  try {
    const { order, fulfillmentOrder: fo } = await targetOrder(ctx, rawId);
    // Only the service's own app answers its requests: refused before governance stores a request. The action checks again under its lock.
    const app = ctx.credential.app;
    if (app && action !== "cm.fulfillment_order.submit_request" && !(await ownsRequestTarget(ctx.db, ctx.orgId, app.appId, fo.id))) {
      return fail([{ field: ["id"], message: NOT_SERVICE_APP, code: "INVALID_FULFILLMENT_ORDER" }]);
    }
    const ran = await runGoverned(ctx, action, { id: fo.id, body }, { field: ["id"], allowedCodes: REQUEST_CODES });
    if (!ran.ok) return fail(ran.userErrors);
    ctx.memo.clear();
    return { ...shape(await foNode(ctx, order, fo.id)), userErrors: [] };
  } catch (error) {
    const errors = mapWriteError(error, ["id"], REQUEST_CODES);
    if (errors) return fail(errors);
    throw error;
  }
}

export const fulfillmentServiceMutationResolvers = {
  fulfillmentServiceCreate: async (_parent: unknown, args: CreateArgs, ctx: AdminGraphqlCtx) => {
    try {
      const body: Record<string, unknown> = { name: args.name };
      if (args.callbackUrl !== undefined && args.callbackUrl !== null) body.callbackUrl = args.callbackUrl;
      if (typeof args.trackingSupport === "boolean") body.trackingSupport = args.trackingSupport;
      if (typeof args.inventoryManagement === "boolean") body.inventoryManagement = args.inventoryManagement;
      if (typeof args.requiresShippingMethod === "boolean") body.requiresShippingMethod = args.requiresShippingMethod;
      const ran = await runGoverned(ctx, "cm.fulfillment_service.create", { body }, { allowedCodes: SERVICE_CODES });
      if (!ran.ok) return { fulfillmentService: null, userErrors: ran.userErrors };
      const made = shownBody(ran.result) as { fulfillmentService: { id: string } };
      const [service] = await ctx.db.select().from(fulfillmentServices).where(and(eq(fulfillmentServices.orgId, ctx.orgId), eq(fulfillmentServices.id, made.fulfillmentService.id)));
      return { fulfillmentService: service ? fulfillmentServiceNode(ctx, service) : null, userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, [], SERVICE_CODES);
      if (errors) return { fulfillmentService: null, userErrors: errors };
      throw error;
    }
  },
  fulfillmentOrderSubmitFulfillmentRequest: async (_parent: unknown, args: SubmitArgs, ctx: AdminGraphqlCtx) => {
    const body: Record<string, unknown> = { message: args.message ?? undefined, notifyCustomer: args.notifyCustomer ?? undefined };
    if (args.fulfillmentOrderLineItems?.length) body.fulfillmentOrderLineItems = args.fulfillmentOrderLineItems;
    return requestMutation(ctx, args.id, "cm.fulfillment_order.submit_request", body,
      (fo) => ({ originalFulfillmentOrder: fo, submittedFulfillmentOrder: fo, unsubmittedFulfillmentOrder: null }),
      { originalFulfillmentOrder: null, submittedFulfillmentOrder: null, unsubmittedFulfillmentOrder: null });
  },
  fulfillmentOrderAcceptFulfillmentRequest: async (_parent: unknown, args: AcceptArgs, ctx: AdminGraphqlCtx) =>
    requestMutation(ctx, args.id, "cm.fulfillment_order.accept_request", { message: args.message ?? undefined, estimatedShippedAt: args.estimatedShippedAt ?? undefined },
      (fo) => ({ fulfillmentOrder: fo }), { fulfillmentOrder: null }),
  fulfillmentOrderRejectFulfillmentRequest: async (_parent: unknown, args: RejectArgs, ctx: AdminGraphqlCtx) => {
    if (args.lineItems?.length) {
      return { fulfillmentOrder: null, userErrors: [{ field: ["lineItems"], message: "A rejection covers the whole fulfillment order here: leave lineItems out", code: "FULFILLMENT_ORDER_NOT_SPLITTABLE" }] };
    }
    return requestMutation(ctx, args.id, "cm.fulfillment_order.reject_request", { message: args.message ?? undefined, reason: args.reason ?? undefined },
      (fo) => ({ fulfillmentOrder: fo }), { fulfillmentOrder: null });
  },
};
