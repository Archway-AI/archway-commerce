import { and, eq, sql } from "drizzle-orm";
import type { Queryable } from "../db/client.ts";
import { orderLines, returnDispositions, returnLines, reverseDeliveries, reverseDeliveryLines } from "../db/schema.ts";

// Every inspection consumes a return unit. It also releases a packed unit
// only when the disposition explicitly identifies that delivery line.
export async function outstandingPackages(db: Queryable, orgId: string, orderId: string, deliveryId?: string) {
  const pending = sql<number>`(${reverseDeliveryLines.quantity} - coalesce(sum(${returnDispositions.quantity}), 0))::int`;
  const endOffset = sql<number>`(${reverseDeliveryLines.unitOffset} + ${reverseDeliveryLines.quantity})`;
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
      eq(returnDispositions.returnLineItemId, returnLines.id), eq(returnDispositions.deliveryLineId, reverseDeliveryLines.id)))
    .where(and(eq(returnLines.orgId, orgId), eq(returnLines.orderId, orderId),
      deliveryId ? eq(reverseDeliveryLines.deliveryId, deliveryId) : undefined))
    .groupBy(orderLines.productTitle, returnLines.orgId, returnLines.id, reverseDeliveryLines.orgId, reverseDeliveryLines.id)
    .having(sql`${pending} > 0`)
    .orderBy(reverseDeliveryLines.unitOffset, reverseDeliveryLines.position);
}
