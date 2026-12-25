// Fulfilment services: Shopify 2026-10's FulfillmentService, and the fulfilment request a merchant sends one (fulfillmentOrderSubmitFulfillmentRequest,
// fulfillmentOrderAcceptFulfillmentRequest, fulfillmentOrderRejectFulfillmentRequest). db/0830_fulfillment_services.sql.
//
// A 3PL app registers a service; Commerce makes the service's own location with it (Shopify's one service, one location). Orders whose stock is at that
// location get fulfilment orders there, and the merchant submits each one to the service, which accepts or rejects it:
//
//   request_status   unsubmitted | rejected | closed  --submit-->  submitted  --accept-->  accepted
//                                                                   submitted  --reject-->  rejected
//   status closed or cancelled (orders.ts syncFulfillmentOrders)   any but unsubmitted  -->  closed
//
// Every transition needs an open fulfilment order. While a request is submitted the fulfilment order is the service's to answer: it is not moved
// (move.ts) and not fulfilled by hand (service.ts) until it is accepted or rejected; once accepted it is not moved either.
//
// Ownership: a service registered by an app records that app (app_id, db/0830). Only that app accepts or rejects its requests, and only that app
// changes or removes it. A service with no app (a person's or an agent key's) is the shop's: no app answers for it. A person or an agent key may act
// on any service (who may run the action at all is governance's). Checked by the Admin GraphQL API before a request is stored (ownsRequestTarget),
// and again by the action under the fulfilment order's lock.
//
// Each transition queues its `fulfillment_orders/fulfillment_request_*` webhook. The callback URL is held to the webhook subscription rule
// (src/events/webhooks.ts checkCallbackUrl): https, no user name or password, no private or local host (all three relaxed only by
// ARCHWAY_WEBHOOKS_ALLOW_HTTP=1 outside a live deployment).
//
// Admin routes, under /admin/v1/orgs/:orgId. Each write is one governed action.
//   GET    fulfillment-services                                  the shop's services
//   GET    fulfillment-services/:id                              one service
//   POST   fulfillment-services                                  cm.fulfillment_service.create          {name, callbackUrl?, trackingSupport?, inventoryManagement?, fulfillmentOrdersOptIn?}
//   PATCH  fulfillment-services/:id                              cm.fulfillment_service.update          {name?, callbackUrl?, trackingSupport?, inventoryManagement?, fulfillmentOrdersOptIn?, expectedVersion?}
//   DELETE fulfillment-services/:id                              cm.fulfillment_service.delete          {destinationLocationId?}  (deactivates its location; stock moves there)
//   POST   fulfillment-orders/:id/fulfillment-request            cm.fulfillment_order.submit_request    {message?, notifyCustomer?}
//   POST   fulfillment-orders/:id/fulfillment-request/accept     cm.fulfillment_order.accept_request    {message?, estimatedShippedAt?}
//   POST   fulfillment-orders/:id/fulfillment-request/reject     cm.fulfillment_order.reject_request    {message?, reason?}
//   POST   fulfillment-orders/:id/cancellation-request           cm.fulfillment_order.submit_cancellation_request  {message?}   (accepted -> cancellation_requested)
//   POST   fulfillment-orders/:id/cancellation-request/accept    cm.fulfillment_order.accept_cancellation_request  {message?}   (-> cancellation_accepted: the fulfilment order may move again)
//   POST   fulfillment-orders/:id/cancellation-request/reject    cm.fulfillment_order.reject_cancellation_request  {message?}   (-> cancellation_rejected: the service will fulfil it)
//   POST   fulfillment-orders/:id/close                          cm.fulfillment_order.close                        {message?}   (the service marks it incomplete)
import { randomUUIDv7 } from "node:crypto";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { UserError } from "../admin/input.ts";
import type { AdminKit } from "../admin/kit.ts";
import type { Write } from "../content/executors.ts";
import { withTx, type Db, type Tx } from "../db/client.ts";
import type { CaptureDeps } from "../orders/capture.ts";
import { captureBeforeShipping, requireShippingPayment } from "./service.ts";
import { fulfillmentOrders, fulfillmentServices, locations } from "../db/schema.ts";
import { checkCallbackUrl } from "../events/webhooks.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import { gid } from "../format.ts";
import type { Executors } from "../governance/run.ts";
import { deactivateLocation } from "../locations/manage.ts";
import { bool, obj, optStr, queueEvent, str, uuidOf } from "../orders/common.ts";
import { lockFulfillmentOrder } from "./holds.ts";
import { fulfillmentOrderPayload, readSnapshot, syncFulfillmentOrders, viewOf } from "./orders.ts";
import type { FoRow } from "./orders.ts";

