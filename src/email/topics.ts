// EMAIL_TOPICS matches the partial indexes in db/0930. Failure notices have a separate scheduled claim.
export const EMAIL_TOPICS = ["orders/create", "orders/edited", "refunds/create", "fulfillments/create", "fulfillments/update", "checkouts/abandoned", "disputes/create", "orders/cancelled", "returns/receive", "gift_cards/create", "draft_orders/update", "staff_notifications/new_order", "customer_invites/create", "staff_notifications/webhook_removed", "customers/enable", "returns/request", "returns/approve", "returns/decline", "inventory_levels/low_stock", "store_credit/credit", "draft_orders/create", "orders/paid", "shipping_labels/return_purchased", "back_in_stock/notify", "reverse_deliveries/attach_deliverable"] as const;
/**
 * Notifications a person or a customer action asks for one at a time (a status link, a reminder, a message to a customer). Low volume, so they
 * are not in the indexed email claim above (db/0867 stays as it is): deliverEmails claims them on the (org_id, topic, created_at) index, with retries.
 */
export const TRIGGERED_TOPICS = [
  "orders/link_sent", "orders/payment_reminder", "gift_cards/receipt", "customers/contacted", "customers/email_changed", "customers/marketing_confirmed",
  "customer_payment_methods/update_requested",
] as const;
export const DISPATCHED_TOPICS = [...EMAIL_TOPICS, "checkouts/payment_failed", ...TRIGGERED_TOPICS] as const;
