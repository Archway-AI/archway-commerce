import { and, eq, isNull, sql } from "drizzle-orm";
import { lineStatesWithReturns } from "../orders/state.ts";
import type { Queryable } from "../db/client.ts";
import { orderLines, returnDispositions, returnLines, reverseDeliveries, reverseDeliveryLines } from "../db/schema.ts";

// An inspection releases a packed unit when it identifies that delivery line.
// A later decision about the same unit cannot release another package slot.
export async function outstandingPackages(db: Queryable, orgId: string, orderId: string, deliveryId?: string) {
  // A missing unit can be removed after packing. Keep the shipment record,
  // but reserve only its intersection with the remaining return units.
  const endOffset = sql<number>`least(${returnLines.quantity}, ${reverseDeliveryLines.unitOffset} + ${reverseDeliveryLines.quantity})`;
  const pending = sql<number>`(${endOffset} - ${reverseDeliveryLines.unitOffset} - coalesce(sum(${returnDispositions.quantity}), 0))::int`;
  // Processing a receipt stops shipping instructions before stock inspection.
  // The units stay reserved until their disposition is known.
  const shippable = sql<number>`greatest(0, least(${pending}, ${endOffset} - ${returnLines.receivedQuantity}))`;
  return db.select({
    id: reverseDeliveryLines.id, unitOffset: reverseDeliveryLines.unitOffset, endOffset, shippable,
    title: orderLines.productTitle,
    orderLineId: returnLines.orderLineId, returnLineItemId: returnLines.id, quantity: pending,
  }).from(returnLines)
    .innerJoin(orderLines, and(eq(orderLines.orgId, returnLines.orgId), eq(orderLines.id, returnLines.orderLineId)))
    .innerJoin(reverseDeliveries, and(eq(reverseDeliveries.orgId, returnLines.orgId), eq(reverseDeliveries.returnId, returnLines.returnId)))
    .innerJoin(reverseDeliveryLines, and(eq(reverseDeliveryLines.orgId, reverseDeliveries.orgId),
      eq(reverseDeliveryLines.deliveryId, reverseDeliveries.id), eq(reverseDeliveryLines.returnLineItemId, returnLines.id)))
    .leftJoin(returnDispositions, and(eq(returnDispositions.orgId, returnLines.orgId),
      eq(returnDispositions.returnLineItemId, returnLines.id), eq(returnDispositions.deliveryLineId, reverseDeliveryLines.id),
      isNull(returnDispositions.resolvesDispositionId)))
    .where(and(eq(returnLines.orgId, orgId), eq(returnLines.orderId, orderId),
      deliveryId ? eq(reverseDeliveryLines.deliveryId, deliveryId) : undefined))
    .groupBy(orderLines.productTitle, returnLines.orgId, returnLines.id, reverseDeliveryLines.orgId, reverseDeliveryLines.id)
    .having(sql`${pending} > 0`)
    .orderBy(reverseDeliveryLines.unitOffset, reverseDeliveryLines.position);
}

// A return line is a FIFO sequence. Receipts, package slots and inspections
// can overlap. A unit before an outstanding parcel must stay reserved too,
// otherwise a direct refund could make the parcel impossible to inspect.
export async function returnCapacity(db: Queryable, orgId: string, orderId: string) {
  const { states, disposed } = await lineStatesWithReturns(db, orgId, orderId);
  const packed = disposed.length ? await outstandingPackages(db, orgId, orderId) : [];
  const offsets = new Map(disposed.map(line => [line.id, Math.max(line.received, line.quantity)]));
  for (const item of packed) {
    const id = item.returnLineItemId;
    offsets.set(id, Math.max(offsets.get(id)!, item.endOffset));
  }

  // lineStates already subtracted inspections. Only subtract the uninspected
  // prefix from the order-wide capacity. Its own return can still inspect it.
  const free = new Map(states.map(state => [state.line.id, state.returnable]));
  const unshipped = new Map(states.map(state => [state.line.id, state.remaining]));
  const reserved = new Map<string, number>();
  const nativeReserved = new Map<string, number>();
  for (const line of disposed) {
    let pending = offsets.get(line.id)! - line.quantity;
    // A native return can be received before shipping. Charge those units
    // to unshipped stock first so they cannot strand a shipment's parcel.
    if (!line.fulfillmentId) {
      const remaining = unshipped.get(line.orderLineId) ?? 0;
      const early = Math.min(remaining, pending);
      unshipped.set(line.orderLineId, remaining - early);
      pending -= early;
      nativeReserved.set(line.orderLineId, (nativeReserved.get(line.orderLineId) ?? 0) + pending);
      continue;
    }
    reserved.set(line.id, pending);
    free.set(line.orderLineId, (free.get(line.orderLineId) ?? 0) - pending);
  }
  // A native receipt can document an arrival already restocked by a direct
  // refund. No shipment identifies which native receipt it was. Pool them
  // after protecting shipment-specific reservations, independent of row order.
  for (const [id, pending] of nativeReserved) {
    const available = Math.max(0, free.get(id) ?? 0);
    const held = Math.min(available, pending);
    nativeReserved.set(id, held);
    free.set(id, available - held);
  }
  return { states, packed, offsets, free, reserved, nativeReserved, unshipped };
}