export type ServiceRow = typeof fulfillmentServices.$inferSelect;
type Insecure = Pick<EventsConfig, "allowInsecure">;

// ---- input -------------------------------------------------------------------------------------

export type ServiceInput = {
  name?: string; callbackUrl?: string | null; trackingSupport?: boolean; inventoryManagement?: boolean; fulfillmentOrdersOptIn?: boolean;
};

/** A handle as Shopify makes one from a name: lower case, words joined by hyphens. */
export function handleOf(name: string): string {
  return name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 255).replace(/-+$/, "");
}

/** Shopify's fulfillmentServiceCreate / fulfillmentServiceUpdate arguments. `creating` requires the name. */
export function serviceInput(raw: unknown, creating: boolean, config: Insecure): ServiceInput {
  const input = obj(raw, "body");
  const out: ServiceInput = {};
  if (creating || input.name !== undefined) {
    out.name = str(input.name, "name", 255).trim();
    if (!out.name) throw new UserError(400, "name must not be blank", { field: "name", code: "BLANK" });
    if (!handleOf(out.name)) throw new UserError(400, "name needs at least one letter or digit", { field: "name", code: "INVALID" });
  }
  if (input.callbackUrl !== undefined) {
    if (input.callbackUrl === null || input.callbackUrl === "") out.callbackUrl = null;
    else {
      const checked = checkCallbackUrl(input.callbackUrl, config.allowInsecure);
      if ("problem" in checked) throw new UserError(400, checked.problem, { field: "callbackUrl", code: "INVALID" });
      out.callbackUrl = checked.url;
    }
  }
  for (const key of ["trackingSupport", "inventoryManagement", "fulfillmentOrdersOptIn"] as const) {
    const value = bool(input[key], key);
    if (value !== undefined) out[key] = value;
  }
  // Shopify's requiresShippingMethod: a service here always takes the order's own shipping method.
  if (input.requiresShippingMethod === false) throw new UserError(400, "requiresShippingMethod false is not supported: a fulfilment request carries the order's shipping method", { field: "requiresShippingMethod", code: "INVALID" });
  if (!creating && !Object.keys(out).length) throw new UserError(400, "give name, callbackUrl, trackingSupport, inventoryManagement or fulfillmentOrdersOptIn");
  return out;
}

export function deleteInput(raw: unknown): { destinationLocationId?: string } {
  const input = raw === undefined || raw === null ? {} : obj(raw, "body");
  return input.destinationLocationId === undefined || input.destinationLocationId === null ? {} : { destinationLocationId: uuidOf(input.destinationLocationId, "destinationLocationId") };
}

export type SubmitInput = { message: string | null; notifyCustomer: boolean };
export function submitInput(raw: unknown): SubmitInput {
  const input = raw === undefined || raw === null ? {} : obj(raw, "body");
  if (input.fulfillmentOrderLineItems !== undefined) {
    throw new UserError(400, "a fulfilment request covers the whole fulfilment order here: leave fulfillmentOrderLineItems out", { field: "fulfillmentOrderLineItems", code: "FULFILLMENT_ORDER_NOT_SPLITTABLE" });
  }
  return { message: optStr(input.message, "message", 5000) ?? null, notifyCustomer: bool(input.notifyCustomer, "notifyCustomer") ?? false };
}

export type AcceptInput = { message: string | null; estimatedShippedAt: Date | null };
export function acceptInput(raw: unknown): AcceptInput {
  const input = raw === undefined || raw === null ? {} : obj(raw, "body");
  let estimatedShippedAt: Date | null = null;
  if (input.estimatedShippedAt !== undefined && input.estimatedShippedAt !== null) {
    estimatedShippedAt = new Date(str(input.estimatedShippedAt, "estimatedShippedAt", 40));
    if (Number.isNaN(estimatedShippedAt.getTime())) throw new UserError(400, "estimatedShippedAt must be a date and time (ISO 8601)", { field: "estimatedShippedAt", code: "INVALID" });
  }
  return { message: optStr(input.message, "message", 5000) ?? null, estimatedShippedAt };
}

