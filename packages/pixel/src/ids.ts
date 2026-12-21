// Event ids. Most are random. The ones a browser and the server both report about the same real-world fact are derived from that fact, so the
// two reports carry the same event_id and the receiving platform (and cm__events metrics) count it once.

/** The browser's checkout_completed and the server's purchase for an order: the order's number (its legacy id, as a string). */
export const purchaseEventId = (orderId: string | number | bigint) => {
  if (orderId === "") throw new RangeError("a purchase event id needs an order id");
  return `purchase_${orderId}`;
};
export const refundEventId = (orderId: string | number | bigint, refundId: string) => `refund_${orderId}_${refundId}`;
export const fulfillmentEventId = (fulfillmentId: string | number | bigint) => `fulfillment_${fulfillmentId}`;

/** A random event id (a UUID v4). */
export const newEventId = (): string => globalThis.crypto.randomUUID();
