import { and, eq, gte, inArray, notInArray, or, sql, type SQLWrapper } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { ordersCutoff } from "../apps/guard.ts";
import { GATE_HOLDER } from "../fulfillment/gate-holds.ts";
import { fulfillmentHolds, fulfillmentEvents, fulfillmentOrders, fulfillments, locations, orders } from "../db/schema.ts";
import { eventInput, type EventRow } from "../fulfillment/events.ts";
import { rescheduleInput } from "../fulfillment/holds.ts";
import { moveInput } from "../fulfillment/move.ts";
import { updateInput } from "../fulfillment/service.ts";
import { shownBody } from "../governance/run.ts";
import type { SearchPageArgs } from "./connections.ts";
import type { AdminGraphqlCtx } from "./context.ts";
import { targetOrder } from "./fulfillment-services.ts";
import { adminGid, derivedLegacyId, parseTypedGid } from "./gids.ts";
import { findPriorGovRequest, mapWriteError, runGoverned } from "./mutations.ts";
import { paginateInSql, type PageArgs, type PageSort } from "./paging.ts";
import { findLocationByGid, fulfillmentOrderNode, loadFulfillmentNode } from "./queries.ts";
import { matchId } from "./search.ts";
import { shipmentLocationScope } from "./shipment-scopes.ts";
import { dateMatches, idMatches, searchInSql, textMatches } from "./sql-search.ts";

type Fo = typeof fulfillmentOrders.$inferSelect;
type Order = typeof orders.$inferSelect;

function orderScope(ctx: AdminGraphqlCtx, orderId: SQLWrapper) {
  const since = ordersCutoff(ctx.credential);
  return since ? sql`exists (select 1 from ${orders} where ${orders.orgId} = ${ctx.orgId}
    and ${orders.id} = ${orderId} and ${gte(orders.createdAt, since)})` : undefined;
}

function foNode(ctx: AdminGraphqlCtx, order: Order, fo: Fo) {
  return fulfillmentOrderNode(ctx, order, { ...fo, id: adminGid("FulfillmentOrder", fo.legacyId), storedId: fo.id });
}

async function fulfillmentPage(ctx: AdminGraphqlCtx, args: SearchPageArgs & { includeClosed?: boolean | null }, manualOnly = false) {
  const fo = fulfillmentOrders;
  const scope = and(eq(fo.orgId, ctx.orgId), orderScope(ctx, fo.orderId), shipmentLocationScope(ctx, fo.locationId))!;
  // Locations expose a derived numeric legacy ID alongside the UUID used by the foreign key.
  const locationIds = /assigned_location_id/i.test(args.query ?? "")
    ? await ctx.db.select({ id: locations.id }).from(locations)
      .where(and(eq(locations.orgId, ctx.orgId), shipmentLocationScope(ctx, locations.id))) : [];
  const search = searchInSql(args.query, (field, op, value, prefix) => {
    switch (field) {
      case "id": return idMatches(fo.legacyId, fo.id, value, "FulfillmentOrder", op);
      case "assigned_location_id": return inArray(fo.locationId, locationIds
        .filter(({ id }) => matchId(derivedLegacyId(id), id, value, "Location", op)).map(row => row.id));
      case "status": return textMatches(fo.status, value, prefix, true);
      case "updated_at": return dateMatches(fo.updatedAt, op, value);
    }
  }, (value, prefix) => or(textMatches(fo.status, value, prefix), textMatches(fo.requestStatus, value, prefix), idMatches(fo.legacyId, fo.id, value, "FulfillmentOrder")));
  const manual = manualOnly ? sql`exists (select 1 from ${fulfillmentHolds} where ${fulfillmentHolds.orgId} = ${fo.orgId}
    and ${fulfillmentHolds.fulfillmentOrderId} = ${fo.id} and ${fulfillmentHolds.releasedAt} is null
    and ${fulfillmentHolds.heldBy} <> ${GATE_HOLDER})` : undefined;
  const filter = and(manual, args.includeClosed ? undefined : notInArray(fo.status, ["closed", "cancelled"]), search);
  const sort: PageSort = { columns: args.sortKey === "UPDATED_AT" ? [fo.updatedAt, fo.legacyId] : [fo.legacyId] };
  const page = await paginateInSql(ctx.db, fo, "FulfillmentOrder", scope, filter, sort, args, row => row);
  const ids = [...new Set(page.nodes.map(row => row.orderId))];
  const parents = ids.length ? await ctx.db.select().from(orders).where(and(eq(orders.orgId, ctx.orgId), inArray(orders.id, ids))) : [];
  const byId = new Map(parents.map(order => [order.id, order]));
  const edges = page.edges.map(({ cursor, node }) => ({ cursor, node: foNode(ctx, byId.get(node.orderId)!, node) }));
  return { edges, nodes: edges.map(edge => edge.node), pageInfo: page.pageInfo };
}