export type MessageInput = { message: string | null };
/** The body of a cancellation request, its answer, or a close: an optional message. */
export function messageInput(raw: unknown): MessageInput {
  const input = raw === undefined || raw === null ? {} : obj(raw, "body");
  return { message: optStr(input.message, "message", 5000) ?? null };
}

/** Shopify's FulfillmentOrderRejectionReason. */
export const REJECTION_REASONS = [
  "INCORRECT_ADDRESS", "INVENTORY_OUT_OF_STOCK", "INELIGIBLE_PRODUCT", "UNDELIVERABLE_DESTINATION", "INTERNATIONAL_SHIPPING_UNAVAILABLE", "INCORRECT_PRODUCT_INFO",
  "MISSING_CUSTOMS_INFO", "INVALID_SKU", "PAYMENT_DECLINED", "PACKAGE_PREFERENCE_NOT_SET", "INVALID_CONTACT_INFORMATION", "ORDER_TOO_LARGE",
  "MERCHANT_BLOCKED_OR_SUSPENDED", "OTHER",
] as const;
export type RejectInput = { message: string | null; reason: (typeof REJECTION_REASONS)[number] | null };
export function rejectInput(raw: unknown): RejectInput {
  const input = raw === undefined || raw === null ? {} : obj(raw, "body");
  const reason = input.reason === undefined || input.reason === null ? null : String(input.reason).toUpperCase();
  if (reason !== null && !(REJECTION_REASONS as readonly string[]).includes(reason)) {
    throw new UserError(400, `reason must be one of ${REJECTION_REASONS.join(", ")}`, { field: "reason", code: "INVALID" });
  }
  return { message: optStr(input.message, "message", 5000) ?? null, reason: reason as RejectInput["reason"] };
}

// ---- services ----------------------------------------------------------------------------------

export const serviceView = (s: ServiceRow) => ({
  id: s.id, legacyId: s.legacyId.toString(), admin_graphql_api_id: gid("FulfillmentService", s.legacyId), name: s.name, serviceName: s.name, handle: s.handle,
  callbackUrl: s.callbackUrl, trackingSupport: s.trackingSupport, inventoryManagement: s.inventoryManagement, fulfillmentOrdersOptIn: s.fulfillmentOrdersOptIn,
  locationId: s.locationId, appId: s.appId, type: "THIRD_PARTY", active: s.active, created: s.createdAt.toISOString(), updated: s.updatedAt.toISOString(), version: s.version,
});

export async function readServices(db: Db | Tx, orgId: string, id?: string) {
  return db.select().from(fulfillmentServices).where(and(eq(fulfillmentServices.orgId, orgId), id ? eq(fulfillmentServices.id, id) : undefined))
    .orderBy(asc(fulfillmentServices.legacyId));
}

async function lockService(tx: Tx, orgId: string, id: string, expectedVersion: number | null) {
  const [row] = await tx.select().from(fulfillmentServices).where(and(eq(fulfillmentServices.orgId, orgId), eq(fulfillmentServices.id, id))).for("update");
  if (!row) throw new UserError(404, "fulfilment service not found", { field: "id", code: "NOT_FOUND" });
  if (expectedVersion !== null && row.version !== expectedVersion) throw new UserError(409, `Version conflict. The current version is ${row.version}`, { field: "expectedVersion", code: "CONFLICT" });
  return row;
}

export const NOT_SERVICE_APP = "The app does not own this fulfilment service";
/** Refuses an app that did not register `service` (a shop's service included), as subscriptions/ownership.ts requireOwner does. A person or an agent key (`app` undefined) passes. */
export function requireServiceApp(app: string | undefined, service: Pick<ServiceRow, "appId">): void {
  if (app !== undefined && service.appId !== app) throw new UserError(403, NOT_SERVICE_APP, { field: "id", code: "INVALID_FULFILLMENT_ORDER" });
}

/**
 * Whether `app` may answer the request on this fulfilment order: the order is at the location of an active service the app registered. Read without
 * a lock (the action checks again under its own). A fulfilment order that is not at a service's location is left to the action's own answer.
 */
export async function ownsRequestTarget(db: Db | Tx, orgId: string, app: string, foId: string): Promise<boolean> {
  const [row] = await db.select({ appId: fulfillmentServices.appId }).from(fulfillmentOrders)
    .innerJoin(fulfillmentServices, and(eq(fulfillmentServices.orgId, fulfillmentOrders.orgId), eq(fulfillmentServices.locationId, fulfillmentOrders.locationId), eq(fulfillmentServices.active, true)))
    .where(and(eq(fulfillmentOrders.orgId, orgId), eq(fulfillmentOrders.id, foId)));
  return !row || row.appId === app;
}

