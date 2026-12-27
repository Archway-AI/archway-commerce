import { randomUUIDv7 } from "node:crypto";
import { adminGid, derivedLegacyId } from "../admin-graphql/gids.ts";
import type { Tx } from "../db/client.ts";
import { outbox } from "../db/schema.ts";
import type { Disposition } from "../returns/reverse.ts";

function dispositionPayload(reverseFulfillmentOrderId: string, dispositions: readonly Disposition[]) {
  return {
    id: Number(derivedLegacyId(reverseFulfillmentOrderId)),
    admin_graphql_api_id: adminGid("ReverseFulfillmentOrder", reverseFulfillmentOrderId),
    dispositions: dispositions.map(d => ({
      reverse_fulfillment_order_line_item_id: d.returnLineItemId,
      reverse_delivery_line_item_id: d.deliveryLineId,
      location_id: d.locationId,
      type: d.dispositionType.toLowerCase(),
      quantity: d.quantity,
    })),
  };
}

export type ReverseDispositionPayload = ReturnType<typeof dispositionPayload>;

/** Keep only this operation's dispositions. Later partial receipts must never appear in its delivery or retry. */
export async function queueReverseDisposition(tx: Tx, orgId: string, reverseFulfillmentOrderId: string, dispositions: readonly Disposition[]) {
  const payload = dispositionPayload(reverseFulfillmentOrderId, dispositions);
  await tx.insert(outbox).values({ orgId, id: randomUUIDv7(), topic: "reverse_fulfillment_orders/dispose", payload });
}
