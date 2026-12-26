// Fulfilments: what has shipped from an order, with whose tracking. Every function runs in the caller's transaction and starts by locking
// the order row (src/orders/common.ts lockOrder), so two fulfilments of one order never both take the same remaining units.
//
// Stock follows the fulfilment: creating one takes its units out of `committed` and `on_hand` (ledger reason order_fulfilled); cancelling or
// failing one puts them back (reason restock). A fulfilment made by a provider (the port) is first written `pending`, then updated with what
// the provider answered, so the provider is never called inside a database transaction (see executors.ts).
import { fraudGate } from "../fraud/store.ts";
import { landedCostGate } from "../landed-cost/gate-actions.ts";
import { outstanding } from "../orders/edit-balance.ts";
import { displayOrderName } from "../orders/name.ts";
import { and, asc, eq, sql } from "drizzle-orm";
import { allocateLegacyIds } from "../admin/catalog.ts";
import { WriteError } from "../admin/input.ts";
import type { Db, Queryable, Tx } from "../db/client.ts";
import { fulfillmentLines, fulfillments, inventoryAdjustments, orderLines } from "../db/schema.ts";
import type { ShipmentStatus } from "../db/schema.ts";
import { gid } from "../format.ts";
import { captureAuthorizedOrder, type CaptureDeps } from "../orders/capture.ts";
import { array, bool, findOrder, cancelReservation, int, lockOrder, obj, optStr, queueEvent, str, uuidOf } from "../orders/common.ts";
import type { Input, OrderRow } from "../orders/common.ts";
import { move, perVariant, takeForFulfillment } from "../orders/stock.ts";
import { heldRanked, readSnapshot, foLineStates, syncFulfillmentOrders } from "./orders.ts";
import type { FoLineState, FoRow, Snapshot } from "./orders.ts";
import { activeReturnLines } from "../orders/return-refund-balance.ts";
import { ACTIVE_FULFILLMENT, lineStates, refreshFulfillmentState } from "../orders/state.ts";
import { detectCarrier, resolveTracking } from "./carriers.ts";
import { appendEvent, EMPTY_EVENT, MAILED_STATUSES } from "./events.ts";
import type { Shipment } from "./port.ts";

export type FulfillmentRow = typeof fulfillments.$inferSelect;

export const SHIPMENT_STATUSES: readonly ShipmentStatus[] = ["label_printed", "label_purchased", "attempted_delivery", "ready_for_pickup", "confirmed", "in_transit", "out_for_delivery", "delivered", "failure", "carrier_picked_up", "delayed"];

// ---- input -------------------------------------------------------------------------------------

export type TrackingInput = { trackingCompany?: string | null; trackingNumber?: string | null; trackingUrl?: string | null; shipmentStatus?: ShipmentStatus | null };

function url(value: unknown, field: string): string | null | undefined {
  const v = optStr(value, field, 2000);
  if (v == null) return v;
  try { if (!/^https?:$/.test(new URL(v).protocol)) throw new Error(); } catch { throw new WriteError(400, `${field} must be an http or https URL`); }
  return v;
}

/** Tracking a provider reported, held to the rules a person's is (trackingOf): a company or number over 200 characters, or a page that is not an http or
 * https URL of at most 2048, is dropped (null), never stored. Dropped, not refused: the provider's verified status still counts. */
export function providerTracking(t: { company: string | null; number: string | null; url: string | null }): { company: string | null; number: string | null; url: string | null } {
  const text = (v: string | null) => (typeof v === "string" && v.trim() && v.length <= 200 ? v.trim() : null);
  let page: string | null = null;
  if (typeof t.url === "string" && t.url.length <= 2048) {
    try { if (/^https?:$/.test(new URL(t.url).protocol)) page = t.url; } catch { /* not a URL */ }
  }
  return { company: text(t.company), number: text(t.number), url: page };
}