/** Registers a fulfilment service and makes its location (queues `locations/create`). A name whose handle is taken is a 409. `appId`: the registering app, or null. */
export async function createFulfillmentService(tx: Tx, orgId: string, input: ServiceInput, now: Date, appId: string | null = null) {
  const name = input.name!;
  const handle = handleOf(name);
  const [taken] = await tx.select({ id: fulfillmentServices.id }).from(fulfillmentServices).where(and(eq(fulfillmentServices.orgId, orgId), eq(fulfillmentServices.handle, handle)));
  if (taken) throw new UserError(409, `a fulfilment service with the handle "${handle}" already exists`, { field: "name", code: "TAKEN" });
  const [location] = await tx.insert(locations).values({ orgId, id: randomUUIDv7(), name, fulfillsOnlineOrders: true }).returning();
  await queueEvent(tx, orgId, "locations/create", location);
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [service] = await tx.insert(fulfillmentServices).values({
    orgId, id: randomUUIDv7(), legacyId, locationId: location.id, name, handle, callbackUrl: input.callbackUrl ?? null, appId,
    trackingSupport: input.trackingSupport ?? true, inventoryManagement: input.inventoryManagement ?? false, fulfillmentOrdersOptIn: input.fulfillmentOrdersOptIn ?? true,
    createdAt: now, updatedAt: now,
  }).returning();
  return { fulfillmentService: serviceView(service), location: { id: location.id, name: location.name } };
}

/** Changes a service. A new name renames its location too (queues `locations/update`); the handle stays, as Shopify's does. */
export async function updateFulfillmentService(tx: Tx, orgId: string, id: string, expectedVersion: number | null, input: ServiceInput, now: Date, app?: string) {
  const current = await lockService(tx, orgId, id, expectedVersion);
  requireServiceApp(app, current);
  const [service] = await tx.update(fulfillmentServices).set({ ...input, updatedAt: now, version: sql`${fulfillmentServices.version} + 1` })
    .where(and(eq(fulfillmentServices.orgId, orgId), eq(fulfillmentServices.id, id))).returning();
  if (input.name !== undefined && input.name !== current.name) {
    const [location] = await tx.update(locations).set({ name: input.name }).where(and(eq(locations.orgId, orgId), eq(locations.id, current.locationId))).returning();
    await queueEvent(tx, orgId, "locations/update", location);
  }
  return { fulfillmentService: serviceView(service) };
}

/**
 * Removes a service. Its location is deactivated first, with the location rules (src/locations/manage.ts): refused while it has open fulfilment
 * orders or stock, unless `destinationLocationId` names where the stock goes (Shopify's inventoryAction TRANSFER).
 */
export async function deleteFulfillmentService(tx: Tx, orgId: string, id: string, input: { destinationLocationId?: string }, actor?: string, app?: string) {
  const current = await lockService(tx, orgId, id, null);
  requireServiceApp(app, current);
  await deactivateLocation(tx, orgId, current.locationId, input.destinationLocationId, actor);
  await tx.delete(fulfillmentServices).where(and(eq(fulfillmentServices.orgId, orgId), eq(fulfillmentServices.id, id)));
  return { deletedId: current.id, admin_graphql_api_id: gid("FulfillmentService", current.legacyId), locationId: current.locationId };
}

// ---- fulfilment requests -----------------------------------------------------------------------

/** The fulfilment order, locked through its order, and the active service whose location it is at. Not at a service's location: a 422. */
async function requestTarget(tx: Tx, orgId: string, foId: string, now: Date) {
  const { order, fo: at } = await lockFulfillmentOrder(tx, orgId, foId);
  await syncFulfillmentOrders(tx, order, now);
  const s = await readSnapshot(tx, order);
  const fo = s.fos.find((f) => f.id === at.id)!;
  const [service] = await tx.select().from(fulfillmentServices).where(and(eq(fulfillmentServices.orgId, orgId), eq(fulfillmentServices.locationId, fo.locationId), eq(fulfillmentServices.active, true)));
  if (!service || !service.fulfillmentOrdersOptIn) {
    throw new UserError(422, "the fulfilment order is not assigned to a fulfilment service's location", { field: "id", code: "INVALID_FULFILLMENT_ORDER" });
  }
  return { order, s, fo, service };
}

