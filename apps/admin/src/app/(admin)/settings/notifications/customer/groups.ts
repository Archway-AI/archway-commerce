/**
 * Group customer notifications by purpose. Each row maps to an email topic in EMAIL_TOPICS
 * in src/email/deliver.ts. Tests check the mapping even though the page hides the topic.
 */
export type CustomerNotification = { name: string; when: string; topic: string };

export const CUSTOMER_NOTIFICATION_GROUPS: readonly { title: string; rows: readonly CustomerNotification[] }[] = [
  { title: "Order processing", rows: [
    { name: "Order confirmation", when: "Sent to the customer when an order is placed", topic: "orders/create" },
    { name: "Draft order invoice", when: "Sent to the customer when you invoice a draft order", topic: "draft_orders/update" },
    { name: "Shipping confirmation", when: "Sent to the customer when items are fulfilled and shipped", topic: "fulfillments/create" },
  ] },
  { title: "Order exceptions", rows: [
    { name: "Order edited", when: "Sent to the customer when you change an order and choose to tell them", topic: "orders/edited" },
    { name: "Order canceled", when: "Sent to the customer when an order is canceled", topic: "orders/cancelled" },
    { name: "Order refund", when: "Sent to the customer when an order is refunded", topic: "refunds/create" },
  ] },
  { title: "Shipping updated", rows: [
    { name: "Shipping update", when: "Sent to the customer when the tracking details of a shipment change", topic: "fulfillments/update" },
  ] },
  { title: "Returns and cancellations", rows: [
    { name: "Return received", when: "Sent to the customer when you receive their returned items", topic: "returns/receive" },
  ] },
  { title: "Gift cards", rows: [
    { name: "New gift card", when: "Sent to the recipient when a gift card is issued to them", topic: "gift_cards/create" },
  ] },
  { title: "Abandoned checkouts", rows: [
    { name: "Abandoned checkout", when: "Sent to the customer when they leave a checkout without paying", topic: "checkouts/abandoned" },
  ] },
];
