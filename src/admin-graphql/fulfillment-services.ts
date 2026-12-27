// Admin GraphQL: fulfillmentServiceCreate, Update and Delete, the fulfilment request mutations (fulfillmentOrderSubmitFulfillmentRequest, ...AcceptFulfillmentRequest,
// ...RejectFulfillmentRequest), the cancellation request mutations (fulfillmentOrderSubmitCancellationRequest, ...AcceptCancellationRequest,
// ...RejectCancellationRequest) and fulfillmentOrderClose; and the reads QueryRoot.fulfillmentService and QueryRoot.assignedFulfillmentOrders.
// Each write runs its governed action (src/fulfillment/services.ts); a paused or refused write is a userError.
import { and, asc, eq, gte, inArray, notInArray } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { ordersCutoff } from "../apps/guard.ts";
import { shipmentLocationScope } from "./shipment-scopes.ts";
import { fulfillmentOrders, fulfillmentServices, locations, orders } from "../db/schema.ts";
import { shownBody } from "../governance/run.ts";
import { NOT_SERVICE_APP, ownsRequestTarget } from "../fulfillment/services.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { adminGid, parseTypedGid } from "./gids.ts";
import { paginate, type PageArgs } from "./paging.ts";
import { mapWriteError, runGoverned } from "./mutations.ts";
import type { GenericUserError } from "./mutations.ts";
import { findLocationByGid, fulfillmentOrderNode, locationNode } from "./queries.ts";

const SERVICE_CODES = new Set(["TAKEN", "BLANK", "INVALID", "NOT_FOUND", "CONFLICT", "INVALID_FULFILLMENT_ORDER", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);
const REQUEST_CODES = new Set(["FULFILLMENT_ORDER_NOT_FOUND", "FULFILLMENT_ORDER_NOT_SPLITTABLE", "INVALID_FULFILLMENT_ORDER", "INVALID_REQUEST_STATUS", "INVALID", "PENDING_APPROVAL", "GOVERNANCE_DENIED"]);

type ServiceRow = typeof fulfillmentServices.$inferSelect;
type CreateArgs = { name: string; callbackUrl?: string | null; trackingSupport?: boolean | null; inventoryManagement?: boolean | null; requiresShippingMethod?: boolean | null };
type SubmitArgs = { id: string; message?: string | null; notifyCustomer?: boolean | null; fulfillmentOrderLineItems?: { id: string; quantity: number }[] | null };
type AcceptArgs = { id: string; message?: string | null; estimatedShippedAt?: string | null };
type UpdateArgs = { id: string; name?: string | null; callbackUrl?: string | null; trackingSupport?: boolean | null; inventoryManagement?: boolean | null; requiresShippingMethod?: boolean | null };
type DeleteArgs = { id: string; destinationLocationId?: string | null; inventoryAction?: "DELETE" | "KEEP" | "TRANSFER" | null };
type MessageArgs = { id: string; message?: string | null };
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
export async function targetOrder(ctx: AdminGraphqlCtx, rawId: string, mode: "read" | "write" | "route" = "write") {
  const id = parseTypedGid(rawId, "FulfillmentOrder");
  if (!id) throw new UserError(400, "Expected a FulfillmentOrder ID", { field: "id" });
  const condition = id.kind === "uuid" ? eq(fulfillmentOrders.id, id.id) : eq(fulfillmentOrders.legacyId, id.legacyId);
  const since = ordersCutoff(ctx.credential);
  const [target] = await ctx.db.select({ order: orders, fulfillmentOrder: fulfillmentOrders }).from(fulfillmentOrders)
    .innerJoin(orders, and(eq(orders.orgId, fulfillmentOrders.orgId), eq(orders.id, fulfillmentOrders.orderId)))
    .where(and(eq(fulfillmentOrders.orgId, ctx.orgId), condition, shipmentLocationScope(ctx, fulfillmentOrders.locationId, mode), since ? gte(orders.createdAt, since) : undefined));
  if (!target) throw new UserError(404, "Fulfillment order not found", { field: "id", code: "FULFILLMENT_ORDER_NOT_FOUND" });
  return target;
}

async function foNode(ctx: AdminGraphqlCtx, order: typeof orders.$inferSelect, id: string) {
  const [fo] = await ctx.db.select().from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, ctx.orgId), eq(fulfillmentOrders.id, id)));
  return fo ? fulfillmentOrderNode(ctx, order, { ...fo, id: adminGid("FulfillmentOrder", fo.legacyId), storedId: fo.id }) : null;
}