function trackingOf(input: Input): TrackingInput {
  const out: TrackingInput = {};
  if (input.trackingCompany !== undefined) out.trackingCompany = optStr(input.trackingCompany, "trackingCompany", 200);
  if (input.trackingNumber !== undefined) out.trackingNumber = optStr(input.trackingNumber, "trackingNumber", 200);
  if (input.trackingUrl !== undefined) out.trackingUrl = url(input.trackingUrl, "trackingUrl");
  if (input.shipmentStatus !== undefined) {
    const status = typeof input.shipmentStatus === "string" ? input.shipmentStatus.toLowerCase() : input.shipmentStatus;
    if (status !== null && !SHIPMENT_STATUSES.includes(status as ShipmentStatus)) throw new WriteError(400, `shipmentStatus must be one of ${SHIPMENT_STATUSES.join(", ")}`);
    out.shipmentStatus = status as ShipmentStatus | null;
  }
  return out;
}

export type CreateInput = TrackingInput & {
  /** Omitted: everything that is left to ship. */
  lines?: { orderLineId: string; quantity: number }[];
  locationId?: string;
  /** The fulfilment order to ship from (Shopify's lineItemsByFulfillmentOrder, one entry). Omitted: the only one with something left, else the one `locationId` names. */
  fulfillmentOrderId?: string;
  notifyCustomer: boolean;
  /** `manual` (the shop shipped it and says how) or the name of a fulfilment provider. */
  provider: string;
};

export function createInput(raw: unknown): CreateInput {
  const input = obj(raw, "body");
  // Shopify's FulfillmentInput names the fulfilment order and its line items: `lineItemsByFulfillmentOrder: [{fulfillmentOrderId, fulfillmentOrderLineItems: [{id, quantity}]}]`.
  // One fulfilment ships from one fulfilment order, so one entry. `id` is the order line's id; `trackingInfo: {company, number, url}` is accepted for the tracking fields.
  let fulfillmentOrderId = input.fulfillmentOrderId === undefined ? undefined : uuidOf(input.fulfillmentOrderId, "fulfillmentOrderId");
  let rawLines = input.lines;
  if (input.lineItemsByFulfillmentOrder !== undefined) {
    const entries = array(input.lineItemsByFulfillmentOrder, "lineItemsByFulfillmentOrder", 1);
    if (entries.length !== 1) throw new WriteError(400, "lineItemsByFulfillmentOrder takes one fulfilment order: a fulfilment ships from one place");
    const entry = obj(entries[0], "lineItemsByFulfillmentOrder[0]");
    fulfillmentOrderId = uuidOf(entry.fulfillmentOrderId, "lineItemsByFulfillmentOrder[0].fulfillmentOrderId");
    if (entry.fulfillmentOrderLineItems !== undefined) {
      rawLines = array(entry.fulfillmentOrderLineItems, "fulfillmentOrderLineItems", 100).map((l, i) => {
        const item = obj(l, `fulfillmentOrderLineItems[${i}]`);
        return { orderLineId: item.id, quantity: item.quantity };
      });
    }
  }
  const lines = rawLines === undefined ? undefined : array(rawLines, "lines", 100).map((l, i) => {
    const line = obj(l, `lines[${i}]`);
    return { orderLineId: uuidOf(line.orderLineId, `lines[${i}].orderLineId`), quantity: int(line.quantity, `lines[${i}].quantity`, 1) };
  });
  if (lines && !lines.length) throw new WriteError(400, "lines must not be empty; leave it out to ship everything that is left");
  if (lines && new Set(lines.map((l) => l.orderLineId)).size !== lines.length) throw new WriteError(400, "lines names an order line twice");
  const provider = input.provider === undefined ? "manual" : str(input.provider, "provider", 40);
  if (!/^[a-z][a-z0-9_]*$/.test(provider)) throw new WriteError(400, "provider must be manual or a provider's name in lower case");
  const tracking = input.trackingInfo === undefined ? input : { ...input, ...trackingInfoOf(input.trackingInfo) };
  return {
    ...trackingOf(tracking), lines, fulfillmentOrderId, locationId: input.locationId === undefined ? undefined : uuidOf(input.locationId, "locationId"),
    notifyCustomer: bool(input.notifyCustomer, "notifyCustomer") ?? false, provider,
  };
}