async function moveRequest(tx: Tx, orgId: string, fo: FoRow, from: readonly FoRow["requestStatus"][], to: FoRow["requestStatus"], now: Date, message?: string | null) {
  if (!from.includes(fo.requestStatus)) {
    throw new UserError(409, `the fulfilment request is ${fo.requestStatus}; it must be ${from.join(" or ")}`, { field: "id", code: "INVALID_REQUEST_STATUS" });
  }
  await tx.update(fulfillmentOrders).set({ requestStatus: to, ...(message !== undefined ? { requestMessage: message } : {}), updatedAt: now, version: sql`${fulfillmentOrders.version} + 1` })
    .where(and(eq(fulfillmentOrders.orgId, orgId), eq(fulfillmentOrders.id, fo.id), eq(fulfillmentOrders.requestStatus, fo.requestStatus)));
}

const requireOpen = (fo: FoRow, what: string) => {
  if (fo.status !== "open") throw new UserError(409, `a ${fo.status.replace("_", " ")} fulfilment order's request cannot be ${what}`, { field: "id", code: "INVALID_FULFILLMENT_ORDER" });
};

/** unsubmitted | rejected | closed -> submitted, with the merchant's message. Queues `fulfillment_orders/fulfillment_request_submitted`. */
export async function submitFulfillmentRequest(tx: Tx, orgId: string, foId: string, input: SubmitInput, now: Date) {
  const { order, s, fo } = await requestTarget(tx, orgId, foId, now);
  requireOpen(fo, "submitted");
  await requireShippingPayment(tx, order, now);
  const original = await fulfillmentOrderPayload(tx, s, fo);
  // closed: a fulfilment order that closed (its request with it) and opened again, when its fulfilment was cancelled, is submitted afresh.
  await moveRequest(tx, orgId, fo, ["unsubmitted", "rejected", "closed", "cancellation_accepted"], "submitted", now, input.message);
  const after = await readSnapshot(tx, order);
  const submitted = after.fos.find((f) => f.id === fo.id)!;
  await queueEvent(tx, orgId, "fulfillment_orders/fulfillment_request_submitted", {
    original_fulfillment_order: original.fulfillment_order,
    submitted_fulfillment_order: (await fulfillmentOrderPayload(tx, after, submitted)).fulfillment_order,
    fulfillment_order_merchant_request: { id: null, kind: "FULFILLMENT_REQUEST", message: input.message, request_options: { notify_customer: input.notifyCustomer }, sent_at: now.toISOString() },
  });
  return { originalFulfillmentOrder: viewOf(s, fo), submittedFulfillmentOrder: viewOf(after, submitted), unsubmittedFulfillmentOrder: null, snapshot: after, fo: submitted };
}

/** submitted -> accepted, by the service's own app (or a person or an agent key). Queues `fulfillment_orders/fulfillment_request_accepted`. */
export async function acceptFulfillmentRequest(tx: Tx, orgId: string, foId: string, input: AcceptInput, now: Date, app?: string) {
  const { order, fo, service } = await requestTarget(tx, orgId, foId, now);
  requireServiceApp(app, service);
  requireOpen(fo, "accepted");
  await moveRequest(tx, orgId, fo, ["submitted"], "accepted", now);
  const after = await readSnapshot(tx, order);
  const accepted = after.fos.find((f) => f.id === fo.id)!;
  const payload = await fulfillmentOrderPayload(tx, after, accepted);
  await queueEvent(tx, orgId, "fulfillment_orders/fulfillment_request_accepted", { ...payload, message: input.message, estimated_shipped_at: input.estimatedShippedAt?.toISOString() ?? null });
  return { fulfillmentOrder: viewOf(after, accepted), snapshot: after, fo: accepted };
}

/** submitted -> rejected, by the service's own app (or a person or an agent key); the merchant may submit again. Queues `fulfillment_orders/fulfillment_request_rejected`. */
export async function rejectFulfillmentRequest(tx: Tx, orgId: string, foId: string, input: RejectInput, now: Date, app?: string) {
  const { order, fo, service } = await requestTarget(tx, orgId, foId, now);
  requireServiceApp(app, service);
  requireOpen(fo, "rejected");
  await moveRequest(tx, orgId, fo, ["submitted"], "rejected", now);
  const after = await readSnapshot(tx, order);
  const rejected = after.fos.find((f) => f.id === fo.id)!;
  const payload = await fulfillmentOrderPayload(tx, after, rejected);
  await queueEvent(tx, orgId, "fulfillment_orders/fulfillment_request_rejected", { ...payload, message: input.message, reason: input.reason });
  return { fulfillmentOrder: viewOf(after, rejected), snapshot: after, fo: rejected };
}