/** Runs one fulfilment request action and answers with the fulfilment order as it is after, under `key`. */
type RequestAction = "cm.fulfillment_order.submit_request" | "cm.fulfillment_order.accept_request" | "cm.fulfillment_order.reject_request"
  | "cm.fulfillment_order.submit_cancellation_request" | "cm.fulfillment_order.accept_cancellation_request" | "cm.fulfillment_order.reject_cancellation_request" | "cm.fulfillment_order.close";
/** The merchant's side of a request: the others are the service's own to answer. */
const MERCHANT_ACTIONS: ReadonlySet<string> = new Set(["cm.fulfillment_order.submit_request", "cm.fulfillment_order.submit_cancellation_request"]);
async function requestMutation(ctx: AdminGraphqlCtx, rawId: string, action: RequestAction,
  body: Record<string, unknown>, shape: (fo: unknown) => Record<string, unknown>, empty: Record<string, unknown>) {
  const fail = (userErrors: GenericUserError[]) => ({ ...empty, userErrors });
  try {
    const { order, fulfillmentOrder: fo } = await targetOrder(ctx, rawId);
    // Only the service's own app answers its requests: refused before governance stores a request. The action checks again under its lock.
    const app = ctx.credential.app;
    if (app && !MERCHANT_ACTIONS.has(action) && !(await ownsRequestTarget(ctx.db, ctx.orgId, app.appId, fo.id))) {
      return fail([{ field: ["id"], message: NOT_SERVICE_APP, code: "INVALID_FULFILLMENT_ORDER" }]);
    }
    const ran = await runGoverned(ctx, action, { id: fo.id, body }, { field: ["id"], allowedCodes: REQUEST_CODES });
    if (!ran.ok) return fail(ran.userErrors);
    ctx.memo.clear();
    return { ...shape(await foNode(ctx, order, fo.id)), userErrors: [] };
  } catch (error) {
    if (error instanceof UserError && error.status === 404 && ctx.credential.app && !MERCHANT_ACTIONS.has(action)) {
      return fail([{ field: ["id"], message: NOT_SERVICE_APP, code: "INVALID_FULFILLMENT_ORDER" }]);
    }
    const errors = mapWriteError(error, ["id"], REQUEST_CODES);
    if (errors) return fail(errors);
    throw error;
  }
}

/** The service a gid names, or null. */
export async function findServiceByGid(ctx: AdminGraphqlCtx, rawId: string): Promise<ServiceRow | null> {
  const id = parseTypedGid(rawId, "FulfillmentService");
  if (!id) return null;
  const [service] = await ctx.db.select().from(fulfillmentServices)
    .where(and(eq(fulfillmentServices.orgId, ctx.orgId), id.kind === "uuid" ? eq(fulfillmentServices.id, id.id) : eq(fulfillmentServices.legacyId, id.legacyId)));
  return service ?? null;
}

/** The fulfilment order a gid names, as a node, inside the caller's order window; null when there is none. */
export async function findFulfillmentOrderNode(ctx: AdminGraphqlCtx, rawId: string) {
  try {
    const { order, fulfillmentOrder } = await targetOrder(ctx, rawId, "read");
    return foNode(ctx, order, fulfillmentOrder.id);
  } catch (error) {
    if (error instanceof UserError && error.status === 404) return null;
    throw error;
  }
}