/** Shopify's FulfillmentTrackingInput / TrackingInfoInput: {company, number, url} (one package; `numbers` and `urls` are taken when they hold one entry). */
export function trackingInfoOf(raw: unknown): Input {
  const info = obj(raw, "trackingInfo");
  const one = (single: unknown, many: unknown, field: string) => {
    if (many === undefined) return single;
    const list = array(many, field, 50);
    if (list.length > 1) throw new WriteError(400, `${field} takes one tracking number: a fulfilment has one package here`);
    return list[0] ?? null;
  };
  const out: Input = {};
  if (info.company !== undefined) out.trackingCompany = info.company;
  const number = one(info.number, info.numbers, "numbers");
  if (number !== undefined) out.trackingNumber = number;
  const url = one(info.url, info.urls, "urls");
  if (url !== undefined) out.trackingUrl = url;
  return out;
}

export type UpdateInput = TrackingInput & { notifyCustomer: boolean };
export function updateInput(raw: unknown): UpdateInput {
  let input = obj(raw, "body");
  if (input.trackingInfoInput !== undefined) input = { ...input, ...trackingInfoOf(input.trackingInfoInput) }; // Shopify's fulfillmentTrackingInfoUpdate
  const tracking = trackingOf(input);
  if (!Object.keys(tracking).length) throw new WriteError(400, "give trackingCompany, trackingNumber, trackingUrl or shipmentStatus");
  return { ...tracking, notifyCustomer: bool(input.notifyCustomer, "notifyCustomer") ?? false };
}

// ---- payload -----------------------------------------------------------------------------------

/** The tracking a new fulfilment gets: what was typed, with the company and the page filled in from the number where they were left out (carriers.ts). */
const detectedTracking = (i: TrackingInput) => resolveTracking({ trackingCompany: i.trackingCompany, trackingNumber: i.trackingNumber, trackingUrl: i.trackingUrl });

/** A fulfilment as the `fulfillments/*` webhooks carry it (Shopify's Fulfillment webhook shape), with our own ids beside Shopify's. */
export async function fulfillmentPayload(tx: Tx, order: OrderRow, f: FulfillmentRow, extra: Record<string, unknown> = {}) {
  const lines = await tx.select({ id: orderLines.id, variantId: orderLines.variantId, title: orderLines.productTitle, variantTitle: orderLines.variantTitle, sku: orderLines.sku, quantity: fulfillmentLines.quantity })
    .from(fulfillmentLines).innerJoin(orderLines, and(eq(orderLines.orgId, fulfillmentLines.orgId), eq(orderLines.id, fulfillmentLines.orderLineId)))
    .where(and(eq(fulfillmentLines.orgId, f.orgId), eq(fulfillmentLines.fulfillmentId, f.id))).orderBy(asc(orderLines.id));
  const earlier = await tx.select({ id: fulfillments.id }).from(fulfillments).where(and(eq(fulfillments.orgId, f.orgId), eq(fulfillments.orderId, f.orderId))).orderBy(asc(fulfillments.createdAt), asc(fulfillments.id));
  const legacyId = f.legacyId === null ? null : Number(f.legacyId);
  return {
    id: legacyId, admin_graphql_api_id: legacyId === null ? null : gid("Fulfillment", legacyId), fulfillmentId: f.id,
    order_id: Number(order.legacyId), order_number: order.number, name: `${displayOrderName(order)}.${earlier.findIndex((e) => e.id === f.id) + 1}`,
    status: f.status, shipment_status: f.shipmentStatus, service: f.provider, location_id: f.locationId,
    tracking_company: f.trackingCompany, tracking_number: f.trackingNumber, tracking_numbers: f.trackingNumber ? [f.trackingNumber] : [],
    tracking_url: f.trackingUrl, tracking_urls: f.trackingUrl ? [f.trackingUrl] : [], notify_customer: f.notifyCustomer,
    created_at: f.createdAt.toISOString(), updated_at: f.updatedAt.toISOString(),
    line_items: lines.map((l) => ({ id: l.id, variant_id: l.variantId, title: l.title, variant_title: l.variantTitle, sku: l.sku, quantity: l.quantity })), ...extra,
  };
}

// ---- create ------------------------------------------------------------------------------------

