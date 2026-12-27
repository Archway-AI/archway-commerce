import { randomUUIDv7 } from "node:crypto";
import { adminGid, derivedLegacyId } from "../admin-graphql/gids.ts";
import type { Tx } from "../db/client.ts";
import { outbox } from "../db/schema.ts";
import type { Delivery } from "../returns/delivery.ts";
import type { OrderRow } from "../returns/store.ts";

function deliveryPayload(delivery: Delivery, order: OrderRow, notifyCustomer: boolean, returnLegacyId: bigint) {
  return {
    id: Number(derivedLegacyId(delivery.id)),
    admin_graphql_api_id: adminGid("ReverseDelivery", delivery.id),
    return: { id: Number(returnLegacyId), admin_graphql_api_id: adminGid("Return", returnLegacyId) },
    order_id: order.id,
    return_id: delivery.returnId,
    delivery_id: delivery.id,
    delivery_version: delivery.version,
    notify_customer: notifyCustomer,
    shipping_deliverable: {
      tracking: delivery.tracking && {
        carrier_name: delivery.tracking.carrierName,
        tracking_number: delivery.tracking.number,
        tracking_url: delivery.tracking.url,
      },
      label: delivery.label && { public_file_url: delivery.label.fileUrl, created_at: delivery.label.createdAt },
    },
  };
}

export type ReverseDeliveryPayload = ReturnType<typeof deliveryPayload>;

/** Record one immutable attachment per write, shared by webhook delivery and customer notification. */
export async function queueReverseDelivery(
  tx: Tx, orgId: string, delivery: Delivery, order: OrderRow, notifyCustomer: boolean, returnLegacyId: bigint,
) {
  const payload = deliveryPayload(delivery, order, notifyCustomer, returnLegacyId);
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "reverse_deliveries/attach_deliverable", payload });
}