export const shipmentQueryResolvers = {
  fulfillmentOrders: (_parent: unknown, args: SearchPageArgs & { includeClosed?: boolean | null }, ctx: AdminGraphqlCtx) =>
    fulfillmentPage(ctx, args),
  manualHoldsFulfillmentOrders: (_parent: unknown, args: SearchPageArgs, ctx: AdminGraphqlCtx) =>
    fulfillmentPage(ctx, args, true),
};

function eventNode(event: EventRow) {
  return {
    __typename: "FulfillmentEvent", id: adminGid("FulfillmentEvent", event.legacyId),
    status: event.status.toUpperCase(), message: event.message, address1: event.address1, city: event.city,
    province: event.province, country: event.country, zip: event.zip, latitude: event.latitude, longitude: event.longitude,
    createdAt: event.createdAt.toISOString(), happenedAt: event.happenedAt.toISOString(),
    estimatedDeliveryAt: event.estimatedDeliveryAt?.toISOString() ?? null,
  };
}

function eventScope(ctx: AdminGraphqlCtx) {
  const app = ctx.credential.app;
  const location = app && !app.scopes.has("read_orders") && !app.scopes.has("read_fulfillments")
    ? shipmentLocationScope(ctx, fulfillments.locationId) : undefined;
  return and(eq(fulfillmentEvents.orgId, ctx.orgId), orderScope(ctx, fulfillmentEvents.orderId),
    location && sql`exists (select 1 from ${fulfillments} where ${fulfillments.orgId} = ${ctx.orgId}
      and ${fulfillments.id} = ${fulfillmentEvents.fulfillmentId} and ${location})`)!;
}

export async function resolveShipmentEvent(ctx: AdminGraphqlCtx, rawId: string) {
  const id = parseTypedGid(rawId, "FulfillmentEvent");
  if (!id) return null;
  const [event] = await ctx.db.select().from(fulfillmentEvents).where(and(eventScope(ctx),
    id.kind === "uuid" ? eq(fulfillmentEvents.id, id.id) : eq(fulfillmentEvents.legacyId, id.legacyId)));
  return event ? eventNode(event) : null;
}

export function shipmentEvents(ctx: AdminGraphqlCtx, fulfillmentId: string, args: PageArgs & { sortKey?: string | null }) {
  const e = fulfillmentEvents;
  const scope = and(eventScope(ctx), eq(e.fulfillmentId, fulfillmentId))!;
  const sort: PageSort = { columns: args.sortKey === "ID" ? [e.legacyId]
    : [args.sortKey === "CREATED_AT" ? e.createdAt : e.happenedAt, e.legacyId] };
  return paginateInSql(ctx.db, e, "FulfillmentEvent", scope, scope, sort, args, eventNode);
}

type MoveArgs = { id: string; newLocationId: string; fulfillmentOrderLineItems?: { id: string; quantity: number }[] | null };
type ScheduleArgs = { id: string; fulfillAt: string };
type TrackingArgs = { fulfillmentId: string; trackingInfoInput: Record<string, unknown>; notifyCustomer?: boolean | null };
type EventArgs = { fulfillmentEvent: { fulfillmentId: string; status: string } };

