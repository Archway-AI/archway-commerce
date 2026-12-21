// Fulfilment holds: Shopify's fulfillmentOrderHold, fulfillmentOrderReleaseHold and fulfillmentOrderReschedule.
//
// A hold stops a fulfilment order from being fulfilled (createFulfillment refuses on_hold) without cancelling anything. It is a different thing from
// the payment-mismatch hold on an order (src/orders/holds.ts, cm__orders.hold_reason): that one stops the whole order, this one a single fulfilment
// order, and merchants and apps (a fraud check, a fulfilment service) place and release them on their own.
//
// Departure (docs/fulfillment-depth.md): a hold covers a whole fulfilment order. Shopify can hold some of its lines, which splits it; here a request
// that names fewer lines than are left is refused with FULFILLMENT_ORDER_NOT_SPLITTABLE.
import { canPlaceUserHold, MANAGED_GATE_HOLD_PREFIXES, isManagedGateHoldHandle as reserved, unnamedReleaseCandidates, USER_HOLD_LIMIT } from "../fraud/gate.ts";
import { GATE_HOLDER } from "./gate-holds.ts";
import { inboundGid } from "../format.ts";
import { randomUUIDv7 } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import { allocateLegacyIds } from "../admin/catalog.ts";
import type { Tx } from "../db/client.ts";
import { fulfillmentHolds, fulfillmentOrders, orders } from "../db/schema.ts";
import type { HoldReason } from "../db/schema.ts";
import { array, bool, int, lockOrder, obj, optStr, queueEvent, str, uuidOf } from "../orders/common.ts";
import type { OrderRow } from "../orders/common.ts";
import { processPaidOrder } from "../orders/processing.ts";
import { foLineStates, fulfillmentOrderPayload, readSnapshot, syncFulfillmentOrders } from "./orders.ts";
import type { FoRow, HoldRow } from "./orders.ts";

export const HOLD_REASONS: HoldReason[] = ["awaiting_payment", "awaiting_return_items", "high_risk_of_fraud", "incorrect_address", "inventory_out_of_stock", "online_store_post_purchase_cross_sell", "other", "unknown_delivery_date"];
export const HOLD_LIMIT = USER_HOLD_LIMIT;
export const RESERVED_HOLD_PREFIXES = MANAGED_GATE_HOLD_PREFIXES;

function assertPublicHandle(handle: string) {
  if (reserved(handle)) throw new UserError(400, "this handle is reserved for a fulfilment gate", { field: "handle", code: "RESERVED" });
}

/** The fulfilment order and its order, the order locked (every fulfilment-order write takes the order's lock first). */
export async function lockFulfillmentOrder(tx: Tx, orgId: string, foId: string): Promise<{ order: OrderRow; fo: FoRow }> {
  const [peek] = await tx.select().from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, orgId), eq(fulfillmentOrders.id, foId)));
  if (!peek) throw new UserError(404, "fulfilment order not found", { field: "id", code: "FULFILLMENT_ORDER_NOT_FOUND" });
  const order = await lockOrder(tx, orgId, peek.orderId);
  const [fo] = await tx.select().from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, orgId), eq(fulfillmentOrders.id, foId)));
  return { order, fo };
}

export type HoldInput = { reason: HoldReason; reasonNotes: string | null; handle: string; externalId: string | null; lines?: { orderLineId: string; quantity: number }[] };

/** Shopify's FulfillmentOrderHoldInput: reason (the FulfillmentHoldReason enum), reasonNotes, handle, externalId, fulfillmentOrderLineItems; notifyMerchant is read and ignored. */
export function holdInput(raw: unknown): HoldInput {
  const input = obj(raw, "body");
  const handle = optStr(input.handle, "handle", 64) ?? "";
  assertPublicHandle(handle);
  const reason = String(input.reason ?? "").toLowerCase() as HoldReason;
  if (!HOLD_REASONS.includes(reason)) throw new UserError(400, `reason must be one of ${HOLD_REASONS.map((r) => r.toUpperCase()).join(", ")}`, { field: "reason", code: "INVALID" });
  bool(input.notifyMerchant, "notifyMerchant");
  const lines = input.fulfillmentOrderLineItems === undefined ? undefined : array(input.fulfillmentOrderLineItems, "fulfillmentOrderLineItems", 100).map((l, i) => {
    const item = obj(l, `fulfillmentOrderLineItems[${i}]`);
    return { orderLineId: uuidOf(item.id, `fulfillmentOrderLineItems[${i}].id`), quantity: int(item.quantity, `fulfillmentOrderLineItems[${i}].quantity`, 0) };
  });
  return {
    reason, reasonNotes: optStr(input.reasonNotes, "reasonNotes", 2000) ?? null, handle,
    externalId: optStr(input.externalId, "externalId", 200) ?? null, lines,
  };
}

const holdOf = (db: Tx) => async (foId: string, orgId: string) => db.select().from(fulfillmentHolds).where(and(eq(fulfillmentHolds.orgId, orgId), eq(fulfillmentHolds.fulfillmentOrderId, foId), isNull(fulfillmentHolds.releasedAt)));