/** Why an order cannot be shipped right now, in words, or null. */
export function shippingRefusal(order: OrderRow, now: Date = new Date()): string | null {
  if (order.status === "cancelled") return `order #${order.number} is cancelled`;
  if (cancelReservation(order, now)) return `order #${order.number} is being cancelled`;
  if (order.holdReason !== null && order.holdResolution === null) return `order #${order.number} is on hold: a person must end the hold first`;
  if (order.financialStatus === "authorized") return `order #${order.number} requires payment capture before shipment`;
  if (order.financialStatus === "pending") return `order #${order.number} is not paid yet`;
  if (order.financialStatus === "voided" || order.financialStatus === "refunded") return `order #${order.number} is ${order.financialStatus}`;
  return null;
}

/**
 * The exchanges on this order whose balance is not paid yet: the return owes the shop (net difference above zero) and its charges that succeeded fall
 * short of it. Their exchange items do not ship until it is paid (the guard is here, where every way to ship ends).
 */
export async function unpaidExchangeReturnIds(db: Queryable, orgId: string, orderId: string): Promise<Set<string>> {
  const { rows } = await db.execute<{ id: string }>(sql`
    select r.id from base.cm__returns r where r.org_id = ${orgId} and r.order_id = ${orderId} and r.net_difference_minor > 0
      and r.net_difference_minor > coalesce((select sum(s.amount_minor) from base.cm__return_settlements s
        where s.org_id = r.org_id and s.return_id = r.id and s.direction = 'charge' and s.status = 'succeeded'), 0)`);
  return new Set(rows.map((r) => r.id));
}
const unpaidMessage = (order: OrderRow) => `order #${order.number} has exchange items whose balance is not paid yet: they ship once the exchange is settled`;

export type Created = { created: boolean; order: OrderRow; fulfillment: FulfillmentRow; lines: { orderLineId: string; variantId: string | null; sku: string | null; title: string; variantTitle: string; quantity: number }[] };

/**
 * The fulfilment order a fulfilment ships from: the one named, or the one at the named location, or the only one that has something left to ship
 * (and, when lines are given, covers them). An order that ships from several places must say which.
 */
function chooseFulfillmentOrder(s: Snapshot, input: CreateInput, unpaid: ReadonlySet<string>): { fo: FoRow; states: FoLineState[] } {
  const states = new Map(s.fos.map((fo) => [fo.id, foLineStates(s, fo.id)]));
  const left = (fo: FoRow) => (states.get(fo.id) ?? []).reduce((n, l) => n + l.remaining, 0);
  // Exchange items whose balance is not paid do not ship (src/fulfillment/service.ts unpaidExchangeReturnIds): a fulfilment of "everything left" does not wait for them or count their place.
  const shippable = (fo: FoRow) => (states.get(fo.id) ?? []).reduce((n, l) => n + (l.line.addedByReturnId !== null && unpaid.has(l.line.addedByReturnId) ? 0 : l.remaining), 0);
  const nothing = () => new WriteError(409, `nothing is left to ship on order #${s.order.number}`);
  for (const l of input.lines ?? []) if (!s.lines.some((x) => x.id === l.orderLineId)) throw new WriteError(400, `order line ${l.orderLineId} is not on order #${s.order.number}`);
  let candidates: FoRow[];
  if (input.fulfillmentOrderId) {
    const fo = s.fos.find((f) => f.id === input.fulfillmentOrderId);
    if (!fo) throw new WriteError(404, "fulfillmentOrderId is not a fulfilment order of this order");
    candidates = [fo];
  } else if (input.locationId) {
    const here = s.fos.filter((f) => f.locationId === input.locationId);
    const fo = here.find((f) => shippable(f) > 0) ?? here.find((f) => left(f) > 0) ?? here[0];
    if (!fo) throw new WriteError(409, "nothing is to be shipped from that location for this order: move its fulfilment order there first");
    candidates = [fo];
  } else {
    candidates = s.fos.filter((fo) => (input.lines ? left(fo) : shippable(fo)) > 0);
    if (input.lines) candidates = candidates.filter((fo) => input.lines!.every((l) => (states.get(fo.id) ?? []).some((x) => x.line.id === l.orderLineId && x.remaining > 0)));
    if (!candidates.length) {
      if (!input.lines && s.fos.some((fo) => left(fo) > 0)) throw new WriteError(409, `order #${s.order.number} has exchange items whose balance is not paid yet: they ship once the exchange is settled`);
      if (input.lines && s.fos.some((fo) => left(fo) > 0)) {
        throw new WriteError(409, `those lines are not all in one fulfilment order of order #${s.order.number}: say which fulfillmentOrderId to ship from`);
      }
      throw nothing();
    }
    if (candidates.length > 1) {
      throw new WriteError(409, `order #${s.order.number} ships from ${candidates.length} locations: say which fulfillmentOrderId to ship from (${candidates.map((f) => f.id).join(", ")})`);
    }
  }
  const fo = candidates[0];
  if (left(fo) === 0) throw nothing();
  if (fo.status === "on_hold") throw new WriteError(409, `the fulfilment order is on hold: release the hold first`);
  if (fo.status === "scheduled") throw new WriteError(409, `the fulfilment order is scheduled for ${fo.fulfillAt?.toISOString()}: it cannot be fulfilled before then`);
  if (fo.status === "cancelled" || fo.status === "closed") throw new WriteError(409, `the fulfilment order is ${fo.status}`);
  // Submitted to a fulfilment service and not yet answered: the service fulfils it once it accepts, or the merchant once it rejects (src/fulfillment/services.ts).
  if (fo.requestStatus === "submitted") throw new WriteError(409, "the fulfilment order is submitted to its fulfilment service: it can be fulfilled once the service accepts or rejects the request");
  if (fo.requestStatus === "cancellation_requested") throw new WriteError(409, "a cancellation of the fulfilment order is requested of its fulfilment service: it can be fulfilled once the service accepts or rejects the cancellation");
  return { fo, states: states.get(fo.id) ?? [] };
}

