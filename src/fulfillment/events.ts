// Shipment status as events (Shopify's FulfillmentEvent, fulfillmentEventCreate). Each event is a row in cm__fulfillment_events and a
// `fulfillment_events/create` outbox event; the fulfilment's `shipment_status` follows the event with the latest happened_at (an event that
// arrives late does not move the status back). A change of status also queues `fulfillments/update`, which is what the customer emails for
// out-for-delivery and delivered hang on (src/email/deliver.ts), when the fulfilment was to notify the customer.
//
// Where events come from: a person in the admin (source `manual`), a carrier's adapter polled through the port (src/fulfillment/carrier-port.ts,
// `syncCarrierTracking`), a signed provider webhook, or an admin integration posting to /carriers/:carrier/events. Each
// carrier event has the carrier's id, so the same event arriving twice (a retry, a poll after a push) is recorded once.
import { randomUUIDv7 } from "node:crypto";
import { and, asc, desc, eq, gt, lte, sql } from "drizzle-orm";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { UserError } from "../admin/input.ts";
import type { Db, Tx } from "../db/client.ts";
import { fulfillmentEvents, fulfillments } from "../db/schema.ts";
import type { ShipmentStatus } from "../db/schema.ts";
import { gid } from "../format.ts";
import { withTx } from "../db/client.ts";
import { obj, optStr, queueEvent } from "../orders/common.ts";
import type { Input, OrderRow } from "../orders/common.ts";
import { carrierByCompany, detectCarrier, normalizeNumber } from "./carriers.ts";
import { carrierEventInput, CarrierPortError } from "./carrier-port.ts";
import type { CarrierPorts } from "./carrier-port.ts";
import { fulfillmentPayload, isActive, lockFulfillment, SHIPMENT_STATUSES } from "./service.ts";
import type { FulfillmentRow } from "./service.ts";

export type EventInput = {
  status: ShipmentStatus; message: string | null; happenedAt: Date | null; estimatedDeliveryAt: Date | null;
  address1: string | null; city: string | null; province: string | null; country: string | null; zip: string | null; latitude: number | null; longitude: number | null;
};
export type EventRow = typeof fulfillmentEvents.$inferSelect;

const date = (value: unknown, field: string): Date | null => {
  if (value === undefined || value === null) return null;
  const at = new Date(String(value));
  if (typeof value !== "string" || Number.isNaN(at.getTime())) throw new UserError(400, `${field} must be a date and time (ISO 8601)`, { field, code: "INVALID" });
  return at;
};
const coordinate = (value: unknown, field: string, limit: number): number | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > limit) throw new UserError(400, `${field} must be a number between -${limit} and ${limit}`, { field, code: "INVALID" });
  return value;
};

/** Shopify's FulfillmentEventInput: status (FulfillmentEventStatus, any case), message, happenedAt, estimatedDeliveryAt, address1, city, province, country, zip, latitude, longitude. */
export function eventInput(raw: unknown): EventInput {
  const input: Input = obj(raw, "event");
  const status = String(input.status ?? "").toLowerCase() as ShipmentStatus;
  if (!SHIPMENT_STATUSES.includes(status)) throw new UserError(400, `status must be one of ${SHIPMENT_STATUSES.map((s) => s.toUpperCase()).join(", ")}`, { field: "status", code: "INVALID" });
  const text = (name: string, max = 200) => optStr(input[name], name, max) ?? null;
  return {
    status, message: text("message", 1000), happenedAt: date(input.happenedAt, "happenedAt"), estimatedDeliveryAt: date(input.estimatedDeliveryAt, "estimatedDeliveryAt"),
    address1: text("address1"), city: text("city"), province: text("province"), country: text("country"), zip: text("zip", 40),
    latitude: coordinate(input.latitude, "latitude", 90), longitude: coordinate(input.longitude, "longitude", 180),
  };
}

export const EMPTY_EVENT: Omit<EventInput, "status"> = { message: null, happenedAt: null, estimatedDeliveryAt: null, address1: null, city: null, province: null, country: null, zip: null, latitude: null, longitude: null };