const moveCodes = new Set(["INVALID", "PENDING_APPROVAL", "GOVERNANCE_DENIED", "CANNOT_MOVE_FULFILLMENT_ORDER_WITH_REPORTED_PROGRESS"]);
const scheduleCodes = new Set(["INVALID", "PENDING_APPROVAL", "GOVERNANCE_DENIED", "FULFILLMENT_ORDER_NOT_FOUND"]);

async function routeNode(ctx: AdminGraphqlCtx, order: Order, id: string) {
  const fo = fulfillmentOrders;
  const [row] = await ctx.db.select().from(fo).where(and(eq(fo.orgId, ctx.orgId), eq(fo.orderId, order.id),
    eq(fo.id, id), shipmentLocationScope(ctx, fo.locationId)));
  return row ? foNode(ctx, order, row) : null;
}

async function move(ctx: AdminGraphqlCtx, args: MoveArgs) {
  const { fulfillmentOrder: fo, order } = await targetOrder(ctx, args.id, "route");
  const location = await findLocationByGid(ctx, args.newLocationId);
  if (!location) throw new UserError(404, "Location not found", { field: "newLocationId" });
  const permission = shipmentLocationScope(ctx, locations.id, "route");
  if (permission) {
    const [target] = await ctx.db.select({ id: locations.id }).from(locations)
      .where(and(eq(locations.orgId, ctx.orgId), eq(locations.id, location.id), permission));
    if (!target) throw new UserError(404, "Location not found", { field: "newLocationId" });
  }
  const lines = args.fulfillmentOrderLineItems?.map((line, index) => {
    const id = parseTypedGid(line.id, "FulfillmentOrderLineItem");
    if (id?.kind !== "uuid") throw new UserError(400, "Expected a FulfillmentOrderLineItem ID", {
      field: ["fulfillmentOrderLineItems", String(index), "id"],
    });
    return { id: id.id, quantity: line.quantity };
  });
  const body = { newLocationId: location.id, ...(lines && { fulfillmentOrderLineItems: lines }) };
  moveInput(body);
  const ran = await runGoverned(ctx, "cm.fulfillment_order.move", { id: fo.id, body }, { allowedCodes: moveCodes });
  if (!ran.ok) return { userErrors: ran.userErrors };
  const result = shownBody(ran.result) as { movedFulfillmentOrder: { id: string }; remainingFulfillmentOrder: { id: string } | null };
  ctx.memo.clear();
  const original = await routeNode(ctx, order, fo.id);
  return {
    originalFulfillmentOrder: original,
    movedFulfillmentOrder: await routeNode(ctx, order, result.movedFulfillmentOrder.id),
    remainingFulfillmentOrder: result.remainingFulfillmentOrder ? original : null,
    userErrors: [],
  };
}

async function shipment(ctx: AdminGraphqlCtx, raw: string, field: string, grant: "fulfillment_order" | "fulfillment") {
  const id = parseTypedGid(raw, "Fulfillment");
  if (!id) throw new UserError(400, "Expected a Fulfillment ID", { field });
  const f = fulfillments;
  const [row] = await ctx.db.select({ fulfillment: f, order: orders }).from(f)
    .innerJoin(orders, and(eq(orders.orgId, f.orgId), eq(orders.id, f.orderId)))
    .where(and(eq(f.orgId, ctx.orgId), orderScope(ctx, f.orderId),
      // Event creation uses the carrier's shop-wide write_fulfillments grant. Tracking and cancellation follow assignment.
      grant === "fulfillment_order" ? shipmentLocationScope(ctx, f.locationId, "write") : undefined,
      id.kind === "uuid" ? eq(f.id, id.id) : eq(f.legacyId, id.legacyId)));
  if (!row) throw new UserError(404, "Fulfillment not found", { field });
  return row;
}