export async function holdFulfillmentOrder(tx: Tx, orgId: string, foId: string, input: HoldInput, by: string, now: Date) {
  assertPublicHandle(input.handle);
  const { order, fo: at } = await lockFulfillmentOrder(tx, orgId, foId);
  await syncFulfillmentOrders(tx, order, now);
  let s = await readSnapshot(tx, order);
  const fo = s.fos.find((f) => f.id === at.id)!;
  if (fo.status === "closed" || fo.status === "cancelled") throw new UserError(409, `the fulfilment order is ${fo.status}`, { field: "id", code: "INVALID" });
  const states = foLineStates(s, fo.id).filter((l) => l.remaining > 0);
  if (input.lines) {
    for (const [i, l] of input.lines.entries()) {
      if (l.quantity < 1) throw new UserError(400, "a quantity must be more than zero", { field: `fulfillmentOrderLineItems[${i}].quantity`, code: "GREATER_THAN_ZERO" });
      const st = states.find((x) => x.line.id === l.orderLineId);
      if (!st || l.quantity > st.remaining) throw new UserError(400, "that is more than is left to ship", { field: `fulfillmentOrderLineItems[${i}].quantity`, code: "INVALID_LINE_ITEM_QUANTITY" });
    }
    if (new Set(input.lines.map((l) => l.orderLineId)).size !== input.lines.length) throw new UserError(400, "a line is named twice", { field: "fulfillmentOrderLineItems", code: "DUPLICATED_FULFILLMENT_ORDER_LINE_ITEMS" });
    if (states.some((st) => (input.lines!.find((l) => l.orderLineId === st.line.id)?.quantity ?? 0) !== st.remaining)) {
      throw new UserError(409, "a hold covers the whole fulfilment order here: name every line with what is left, or none", { field: "fulfillmentOrderLineItems", code: "FULFILLMENT_ORDER_NOT_SPLITTABLE" });
    }
  }
  const live = await holdOf(tx)(fo.id, orgId);
  if (!canPlaceUserHold(live)) throw new UserError(409, `a fulfilment order holds at most ${HOLD_LIMIT} holds`, { field: "id", code: "FULFILLMENT_ORDER_HOLD_LIMIT_REACHED" });
  if (live.some((h) => h.handle === input.handle)) throw new UserError(409, `a hold with the handle "${input.handle}" is already on this fulfilment order`, { field: "handle", code: "TAKEN" });
  const [legacyId] = await allocateLegacyIds(tx, orgId);
  const [hold] = await tx.insert(fulfillmentHolds).values({
    orgId, id: randomUUIDv7(), legacyId, orderId: order.id, fulfillmentOrderId: fo.id, handle: input.handle, reason: input.reason, reasonNotes: input.reasonNotes,
    externalId: input.externalId, heldBy: by, createdAt: now,
  }).returning();
  await syncFulfillmentOrders(tx, order, now);
  s = await readSnapshot(tx, order);
  const after = s.fos.find((f) => f.id === fo.id)!;
  await queueEvent(tx, orgId, "fulfillment_orders/placed_on_hold", await fulfillmentOrderPayload(tx, s, after));
  return { fo: after, hold, snapshot: s };
}

export type ReleaseInput = { holdIds?: string[]; handle?: string; externalId?: string };

/**
 * Shopify's fulfillmentOrderReleaseHold: the id, and `holdIds` (FulfillmentHold gids or our ids) or `externalId`; ours also takes `handle`.
 * Departure (docs/fulfillment-depth.md): Shopify releases every hold when none is named, but only the holds the calling app may release. Holds here
 * have no owning app, so a release that names none releases the one hold there is, and is refused while there are several: one party never
 * lifts another's hold (a fraud app's, say) by leaving the name out.
 */
export function releaseInput(raw: unknown): ReleaseInput {
  const input = raw === undefined || raw === null ? {} : obj(raw, "body");
  const holdIds = input.holdIds === undefined ? undefined
    : array(input.holdIds, "holdIds", HOLD_LIMIT).map((v, i) => {
      const match = typeof v === "string" && /^gid:\/\/shopify\/FulfillmentHold\/(\d+)$/.exec(inboundGid(v));
      return match ? match[1] : uuidOf(v, `holdIds[${i}]`);
    });
  // A hold made without a handle has the handle "": naming it back is the same as naming none.
  return { holdIds, handle: input.handle === "" ? undefined : optStr(input.handle, "handle", 64) ?? undefined, externalId: optStr(input.externalId, "externalId", 200) ?? undefined };
}