export const eventView = (e: EventRow) => ({
  id: e.id, legacyId: e.legacyId.toString(), admin_graphql_api_id: gid("FulfillmentEvent", e.legacyId), fulfillmentId: e.fulfillmentId, status: e.status, message: e.message,
  happenedAt: e.happenedAt.toISOString(), estimatedDeliveryAt: e.estimatedDeliveryAt?.toISOString() ?? null, address1: e.address1, city: e.city, province: e.province, country: e.country,
  zip: e.zip, latitude: e.latitude, longitude: e.longitude, source: e.source, created: e.createdAt.toISOString(),
});

/** The shipment statuses whose arrival mails the customer (when the fulfilment was to notify them). */
export const MAILED_STATUSES: readonly ShipmentStatus[] = ["out_for_delivery", "delivered"];

/** Writes the event row and its outbox event. Returns null when this (source, externalId) was recorded before. Does not touch the fulfilment. */
export async function appendEvent(tx: Tx, order: OrderRow, f: FulfillmentRow, input: EventInput, source: string, externalId: string | null, now: Date): Promise<EventRow | null> {
  if (externalId) {
    const [known] = await tx.select({ id: fulfillmentEvents.id }).from(fulfillmentEvents).where(and(
      eq(fulfillmentEvents.orgId, f.orgId), eq(fulfillmentEvents.fulfillmentId, f.id), eq(fulfillmentEvents.source, source), eq(fulfillmentEvents.externalId, externalId)));
    if (known) return null;
  }
  const [legacyId] = await allocateLegacyIds(tx, f.orgId);
  const [event] = await tx.insert(fulfillmentEvents).values({
    orgId: f.orgId, id: randomUUIDv7(), legacyId, orderId: order.id, fulfillmentId: f.id, status: input.status, message: input.message, happenedAt: input.happenedAt ?? now,
    estimatedDeliveryAt: input.estimatedDeliveryAt, address1: input.address1, city: input.city, province: input.province, country: input.country, zip: input.zip,
    latitude: input.latitude, longitude: input.longitude, source, externalId, createdAt: now,
  }).returning();
  await queueEvent(tx, f.orgId, "fulfillment_events/create", {
    id: Number(event.legacyId), admin_graphql_api_id: gid("FulfillmentEvent", event.legacyId), fulfillmentEventId: event.id, fulfillment_id: f.legacyId === null ? null : Number(f.legacyId), fulfillmentId: f.id,
    order_id: Number(order.legacyId), status: event.status, message: event.message, happened_at: event.happenedAt.toISOString(), estimated_delivery_at: event.estimatedDeliveryAt?.toISOString() ?? null,
    address1: event.address1, city: event.city, province: event.province, country: event.country, zip: event.zip, latitude: event.latitude, longitude: event.longitude,
    source: event.source, created_at: event.createdAt.toISOString(), updated_at: event.createdAt.toISOString(),
  });
  return event;
}

/** How far ahead of the server's clock an event may be dated. A carrier's clock runs a little fast; an hour ahead is a mistake that would stay the latest event. */
export const MAX_EVENT_SKEW_MS = 5 * 60_000;
const tooFarAhead = (input: Pick<EventInput, "happenedAt">, now: Date) => input.happenedAt !== null && input.happenedAt.getTime() > now.getTime() + MAX_EVENT_SKEW_MS;

export type Recorded = { event: EventRow | null; fulfillment: FulfillmentRow; order: OrderRow; statusChanged: boolean };