/** Only the app that registered a service changes or removes it; refused before governance stores a request. The action checks again under its lock. */
const ownService = (ctx: AdminGraphqlCtx, service: ServiceRow) => !ctx.credential.app || service.appId === ctx.credential.app.appId;
const NOT_FOUND_SERVICE: GenericUserError = { field: ["id"], message: "Fulfillment service not found", code: "NOT_FOUND" };

const ASSIGNMENT_STATUSES: Readonly<Record<string, readonly string[]>> = {
  CANCELLATION_REQUESTED: ["cancellation_requested"],
  FULFILLMENT_REQUESTED: ["submitted"],
  FULFILLMENT_ACCEPTED: ["accepted"],
  FULFILLMENT_UNSUBMITTED: ["unsubmitted"],
};

export const fulfillmentServiceQueryResolvers = {
  fulfillmentService: async (_parent: unknown, { id }: { id: string }, ctx: AdminGraphqlCtx) => {
    const service = await findServiceByGid(ctx, id);
    return service ? fulfillmentServiceNode(ctx, service) : null;
  },
  /** The open fulfilment orders at the locations of the caller's fulfilment services: an app's own services, or every service for a person or an agent key. */
  assignedFulfillmentOrders: async (_parent: unknown, args: PageArgs & { assignmentStatus?: string | null; locationIds?: string[] | null; sortKey?: string | null; reverse?: boolean | null }, ctx: AdminGraphqlCtx) => {
    const app = ctx.credential.app;
    const since = ordersCutoff(ctx.credential);
    let locationIds: string[] | undefined;
    if (args.locationIds?.length) {
      const found = await Promise.all(args.locationIds.map((id) => findLocationByGid(ctx, id)));
      locationIds = found.flatMap((l) => (l ? [l.id] : []));
      if (!locationIds.length) return paginate("FulfillmentOrder", [], (fo: { id: string }) => fo.id, args, () => null);
    }
    const statuses = args.assignmentStatus ? ASSIGNMENT_STATUSES[args.assignmentStatus] : undefined;
    const rows = await ctx.db.select({ order: orders, fo: fulfillmentOrders }).from(fulfillmentOrders)
      .innerJoin(fulfillmentServices, and(eq(fulfillmentServices.orgId, fulfillmentOrders.orgId), eq(fulfillmentServices.locationId, fulfillmentOrders.locationId),
        eq(fulfillmentServices.active, true), app ? eq(fulfillmentServices.appId, app.appId) : undefined))
      .innerJoin(orders, and(eq(orders.orgId, fulfillmentOrders.orgId), eq(orders.id, fulfillmentOrders.orderId)))
      .where(and(eq(fulfillmentOrders.orgId, ctx.orgId), notInArray(fulfillmentOrders.status, ["closed", "cancelled"]),
        statuses ? inArray(fulfillmentOrders.requestStatus, statuses as never) : undefined,
        locationIds ? inArray(fulfillmentOrders.locationId, locationIds) : undefined, since ? gte(orders.createdAt, since) : undefined))
      .orderBy(args.sortKey === "UPDATED_AT" ? asc(fulfillmentOrders.updatedAt) : asc(fulfillmentOrders.legacyId), asc(fulfillmentOrders.id));
    const items = rows.map(({ order, fo }) => ({ order, fo: { ...fo, id: adminGid("FulfillmentOrder", fo.legacyId), storedId: fo.id } }));
    return paginate("FulfillmentOrder", items, (item) => item.fo.id, args, (item) => fulfillmentOrderNode(ctx, item.order, item.fo));
  },
};