export async function captureBeforeShipping(db: Db, orgId: string, ref: string, requestId: string, deps: CaptureDeps) {
  const order = await findOrder(db, orgId, ref);
  if (order.financialStatus === "authorized" && order.captureMethod === "manual_on_fulfill")
    await captureAuthorizedOrder(db, orgId, order.id, { ...deps, requestId, actor: "fulfillment" });
}

export async function requireShippingPayment(tx: Tx, order: OrderRow, now: Date) {
  if (order.captureMethod !== "automatic") {
    const refusal = shippingRefusal(order, now);
    if (refusal) throw new WriteError(409, refusal);
    if (order.captureMethod === "manual_on_fulfill" && await outstanding(tx, order) > 0n)
      throw new WriteError(409, "Payment must cover the full order before shipment");
    if ((await fraudGate(tx, order)).status === "active" || await landedCostGate(tx, order) === "active")
      throw new WriteError(409, "Fraud or duties review blocks shipment");
  }
}

/** Writes the fulfilment and moves its stock. `pending` is for a provider's: the caller finishes it with applyShipment. Queues no fulfilment event. */
export async function createFulfillment(tx: Tx, orgId: string, ref: string, input: CreateInput, now: Date, requestId: string): Promise<Created> {
  const order = await lockOrder(tx, orgId, ref);
  await requireShippingPayment(tx, order, now);
  const [existing] = await tx.select().from(fulfillments)
    .where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, requestId), eq(fulfillments.orderId, order.id)));
  if (existing) {
    const lines = await tx.select({
      orderLineId: orderLines.id, variantId: orderLines.variantId, sku: orderLines.sku,
      title: orderLines.productTitle, variantTitle: orderLines.variantTitle, quantity: fulfillmentLines.quantity,
    }).from(fulfillmentLines).innerJoin(orderLines, and(eq(orderLines.orgId, orgId), eq(orderLines.id, fulfillmentLines.orderLineId)))
      .where(and(eq(fulfillmentLines.orgId, orgId), eq(fulfillmentLines.fulfillmentId, existing.id)));
    return { created: false, order, fulfillment: existing, lines };
  }
  const refusal = shippingRefusal(order, now);
  if (refusal) throw new WriteError(409, refusal);
  const unpaid = await unpaidExchangeReturnIds(tx, orgId, order.id);
  const owing = (s: { line: { addedByReturnId: string | null } }) => s.line.addedByReturnId !== null && unpaid.has(s.line.addedByReturnId);
  await syncFulfillmentOrders(tx, order, now); // an order nothing has touched yet is given its fulfilment orders here
  const snapshot = await readSnapshot(tx, order);
  const { fo, states } = chooseFulfillmentOrder(snapshot, input, unpaid);
  const chosen = input.lines
    ? input.lines.map((l) => {
      const s = states.find((x) => x.line.id === l.orderLineId);
      if (!s) {
        if (!snapshot.lines.some((x) => x.id === l.orderLineId)) throw new WriteError(400, `order line ${l.orderLineId} is not on order #${order.number}`);
        throw new WriteError(400, `order line ${l.orderLineId} is not in this fulfilment order`);
      }
      if (l.quantity > s.remaining) throw new WriteError(409, `only ${s.remaining} of "${s.line.productTitle}" is left to ship, not ${l.quantity}`);
      if (owing(s)) throw new WriteError(409, unpaidMessage(order));
      return { state: s, quantity: l.quantity };
    })
    : states.filter((s) => s.remaining > 0 && !owing(s)).map((s) => ({ state: s, quantity: s.remaining }));
  if (!chosen.length) {
    throw new WriteError(409, !input.lines && states.some((s) => s.remaining > 0 && owing(s)) ? unpaidMessage(order) : `nothing is left to ship on order #${order.number}`);
  }

  const detected = detectedTracking(input);
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const id = requestId;
  const manual = input.provider === "manual";
  const [fulfillment] = await tx.insert(fulfillments).values({
    orgId, id, legacyId, orderId: order.id, locationId: fo.locationId, fulfillmentOrderId: fo.id, status: manual ? "success" : "pending", provider: input.provider,
    trackingCompany: detected.trackingCompany ?? null, trackingNumber: detected.trackingNumber ?? null, trackingUrl: detected.trackingUrl ?? null,
    shipmentStatus: input.shipmentStatus ?? null, notifyCustomer: input.notifyCustomer, createdAt: now, updatedAt: now,
  }).returning();
  await tx.insert(fulfillmentLines).values(chosen.map((c) => ({ orgId, fulfillmentId: id, orderId: order.id, orderLineId: c.state.line.id, quantity: c.quantity })));

  // The stock leaves with the fulfilment, from here, whichever route made it (REST, Admin GraphQL, MCP, automatic). The order's commitments are taken from
  // the place the fulfilment order ships from first, then where the order holds the rest (moves included); units no commitment covers leave on hand at
  // the fulfilment order's place, and a shortfall refuses the whole fulfilment (the caller's transaction rolls back what was written above).
  const names = new Map<string, string[]>();
  for (const c of chosen) {
    const { productTitle, variantTitle, variantId, components } = c.state.line;
    const name = variantTitle && variantTitle !== "Default Title" ? `${productTitle} (${variantTitle})` : productTitle;
    for (const id of components?.length ? components.filter((p) => p.tracked).map((p) => p.variantId) : variantId ? [variantId] : []) names.set(id, [...(names.get(id) ?? []), name]);
  }
  const held = await heldRanked(tx, orgId, order.id);
  const trackedVariantIds: string[] = [];
  for (const [variantId, quantity] of [...perVariant(chosen.map((c) => ({ variantId: c.state.line.variantId, quantity: c.quantity, components: c.state.line.components })))].sort(([a], [b]) => a.localeCompare(b))) {
    const open = [...(held.get(variantId) ?? [])].sort((a, b) => Number(b.locationId === fo.locationId) - Number(a.locationId === fo.locationId));
    const { tracked } = await takeForFulfillment(tx, orgId, { fulfillmentId: id, locationId: fo.locationId, variantId, quantity, open, title: [...new Set(names.get(variantId))].join(", ") });
    if (tracked) trackedVariantIds.push(variantId);
  }
  // The record the stock invariant judges by: which variants were tracked as this shipped (an empty list is a record too: nothing was owed).
  await tx.update(fulfillments).set({ stockVariantIds: trackedVariantIds }).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, id)));
  const after = await refreshFulfillmentState(tx, order, now);
  return {
    created: true, order: after, fulfillment,
    lines: chosen.map((c) => ({ orderLineId: c.state.line.id, variantId: c.state.line.variantId, sku: c.state.line.sku, title: c.state.line.productTitle, variantTitle: c.state.line.variantTitle, quantity: c.quantity })),
  };
}