async function changeShipment(ctx: AdminGraphqlCtx, args: TrackingArgs | { id: string }) {
  const tracking = "trackingInfoInput" in args;
  const field = tracking ? "fulfillmentId" : "id";
  const action = tracking ? "cm.fulfillment.update" : "cm.fulfillment.cancel";
  try {
    const { fulfillment, order } = await shipment(ctx, tracking ? args.fulfillmentId : args.id, field, "fulfillment_order");
    // A replay must use the pre-write version, even if this request already changed the shipment.
    const prior = await findPriorGovRequest(ctx, action);
    const expectedVersion = prior?.expectedVersion ?? fulfillment.version;
    const body = tracking ? { trackingInfoInput: args.trackingInfoInput, notifyCustomer: args.notifyCustomer ?? false } : undefined;
    if (tracking) {
      const info = args.trackingInfoInput;
      if ((info.number != null && info.numbers != null) || (info.url != null && info.urls != null)) {
        throw new UserError(400, "Use either a single value or a list for each tracking field", { field: "trackingInfoInput" });
      }
      updateInput(body);
    }
    const params = { id: fulfillment.id, expectedVersion, ...(body && { body }) };
    const ran = await runGoverned(ctx, action, params, { field: [field] });
    if (!ran.ok) return { fulfillment: null, userErrors: ran.userErrors };
    ctx.memo.clear();
    return { fulfillment: await loadFulfillmentNode(ctx, order, fulfillment.id), userErrors: [] };
  } catch (error) {
    const userErrors = mapWriteError(error, [tracking ? "trackingInfoInput" : field]);
    if (!userErrors) throw error;
    return { fulfillment: null, userErrors };
  }
}

export const shipmentMutationResolvers = {
  fulfillmentOrderMove: async (_parent: unknown, args: MoveArgs, ctx: AdminGraphqlCtx) => {
    try {
      return await move(ctx, args);
    } catch (error) {
      const userErrors = mapWriteError(error, ["id"], moveCodes);
      if (!userErrors) throw error;
      return { userErrors };
    }
  },
  fulfillmentOrderReschedule: async (_parent: unknown, args: ScheduleArgs, ctx: AdminGraphqlCtx) => {
    try {
      const { fulfillmentOrder: fo, order } = await targetOrder(ctx, args.id, "route");
      // The native action can also schedule an open order. Like rescheduling, this goes through approval.
      const body = { fulfillAt: args.fulfillAt };
      rescheduleInput(body);
      const ran = await runGoverned(ctx, "cm.fulfillment_order.reschedule", { id: fo.id, body }, { allowedCodes: scheduleCodes });
      if (!ran.ok) return { userErrors: ran.userErrors };
      ctx.memo.clear();
      return { fulfillmentOrder: await routeNode(ctx, order, fo.id), userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, ["id"], scheduleCodes);
      if (!errors) throw error;
      return { userErrors: errors.map(e => e.field?.[0] === "newFulfillAt" ? { ...e, field: ["fulfillAt"] } : e) };
    }
  },
  fulfillmentTrackingInfoUpdate: (_parent: unknown, args: TrackingArgs, ctx: AdminGraphqlCtx) => changeShipment(ctx, args),
  fulfillmentCancel: (_parent: unknown, args: { id: string }, ctx: AdminGraphqlCtx) => changeShipment(ctx, args),
  fulfillmentEventCreate: async (_parent: unknown, { fulfillmentEvent }: EventArgs, ctx: AdminGraphqlCtx) => {
    try {
      const { fulfillmentId, ...event } = fulfillmentEvent;
      const { fulfillment } = await shipment(ctx, fulfillmentId, "fulfillmentId", "fulfillment");
      eventInput(event);
      const ran = await runGoverned(ctx, "cm.fulfillment_event.create", { id: fulfillment.id, events: [event] });
      if (!ran.ok) return { userErrors: ran.userErrors };
      const result = shownBody(ran.result) as { events: { legacyId: string }[] };
      ctx.memo.clear();
      const node = await resolveShipmentEvent(ctx, adminGid("FulfillmentEvent", result.events[0].legacyId));
      return { fulfillmentEvent: node, userErrors: [] };
    } catch (error) {
      const errors = mapWriteError(error, null);
      if (!errors) throw error;
      return { userErrors: errors.map(e => ({ ...e, field: ["fulfillmentEvent", ...(e.field ?? [])] })) };
    }
  },
};