export const fulfillmentServiceMutationResolvers = {
  fulfillmentServiceUpdate: async (_parent: unknown, args: UpdateArgs, ctx: AdminGraphqlCtx) => {
    try {
      const service = await findServiceByGid(ctx, args.id);
      if (!service) return { fulfillmentService: null, userErrors: [NOT_FOUND_SERVICE] };
      if (!ownService(ctx, service)) return { fulfillmentService: null, userErrors: [{ field: ["id"], message: NOT_SERVICE_APP, code: "INVALID_FULFILLMENT_ORDER" }] };
      const body: Record<string, unknown> = {};
      if (args.name != null) body.name = args.name;
      if (args.callbackUrl !== undefined) body.callbackUrl = args.callbackUrl;
      for (const key of ["trackingSupport", "inventoryManagement", "requiresShippingMethod"] as const) if (typeof args[key] === "boolean") body[key] = args[key];
      const ran = await runGoverned(ctx, "cm.fulfillment_service.update", { id: service.id, body }, { field: ["id"], allowedCodes: SERVICE_CODES });
      if (!ran.ok) return { fulfillmentService: null, userErrors: ran.userErrors };
      ctx.memo.clear();
      return { fulfillmentService: fulfillmentServiceNode(ctx, (await findServiceByGid(ctx, args.id))!), userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, ["id"], SERVICE_CODES);
      if (errors) return { fulfillmentService: null, userErrors: errors };
      throw error;
    }
  },
  fulfillmentServiceDelete: async (_parent: unknown, args: DeleteArgs, ctx: AdminGraphqlCtx) => {
    try {
      const service = await findServiceByGid(ctx, args.id);
      if (!service) return { deletedId: null, userErrors: [NOT_FOUND_SERVICE] };
      if (!ownService(ctx, service)) return { deletedId: null, userErrors: [{ field: ["id"], message: NOT_SERVICE_APP, code: "INVALID_FULFILLMENT_ORDER" }] };
      // The location rules decide what happens to the stock (src/locations/manage.ts): it goes to the destination named, and is not kept or deleted.
      if (args.inventoryAction === "KEEP" || args.inventoryAction === "DELETE") {
        return { deletedId: null, userErrors: [{ field: ["inventoryAction"], message: "Only TRANSFER is supported: name the destinationLocationId the stock goes to", code: "INVALID" }] };
      }
      const body: Record<string, unknown> = {};
      if (args.destinationLocationId) {
        const destination = await findLocationByGid(ctx, args.destinationLocationId);
        if (!destination) return { deletedId: null, userErrors: [{ field: ["destinationLocationId"], message: "Location not found", code: "NOT_FOUND" }] };
        body.destinationLocationId = destination.id;
      }
      const ran = await runGoverned(ctx, "cm.fulfillment_service.delete", { id: service.id, body }, { field: ["id"], allowedCodes: SERVICE_CODES });
      if (!ran.ok) return { deletedId: null, userErrors: ran.userErrors };
      return { deletedId: adminGid("FulfillmentService", service.legacyId), userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, ["id"], SERVICE_CODES);
      if (errors) return { deletedId: null, userErrors: errors };
      throw error;
    }
  },
  fulfillmentOrderSubmitCancellationRequest: async (_parent: unknown, args: MessageArgs, ctx: AdminGraphqlCtx) =>
    requestMutation(ctx, args.id, "cm.fulfillment_order.submit_cancellation_request", { message: args.message ?? undefined }, (fo) => ({ fulfillmentOrder: fo }), { fulfillmentOrder: null }),
  fulfillmentOrderAcceptCancellationRequest: async (_parent: unknown, args: MessageArgs, ctx: AdminGraphqlCtx) =>
    requestMutation(ctx, args.id, "cm.fulfillment_order.accept_cancellation_request", { message: args.message ?? undefined }, (fo) => ({ fulfillmentOrder: fo }), { fulfillmentOrder: null }),
  fulfillmentOrderRejectCancellationRequest: async (_parent: unknown, args: MessageArgs, ctx: AdminGraphqlCtx) =>
    requestMutation(ctx, args.id, "cm.fulfillment_order.reject_cancellation_request", { message: args.message ?? undefined }, (fo) => ({ fulfillmentOrder: fo }), { fulfillmentOrder: null }),
  fulfillmentOrderClose: async (_parent: unknown, args: MessageArgs, ctx: AdminGraphqlCtx) =>
    requestMutation(ctx, args.id, "cm.fulfillment_order.close", { message: args.message ?? undefined }, (fo) => ({ fulfillmentOrder: fo }), { fulfillmentOrder: null }),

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