/** Queues `fulfillments/create` for a fulfilment that is now real. */
export async function announceCreated(tx: Tx, order: OrderRow, f: FulfillmentRow): Promise<void> {
  await queueEvent(tx, order.orgId, "fulfillments/create", await fulfillmentPayload(tx, order, f, { trackingChanged: true, pickupReady: f.shipmentStatus === "ready_for_pickup" }));
}

/** What the provider answered: its reference, state and tracking go onto the fulfilment. */
export async function applyShipment(tx: Tx, orgId: string, fulfillmentId: string, shipment: Shipment & { status: "pending" | "open" | "success" }, now: Date): Promise<{ order: OrderRow; fulfillment: FulfillmentRow; recorded: boolean }> {
  const { order, fulfillment: existing } = await lockFulfillment(tx, orgId, fulfillmentId, null);
  if (existing.providerRef) return { order, fulfillment: existing, recorded: false };
  if (existing.status !== "pending") throw new WriteError(409, "The shipment is no longer pending");
  // The provider's create-time answer is held to the same rules as its webhooks' tracking: capped, and only an http(s) tracking address.
  const tracking = providerTracking(shipment.tracking);
  const [fulfillment] = await tx.update(fulfillments).set({
    status: shipment.status, providerRef: shipment.ref, shipmentStatus: shipment.shipmentStatus,
    trackingCompany: tracking.company, trackingNumber: tracking.number, trackingUrl: tracking.url, updatedAt: now, version: sql`${fulfillments.version} + 1`,
  }).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, fulfillmentId))).returning();
  return { order, fulfillment, recorded: true };
}

