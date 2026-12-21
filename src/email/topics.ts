// EMAIL_TOPICS matches the partial indexes in db/0809. Failure notices have a separate scheduled claim.
export const EMAIL_TOPICS = ["orders/create", "orders/edited", "refunds/create", "fulfillments/create", "fulfillments/update", "checkouts/abandoned", "disputes/create", "orders/cancelled", "returns/receive", "gift_cards/create", "draft_orders/update", "staff_notifications/new_order", "customer_invites/create", "staff_notifications/webhook_removed"] as const;
export const DISPATCHED_TOPICS = [...EMAIL_TOPICS, "checkouts/payment_failed"] as const;