/** One shipment event for a fulfilment. Idempotent on (source, externalId). The caller sends the webhooks and mail it queued. */
export async function recordShipmentEvent(tx: Tx, orgId: string, fulfillmentId: string, input: EventInput, source: string, externalId: string | null, now: Date, expectedNumber?: string): Promise<Recorded> {
  if (tooFarAhead(input, now)) throw new UserError(400, `happenedAt is more than ${MAX_EVENT_SKEW_MS / 60_000} minutes in the future`, { field: "happenedAt", code: "INVALID" });
  const { order, fulfillment } = await lockFulfillment(tx, orgId, fulfillmentId, null);
  // A merchant can replace a tracking number while the carrier request is in flight.
  if (expectedNumber !== undefined && normalizeNumber(fulfillment.trackingNumber ?? "") !== expectedNumber) {
    throw new UserError(409, "tracking number changed");
  }
  if (expectedNumber !== undefined) {
    const carrier = carrierByCompany(fulfillment.trackingCompany) ?? detectCarrier(fulfillment.trackingNumber)?.carrier;
    if (carrier && carrier.key !== source) throw new UserError(409, "tracking carrier changed");
  }
  if (!isActive(fulfillment)) throw new UserError(409, `the fulfilment is ${fulfillment.status}; only a fulfilment that is shipping has shipment events`, { field: "fulfillmentId", code: "INVALID" });
  const event = await appendEvent(tx, order, fulfillment, input, source, externalId, now);
  if (!event) return { event: null, fulfillment, order, statusChanged: false };
  // The status is the latest event's: a late arrival is kept in the history and leaves the status alone.
  const [latest] = await tx.select({ status: fulfillmentEvents.status }).from(fulfillmentEvents).where(and(eq(fulfillmentEvents.orgId, orgId), eq(fulfillmentEvents.fulfillmentId, fulfillmentId)))
    .orderBy(desc(fulfillmentEvents.happenedAt), desc(fulfillmentEvents.createdAt), desc(fulfillmentEvents.id)).limit(1);
  if (!latest || latest.status === fulfillment.shipmentStatus) return { event, fulfillment, order, statusChanged: false };
  const [after] = await tx.update(fulfillments).set({ shipmentStatus: latest.status, updatedAt: now, version: sql`${fulfillments.version} + 1` })
    .where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, fulfillmentId))).returning();
  await queueEvent(tx, orgId, "fulfillments/update", await fulfillmentPayload(tx, order, after, {
    trackingChanged: false, pickupReady: latest.status === "ready_for_pickup", shipmentStatusChanged: latest.status,
    ...(MAILED_STATUSES.includes(latest.status) ? { shipmentEmail: latest.status } : {}),
  }));
  return { event, fulfillment: after, order, statusChanged: true };
}

export async function eventsOf(db: Db | Tx, orgId: string, fulfillmentId: string) {
  const rows = await db.select().from(fulfillmentEvents).where(and(eq(fulfillmentEvents.orgId, orgId), eq(fulfillmentEvents.fulfillmentId, fulfillmentId)))
    .orderBy(asc(fulfillmentEvents.happenedAt), asc(fulfillmentEvents.createdAt), asc(fulfillmentEvents.id));
  return rows.map(eventView);
}

// ---- the carrier side ------------------------------------------------------------------------------------

export type SyncResult = { checked: number; recorded: number; skipped: number; failed: { fulfillmentId: string; reason: string }[] };

type SyncOptions = { fulfillmentId?: string; afterId?: string; limit?: number; now?: Date; deadline?: number };

// Visit each candidate at most once, even when a page straddles the saved cursor.
async function* trackingCandidates(db: Db, orgId: string, opts: SyncOptions) {
  const batchSize = 50;
  const start = opts.fulfillmentId ? undefined : opts.afterId;
  for (const end of start ? [undefined, start] : [undefined]) {
    let after = end ? undefined : start;
    while (true) {
      const rows = await db.select({
        id: fulfillments.id, trackingCompany: fulfillments.trackingCompany, trackingNumber: fulfillments.trackingNumber,
      }).from(fulfillments).where(and(
        eq(fulfillments.orgId, orgId), sql`${fulfillments.status} in ('pending','open','success')`, sql`${fulfillments.trackingNumber} is not null`,
        sql`(${fulfillments.shipmentStatus} is null or ${fulfillments.shipmentStatus} not in ('delivered','failure'))`,
        opts.fulfillmentId ? eq(fulfillments.id, opts.fulfillmentId) : undefined,
        after ? gt(fulfillments.id, after) : undefined,
        end ? lte(fulfillments.id, end) : undefined,
      )).orderBy(asc(fulfillments.id)).limit(batchSize);
      yield* rows;
      if (rows.length < batchSize) break;
      after = rows[rows.length - 1].id;
    }
  }
}

