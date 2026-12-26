export const shipmentFields = {
  QueryRoot: ["fulfillmentOrders"],
  Mutation: [
    "fulfillmentOrderMove", "fulfillmentOrderReschedule", "fulfillmentTrackingInfoUpdate",
    "fulfillmentCancel", "fulfillmentEventCreate",
  ],
  Fulfillment: ["events"],
  FulfillmentOrder: ["fulfillAt"],
} as const;

export const shipmentInputs: Record<string, readonly string[]> = {
  FulfillmentEventInput: [
    "fulfillmentId", "status", "message", "happenedAt", "estimatedDeliveryAt", "address1",
    "city", "province", "country", "zip", "latitude", "longitude",
  ],
  FulfillmentTrackingInput: ["company", "number", "url", "numbers", "urls"],
};