// ---- cancellation requests ---------------------------------------------------------------------
//
//   request_status   accepted  --submit-->  cancellation_requested  --accept-->  cancellation_accepted   (the fulfilment order moves again, or is submitted afresh)
//                                           cancellation_requested  --reject-->  cancellation_rejected   (the service will fulfil it; it stays pinned)
// While a cancellation is requested the fulfilment order is the service's to answer, as it is while a fulfilment request is submitted.

const requireWorking = (fo: FoRow, what: string) => {
  if (fo.status !== "open" && fo.status !== "in_progress") throw new UserError(409, `a ${fo.status.replace("_", " ")} fulfilment order's cancellation cannot be ${what}`, { field: "id", code: "INVALID_FULFILLMENT_ORDER" });
};

/** accepted -> cancellation_requested, by the merchant. Queues `fulfillment_orders/cancellation_request_submitted`. */
export async function submitCancellationRequest(tx: Tx, orgId: string, foId: string, input: MessageInput, now: Date) {
  const { order, fo } = await requestTarget(tx, orgId, foId, now);
  requireWorking(fo, "requested");
  await moveRequest(tx, orgId, fo, ["accepted"], "cancellation_requested", now, input.message);
  const after = await readSnapshot(tx, order);
  const requested = after.fos.find((f) => f.id === fo.id)!;
  await queueEvent(tx, orgId, "fulfillment_orders/cancellation_request_submitted", {
    fulfillment_order: (await fulfillmentOrderPayload(tx, after, requested)).fulfillment_order,
    fulfillment_order_merchant_request: { id: null, kind: "CANCELLATION_REQUEST", message: input.message, request_options: {}, sent_at: now.toISOString() },
  });
  return { fulfillmentOrder: viewOf(after, requested), snapshot: after, fo: requested };
}

/** cancellation_requested -> cancellation_accepted, by the service's own app (or a person or an agent key). Queues `fulfillment_orders/cancellation_request_accepted`. */
export async function acceptCancellationRequest(tx: Tx, orgId: string, foId: string, input: MessageInput, now: Date, app?: string) {
  const { order, fo, service } = await requestTarget(tx, orgId, foId, now);
  requireServiceApp(app, service);
  requireWorking(fo, "accepted");
  await moveRequest(tx, orgId, fo, ["cancellation_requested"], "cancellation_accepted", now);
  const after = await readSnapshot(tx, order);
  const accepted = after.fos.find((f) => f.id === fo.id)!;
  await queueEvent(tx, orgId, "fulfillment_orders/cancellation_request_accepted", { ...(await fulfillmentOrderPayload(tx, after, accepted)), message: input.message });
  return { fulfillmentOrder: viewOf(after, accepted), snapshot: after, fo: accepted };
}

/** cancellation_requested -> cancellation_rejected, by the service's own app (or a person or an agent key). Queues `fulfillment_orders/cancellation_request_rejected`. */
export async function rejectCancellationRequest(tx: Tx, orgId: string, foId: string, input: MessageInput, now: Date, app?: string) {
  const { order, fo, service } = await requestTarget(tx, orgId, foId, now);
  requireServiceApp(app, service);
  requireWorking(fo, "rejected");
  await moveRequest(tx, orgId, fo, ["cancellation_requested"], "cancellation_rejected", now);
  const after = await readSnapshot(tx, order);
  const rejected = after.fos.find((f) => f.id === fo.id)!;
  await queueEvent(tx, orgId, "fulfillment_orders/cancellation_request_rejected", { ...(await fulfillmentOrderPayload(tx, after, rejected)), message: input.message });
  return { fulfillmentOrder: viewOf(after, rejected), snapshot: after, fo: rejected };
}

/**
 * The service marks an accepted fulfilment order incomplete (Shopify's fulfillmentOrderClose): it cannot ship what remains. Allowed on an open or
 * in-progress fulfilment order the service has accepted (or kept, by rejecting a cancellation). Sets status to incomplete and request_status to
 * closed so the merchant can reroute or move remaining units; orders.ts syncFulfillmentOrders keeps incomplete until fulfilled, cancelled, held
 * or moved. Queues `fulfillment_orders/fulfillment_service_failed_to_complete`.
 */