export async function releaseFulfillmentOrderHold(tx: Tx, orgId: string, foId: string, input: ReleaseInput, by: string, now: Date) {
  const { order, fo: at } = await lockFulfillmentOrder(tx, orgId, foId);
  const live = await holdOf(tx)(at.id, orgId);
  if (!live.length) throw new UserError(409, "the fulfilment order has no hold to release", { field: "id", code: "INVALID" });
  const named = input.holdIds !== undefined || input.handle !== undefined || input.externalId !== undefined;
  const candidates = named ? live : unnamedReleaseCandidates(live);
  if (!named && candidates.length > 1) {
    throw new UserError(400, `the fulfilment order has ${candidates.length} holds: name the ones to release with holdIds`, { field: "holdIds", code: "INVALID" });
  }
  const matching: HoldRow[] = candidates.filter((h) => (input.holdIds === undefined || input.holdIds.includes(h.id) || input.holdIds.includes(String(h.legacyId)))
    && (input.handle === undefined || h.handle === input.handle) && (input.externalId === undefined || h.externalId === input.externalId));
  if (named && !matching.length) throw new UserError(404, "no hold on this fulfilment order matches", { field: input.holdIds !== undefined ? "holdIds" : input.handle !== undefined ? "handle" : "externalId", code: "NOT_FOUND" });
  if (!matching.length || matching.some(h => reserved(h.handle))) {
    throw new UserError(409, "resolve the fulfilment gate before releasing this hold", { field: "holdIds", code: "GATE_HOLD_MANAGED" });
  }
  const s = await releaseHolds(tx, order, matching, by, now);
  return { fo: s.fos.find(f => f.id === at.id)!, snapshot: s };
}

export async function releaseGateHolds(tx: Tx, order: OrderRow, prefix: typeof RESERVED_HOLD_PREFIXES[number], by: string, now = new Date()) {
  const live = await tx.select().from(fulfillmentHolds).where(and(eq(fulfillmentHolds.orgId, order.orgId),
    eq(fulfillmentHolds.orderId, order.id), isNull(fulfillmentHolds.releasedAt)));
  const matching = live.filter(h => h.handle.startsWith(prefix) && h.heldBy === GATE_HOLDER);
  if (matching.length) await releaseHolds(tx, order, matching, by, now);
}

async function releaseHolds(tx: Tx, order: OrderRow, matching: HoldRow[], by: string, now: Date) {
  const { orgId } = order;
  for (const h of matching) {
    await tx.update(fulfillmentHolds).set({ releasedAt: now, releasedBy: by }).where(and(eq(fulfillmentHolds.orgId, orgId), eq(fulfillmentHolds.id, h.id)));
  }
  await syncFulfillmentOrders(tx, order, now);
  // Ending the hold runs the automatic fulfilment again for what it left, as ending the order's own hold does (orders/holds.ts): a fulfilment order that was refused for its hold is shipped now
  // (or refused again, for its new reason), and the order's flag says what is true. The order is read again: it was locked above, and the sync may have changed it.
  const [current] = await tx.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.id, order.id)));
  await processPaidOrder(tx, current, true); // as when the order was paid: it waits for Stripe's risk outcome and for a risk hold to end, so a release does not ship what the payment would not have
  const s = await readSnapshot(tx, order);
  for (const fo of s.fos) {
    const released = matching.filter(h => h.fulfillmentOrderId === fo.id).map(h => h.id);
    if (released.length) await queueEvent(tx, orgId, "fulfillment_orders/hold_released", await fulfillmentOrderPayload(tx, s, fo, { released_holds: released }));
  }
  return s;
}

export type RescheduleInput = { fulfillAt: Date };

/** Shopify's fulfillmentOrderReschedule: `newFulfillAt`. */
export function rescheduleInput(raw: unknown): RescheduleInput {
  const input = obj(raw, "body");
  const text = str(input.newFulfillAt ?? input.fulfillAt, "newFulfillAt", 40);
  const at = new Date(text);
  if (Number.isNaN(at.getTime())) throw new UserError(400, "newFulfillAt must be a date and time (ISO 8601)", { field: "newFulfillAt", code: "INVALID" });
  return { fulfillAt: at };
}

export async function rescheduleFulfillmentOrder(tx: Tx, orgId: string, foId: string, input: RescheduleInput, now: Date) {
  const { order, fo: at } = await lockFulfillmentOrder(tx, orgId, foId);
  await syncFulfillmentOrders(tx, order, now);
  const [fo] = await tx.select().from(fulfillmentOrders).where(and(eq(fulfillmentOrders.orgId, orgId), eq(fulfillmentOrders.id, at.id)));
  if (!["open", "scheduled"].includes(fo.status)) throw new UserError(409, `a ${fo.status.replace("_", " ")} fulfilment order cannot be scheduled`, { field: "id", code: "INVALID" });
  await tx.update(fulfillmentOrders).set({ fulfillAt: input.fulfillAt, updatedAt: now, version: sql`${fulfillmentOrders.version} + 1` }).where(and(eq(fulfillmentOrders.orgId, orgId), eq(fulfillmentOrders.id, fo.id)));
  await syncFulfillmentOrders(tx, order, now);
  const s = await readSnapshot(tx, order);
  const after = s.fos.find((f) => f.id === fo.id)!;
  await queueEvent(tx, orgId, "fulfillment_orders/rescheduled", await fulfillmentOrderPayload(tx, s, after));
  return { fo: after, snapshot: s };
}