/**
 * Asks each carrier's adapter what happened to the active fulfilments that have a tracking number, and records what is new. The port is called
 * outside any transaction. A carrier that is down or has no adapter here leaves its fulfilments for the next run. `fulfillmentId` limits it to one.
 */
export async function syncCarrierTracking(db: Db, ports: CarrierPorts, orgId: string, opts: SyncOptions = {}) {
  const now = opts.now ?? new Date();
  const deadline = opts.deadline ?? Infinity;
  const result: SyncResult = { checked: 0, recorded: 0, skipped: 0, failed: [] };
  let lastId = opts.afterId;
  const candidates = trackingCandidates(db, orgId, opts);
  while (result.checked < (opts.limit ?? 50) && Date.now() < deadline) {
    const next = await candidates.next();
    if (next.done) return { ...result, lastId: undefined };
    if (Date.now() >= deadline) break;
    const f = next.value;
    const carrier = carrierByCompany(f.trackingCompany) ?? detectCarrier(f.trackingNumber)?.carrier ?? null;
    const port = carrier ? ports[carrier.key] : undefined;
    if (!carrier || !port) { lastId = f.id; result.skipped++; continue; }
    const number = normalizeNumber(f.trackingNumber!);
    let events;
    try {
      const [last] = await db.select({ at: fulfillmentEvents.happenedAt }).from(fulfillmentEvents).where(and(eq(fulfillmentEvents.orgId, orgId), eq(fulfillmentEvents.fulfillmentId, f.id), eq(fulfillmentEvents.source, carrier.key)))
        .orderBy(desc(fulfillmentEvents.happenedAt)).limit(1);
      if (Date.now() >= deadline) break;
      events = await port.track(number, {
        since: last ? new Date(last.at.getTime() - 1) : undefined,
        timeoutMs: Math.max(1, Math.min(10_000, deadline - Date.now())),
      });
    } catch (error) {
      result.failed.push({ fulfillmentId: f.id, reason: error instanceof CarrierPortError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error) });
    }
    lastId = f.id;
    result.checked++;
    for (const e of events ?? []) {
      if (Date.now() >= deadline) break;
      if (tooFarAhead({ happenedAt: e.happenedAt }, now)) { result.skipped++; continue; } // a carrier's mistake does not stop the rest
      const done = await withTx(db, (tx) => recordShipmentEvent(tx, orgId, f.id, carrierEventInput(e), carrier.key, e.externalId, now, number)
        .catch((error) => { if (error instanceof UserError && error.status === 409) return null; throw error; }), { orgId });
      if (done?.event) result.recorded++;
    }
  }
  return { ...result, lastId };
}

/** What a carrier's push names: the carrier, a tracking number, and events with the carrier's ids (the body of POST /carriers/:carrier/events). */
export function inboundInput(raw: unknown): { trackingNumber: string; events: (EventInput & { externalId: string })[] } {
  const input = obj(raw, "body");
  const number = typeof input.trackingNumber === "string" ? normalizeNumber(input.trackingNumber) : "";
  if (!number) throw new UserError(400, "trackingNumber is required", { field: "trackingNumber", code: "INVALID" });
  if (!Array.isArray(input.events) || !input.events.length || input.events.length > 100) throw new UserError(400, "events must be a list of 1 to 100", { field: "events", code: "INVALID" });
  return {
    trackingNumber: number,
    events: input.events.map((e, i) => {
      const item = obj(e, `events[${i}]`);
      if (typeof item.externalId !== "string" || !item.externalId.trim() || item.externalId.length > 200) throw new UserError(400, `events[${i}].externalId is the carrier's id for the event`, { field: `events[${i}].externalId`, code: "INVALID" });
      return { ...eventInput(item), externalId: item.externalId.trim() };
    }),
  };
}