export async function closeFulfillmentOrder(tx: Tx, orgId: string, foId: string, input: MessageInput, now: Date, app?: string) {
  const { order, fo, service } = await requestTarget(tx, orgId, foId, now);
  requireServiceApp(app, service);
  if (fo.status !== "open" && fo.status !== "in_progress") throw new UserError(409, `a ${fo.status.replace("_", " ")} fulfilment order cannot be closed as incomplete`, { field: "id", code: "INVALID_FULFILLMENT_ORDER" });
  if (fo.requestStatus !== "accepted" && fo.requestStatus !== "cancellation_rejected") {
    throw new UserError(409, `the fulfilment request is ${fo.requestStatus}; it must be accepted or cancellation_rejected`, { field: "id", code: "INVALID_REQUEST_STATUS" });
  }
  await tx.update(fulfillmentOrders).set({ status: "incomplete", requestStatus: "closed", updatedAt: now, version: sql`${fulfillmentOrders.version} + 1` })
    .where(and(eq(fulfillmentOrders.orgId, orgId), eq(fulfillmentOrders.id, fo.id), inArray(fulfillmentOrders.status, ["open", "in_progress"]), eq(fulfillmentOrders.requestStatus, fo.requestStatus)));
  const after = await readSnapshot(tx, order);
  const closed = after.fos.find((f) => f.id === fo.id)!;
  await queueEvent(tx, orgId, "fulfillment_orders/fulfillment_service_failed_to_complete", { ...(await fulfillmentOrderPayload(tx, after, closed)), message: input.message });
  return { fulfillmentOrder: viewOf(after, closed), snapshot: after, fo: closed };
}

// ---- executors and routes ----------------------------------------------------------------------

const text = (p: Record<string, unknown>, name: string) => p[name] as string;
const expected = (p: Record<string, unknown>) => (typeof p.expectedVersion === "number" ? p.expectedVersion : null);
/** The requesting app's id, or undefined for a person or an agent key. The requester, not whoever approved: an approved request runs as its asker. */
const appOf = (requester: { app?: { appId: string } }) => requester.app?.appId;

export function fulfillmentServiceExecutors(write: Write, events: Insecure, deps: CaptureDeps): Executors {
  const project = <T extends { snapshot?: unknown; fo?: unknown }>({ snapshot: _s, fo: _f, ...body }: T) => ({ body });
  return {
    "cm.fulfillment_service.create": write(201, (tx, orgId, p, _requestId, requester) => createFulfillmentService(tx, orgId, serviceInput(p.body, true, events), new Date(), appOf(requester) ?? null)),
    "cm.fulfillment_service.update": write(200, (tx, orgId, p, _requestId, requester) => updateFulfillmentService(tx, orgId, text(p, "id"), expected(p), serviceInput(p.body, false, events), new Date(), appOf(requester))),
    "cm.fulfillment_service.delete": write(200, (tx, orgId, p, _requestId, requester) => deleteFulfillmentService(tx, orgId, text(p, "id"), deleteInput(p.body), requester.display, appOf(requester))),
    "cm.fulfillment_order.submit_request": async (ctx, p) => {
      const { db, orgId, requestId } = ctx;
      const id = text(p, "id");
      const input = submitInput(p.body);
      const order = await withTx(db, async tx => {
        const { order, fo } = await requestTarget(tx, orgId, id, new Date());
        requireOpen(fo, "submitted");
        if (!["unsubmitted", "rejected", "closed", "cancellation_accepted"].includes(fo.requestStatus))
          throw new UserError(409, `the fulfilment request is ${fo.requestStatus}`, { field: "id", code: "INVALID_REQUEST_STATUS" });
        return order;
      }, { orgId });
      if (order.captureMethod === "manual_on_fulfill") await captureBeforeShipping(db, orgId, order.id, requestId, deps);
      return write(200, tx => submitFulfillmentRequest(tx, orgId, id, input, new Date()), project)(ctx, p);
    },
    "cm.fulfillment_order.accept_request": write(200, (tx, orgId, p, _requestId, requester) => acceptFulfillmentRequest(tx, orgId, text(p, "id"), acceptInput(p.body), new Date(), appOf(requester)), project),
    "cm.fulfillment_order.reject_request": write(200, (tx, orgId, p, _requestId, requester) => rejectFulfillmentRequest(tx, orgId, text(p, "id"), rejectInput(p.body), new Date(), appOf(requester)), project),
    "cm.fulfillment_order.submit_cancellation_request": write(200, (tx, orgId, p) => submitCancellationRequest(tx, orgId, text(p, "id"), messageInput(p.body), new Date()), project),
    "cm.fulfillment_order.accept_cancellation_request": write(200, (tx, orgId, p, _requestId, requester) => acceptCancellationRequest(tx, orgId, text(p, "id"), messageInput(p.body), new Date(), appOf(requester)), project),
    "cm.fulfillment_order.reject_cancellation_request": write(200, (tx, orgId, p, _requestId, requester) => rejectCancellationRequest(tx, orgId, text(p, "id"), messageInput(p.body), new Date(), appOf(requester)), project),
    "cm.fulfillment_order.close": write(200, (tx, orgId, p, _requestId, requester) => closeFulfillmentOrder(tx, orgId, text(p, "id"), messageInput(p.body), new Date(), appOf(requester)), project),
  };
}