// ---- update and cancel -------------------------------------------------------------------------

export async function lockFulfillment(tx: Tx, orgId: string, id: string, expected: number | null): Promise<{ order: OrderRow; fulfillment: FulfillmentRow }> {
  const [peek] = await tx.select({ orderId: fulfillments.orderId }).from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, id)));
  if (!peek) throw new WriteError(404, "fulfillment not found");
  const order = await lockOrder(tx, orgId, peek.orderId);
  const [fulfillment] = await tx.select().from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, id))).for("update");
  if (expected !== null && fulfillment.version !== expected) throw new WriteError(409, `Version conflict. The current version is ${fulfillment.version}`);
  return { order, fulfillment };
}

export const isActive = (f: Pick<FulfillmentRow, "status">) => (ACTIVE_FULFILLMENT as readonly string[]).includes(f.status);

export async function updateFulfillment(tx: Tx, orgId: string, id: string, expectedVersion: number, input: UpdateInput, now: Date) {
  const { order, fulfillment } = await lockFulfillment(tx, orgId, id, expectedVersion);
  if (!isActive(fulfillment)) throw new WriteError(409, `the fulfillment is ${fulfillment.status}; only a fulfilment that is shipping can be updated`);
  const patch: Partial<typeof fulfillments.$inferInsert> = {};
  if (input.trackingCompany !== undefined || input.trackingNumber !== undefined || input.trackingUrl !== undefined) {
    // What was typed wins. A new number gets its company from its format (else keeps the old one); a new number or company gets a fresh tracking page.
    const number = input.trackingNumber !== undefined ? input.trackingNumber : fulfillment.trackingNumber;
    const changed = input.trackingNumber !== undefined && input.trackingNumber !== fulfillment.trackingNumber;
    const company = input.trackingCompany !== undefined ? input.trackingCompany : (changed ? detectCarrier(number)?.carrier.company : undefined) ?? fulfillment.trackingCompany;
    const resolved = resolveTracking({ trackingNumber: number, trackingCompany: company, trackingUrl: input.trackingUrl !== undefined ? input.trackingUrl : changed || input.trackingCompany !== undefined ? undefined : fulfillment.trackingUrl });
    patch.trackingCompany = resolved.trackingCompany;
    patch.trackingNumber = resolved.trackingNumber;
    patch.trackingUrl = resolved.trackingUrl;
  }
  if (input.shipmentStatus !== undefined) patch.shipmentStatus = input.shipmentStatus;
  const trackingChanged = (["trackingCompany", "trackingNumber", "trackingUrl"] as const).some((k) => k in patch && patch[k] !== fulfillment[k]);
  const [after] = await tx.update(fulfillments).set({ ...patch, notifyCustomer: input.notifyCustomer, updatedAt: now, version: sql`${fulfillments.version} + 1` })
    .where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, id))).returning();
  // A status a person sets by hand is a shipment event too (the history on the timeline), and mails the customer for the statuses that do.
  const statusChanged = patch.shipmentStatus != null && patch.shipmentStatus !== fulfillment.shipmentStatus;
  if (statusChanged) await appendEvent(tx, order, after, { ...EMPTY_EVENT, status: patch.shipmentStatus! }, "manual", null, now);
  await queueEvent(tx, orgId, "fulfillments/update", await fulfillmentPayload(tx, order, after, {
    trackingChanged, statusChanged, pickupReady: patch.shipmentStatus === "ready_for_pickup" && fulfillment.shipmentStatus !== patch.shipmentStatus,
    ...(statusChanged && MAILED_STATUSES.includes(patch.shipmentStatus!) ? { shipmentEmail: patch.shipmentStatus } : {}),
  }));
  return { order, fulfillment: after };
}