export function registerFulfillmentServiceRoutes(app: Hono, kit: AdminKit, events: Insecure): void {
  const { db, org, write, read, id } = kit;
  app.get(`${org}/fulfillment-services`, read(async (_db, orgId) => ({ fulfillmentServices: (await readServices(db, orgId)).map(serviceView) })));
  app.get(`${org}/fulfillment-services/:serviceId`, read(async (_db, orgId, c) => {
    const [service] = await readServices(db, orgId, id(c, "serviceId"));
    if (!service) throw new UserError(404, "fulfilment service not found", { field: "id", code: "NOT_FOUND" });
    return { fulfillmentService: serviceView(service) };
  }));
  app.post(`${org}/fulfillment-services`, write("cm.fulfillment_service.create", async (_orgId, body) => { serviceInput(body, true, events); return { body }; }));
  app.patch(`${org}/fulfillment-services/:serviceId`, write("cm.fulfillment_service.update", async (_orgId, body, c) => {
    const { expectedVersion, ...rest } = body;
    serviceInput(rest, false, events);
    return { id: id(c, "serviceId"), body: rest, ...(typeof expectedVersion === "number" ? { expectedVersion } : {}) };
  }));
  app.delete(`${org}/fulfillment-services/:serviceId`, write("cm.fulfillment_service.delete", async (_orgId, body, c) => { deleteInput(body); return { id: id(c, "serviceId"), body }; }));
  const request = (action: "cm.fulfillment_order.submit_request" | "cm.fulfillment_order.accept_request" | "cm.fulfillment_order.reject_request", check: (body: unknown) => unknown) =>
    write(action, async (_orgId, body, c) => { check(body); return { id: id(c, "fulfillmentOrderId"), body }; });
  app.post(`${org}/fulfillment-orders/:fulfillmentOrderId/fulfillment-request`, request("cm.fulfillment_order.submit_request", submitInput));
  app.post(`${org}/fulfillment-orders/:fulfillmentOrderId/fulfillment-request/accept`, request("cm.fulfillment_order.accept_request", acceptInput));
  app.post(`${org}/fulfillment-orders/:fulfillmentOrderId/fulfillment-request/reject`, request("cm.fulfillment_order.reject_request", rejectInput));
  const answer = (action: "cm.fulfillment_order.submit_cancellation_request" | "cm.fulfillment_order.accept_cancellation_request" | "cm.fulfillment_order.reject_cancellation_request" | "cm.fulfillment_order.close") =>
    write(action, async (_orgId, body, c) => { messageInput(body); return { id: id(c, "fulfillmentOrderId"), body }; });
  app.post(`${org}/fulfillment-orders/:fulfillmentOrderId/cancellation-request`, answer("cm.fulfillment_order.submit_cancellation_request"));
  app.post(`${org}/fulfillment-orders/:fulfillmentOrderId/cancellation-request/accept`, answer("cm.fulfillment_order.accept_cancellation_request"));
  app.post(`${org}/fulfillment-orders/:fulfillmentOrderId/cancellation-request/reject`, answer("cm.fulfillment_order.reject_cancellation_request"));
  app.post(`${org}/fulfillment-orders/:fulfillmentOrderId/close`, answer("cm.fulfillment_order.close"));
}