/** Puts a fulfilment's units back (status `cancelled`, or `failure` when the provider failed) and takes it out of the order's shipped count. */
export async function cancelFulfillment(tx: Tx, orgId: string, id: string, expectedVersion: number | null, now: Date, status: "cancelled" | "failure" = "cancelled") {
  const { order, fulfillment } = await lockFulfillment(tx, orgId, id, expectedVersion);
  if (!isActive(fulfillment)) throw new WriteError(409, `the fulfillment is already ${fulfillment.status}`);
  const lines = await tx.select({ orderLineId: fulfillmentLines.orderLineId, quantity: fulfillmentLines.quantity }).from(fulfillmentLines)
    .where(and(eq(fulfillmentLines.orgId, orgId), eq(fulfillmentLines.fulfillmentId, id)));
  const states = await lineStates(tx, orgId, order.id);
  // An identical unit in another shipment cannot stand in for a unit claimed on this one.
  const reserved = new Map<string, number>();
  for (const { line } of await activeReturnLines(tx, orgId, order.id)) {
    if (line.fulfillmentId === id) {
      throw new WriteError(409, "This fulfillment includes units already reserved or restocked by a return or refund");
    }
    reserved.set(line.orderLineId, (reserved.get(line.orderLineId) ?? 0) + line.quantity);
  }
  // An order-line request can span shipments. Leave enough units to cover it,
  // without counting the same restocked units against the order twice.
  const returnable = new Map(states.map((state) => [
    state.line.id, Math.min(state.returnable, state.fulfilled - (reserved.get(state.line.id) ?? 0)),
  ]));
  for (const line of lines) {
    if (line.quantity > (returnable.get(line.orderLineId) ?? 0)) {
      throw new WriteError(409, "This fulfillment includes units already reserved or restocked by a return or refund");
    }
  }
  // Put back exactly what this fulfilment took, where it took it (the fulfilment order may have moved since).
  const taken = await tx.select().from(inventoryAdjustments).where(and(
    eq(inventoryAdjustments.orgId, orgId), eq(inventoryAdjustments.refType, "fulfillment"), eq(inventoryAdjustments.refId, id), eq(inventoryAdjustments.reason, "order_fulfilled")));
  for (const t of taken.sort((a, b) => a.variantId.localeCompare(b.variantId) || a.locationId.localeCompare(b.locationId))) {
    await move(tx, orgId, { variantId: t.variantId, locationId: t.locationId, onHand: -t.onHandDelta, committed: -t.committedDelta, reason: "restock", refType: "fulfillment", refId: id });
  }
  const [after] = await tx.update(fulfillments).set({ status, cancelledAt: now, updatedAt: now, version: sql`${fulfillments.version} + 1` })
    .where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, id))).returning();
  const refreshed = await refreshFulfillmentState(tx, order, now);
  await queueEvent(tx, orgId, "fulfillments/update", await fulfillmentPayload(tx, refreshed, after, { trackingChanged: false }));
  return { order: refreshed, fulfillment: after };
}

export async function loadFulfillment(tx: Tx, orgId: string, id: string) {
  const [peek] = await tx.select().from(fulfillments).where(and(eq(fulfillments.orgId, orgId), eq(fulfillments.id, id)));
  if (!peek) throw new WriteError(404, "fulfillment not found");
  return peek;
}
