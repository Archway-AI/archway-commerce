/**
 * Group customer notifications by purpose. Each row names its template handle (src/notifications/catalogue.ts) and the email topic that sends it:
 * one of DISPATCHED_TOPICS in src/email/topics.ts, or null for a template that can be edited, previewed and test-sent but is not sent automatically
 * yet. Tests check the mapping even though the page hides the topic.
 */
export type CustomerNotification = { name: string; when: string; handle: string; topic: string | null };

export const CUSTOMER_NOTIFICATION_GROUPS: readonly { title: string; rows: readonly CustomerNotification[] }[] = [
  { title: "Order processing", rows: [
    { name: "Order confirmation", when: "Sent to the customer when an order is placed", handle: "order_confirmation", topic: "orders/create" },
    { name: "Draft order invoice", when: "Sent to the customer when you invoice a draft order", handle: "draft_order_invoice", topic: "draft_orders/update" },
    { name: "Shipping confirmation", when: "Sent to the customer when items are fulfilled and shipped", handle: "shipping_confirmation", topic: "fulfillments/create" },
    { name: "Order invoice", when: "Sent to the customer when an order has a balance left to pay", handle: "order_invoice", topic: "orders/edited" },
    { name: "Order status link", when: "For a requested link to the order status page", handle: "order_link", topic: "orders/link_sent" },
  ] },
  { title: "Order exceptions", rows: [
    { name: "Order edited", when: "Sent to the customer when you change an order and choose to tell them", handle: "order_edited", topic: "orders/edited" },
    { name: "Order canceled", when: "Sent to the customer when an order is canceled", handle: "order_cancelled", topic: "orders/cancelled" },
    { name: "Order refund", when: "Sent to the customer when an order is refunded", handle: "order_refund", topic: "refunds/create" },
  ] },
  { title: "Payments", rows: [
    { name: "Payment error", when: "Sent to the customer when a payment is declined and their checkout stays open", handle: "payment_error", topic: "checkouts/payment_failed" },
    { name: "Payment receipt", when: "Sent to the customer when a payment is recorded on their order", handle: "order_payment_receipt", topic: "orders/paid" },
    { name: "Pending payment succeeded", when: "Sent to the customer when a slow payment, such as a bank transfer, clears", handle: "pending_payment_success", topic: "orders/paid" },
    { name: "Pending payment failed", when: "Sent to the customer when a slow payment, such as a bank transfer, does not clear", handle: "pending_payment_error", topic: "orders/cancelled" },
    { name: "Payment reminder", when: "For a reminder about an outstanding balance", handle: "payment_reminder", topic: "orders/payment_reminder" },
  ] },
  { title: "Shipping updated", rows: [
    { name: "Shipping update", when: "Sent to the customer when the tracking details of a shipment change", handle: "shipping_update", topic: "fulfillments/update" },
    { name: "Out for delivery", when: "For shipments marked out for delivery", handle: "out_for_delivery", topic: "fulfillments/update" },
    { name: "Delivered", when: "Sent to the customer when a carrier delivers their shipment", handle: "delivered", topic: "fulfillments/update" },
  ] },
  { title: "Local pickup", rows: [
    { name: "Ready for pickup", when: "Sent to the customer when their pickup order is ready to collect", handle: "local_pickup_ready", topic: "fulfillments/update" },
    { name: "Picked up", when: "Sent to the customer when their pickup order is marked as collected", handle: "local_pickup_picked_up", topic: "fulfillments/update" },
  ] },
  { title: "Local delivery", rows: [
    { name: "Out for local delivery", when: "Sent to the customer when your driver sets out with their order", handle: "local_delivery_out_for_delivery", topic: "fulfillments/update" },
    { name: "Local delivery delivered", when: "Sent to the customer when your driver drops off their order", handle: "local_delivery_delivered", topic: "fulfillments/update" },
    { name: "Local delivery missed", when: "Sent to the customer when your driver could not complete the delivery", handle: "local_delivery_missed", topic: "fulfillments/update" },
  ] },
  { title: "Returns and cancellations", rows: [
    { name: "Return received", when: "Sent to the customer when you receive their returned items", handle: "return_received", topic: "returns/receive" },
    { name: "Return request confirmation", when: "Sent to the customer when they ask to return items", handle: "return_request_confirmation", topic: "returns/request" },
    { name: "Return approved", when: "Sent to the customer when you approve their return", handle: "return_approved", topic: "returns/approve" },
    { name: "Return declined", when: "Sent to the customer when you decline their return", handle: "return_declined", topic: "returns/decline" },
    { name: "Return label", when: "Sent to the customer with the shipping label for their return", handle: "return_label_created", topic: "shipping_labels/return_purchased" },
    { name: "Exchange created", when: "Sent to the customer when you create an exchange for their order", handle: "exchange_created", topic: "returns/approve" },
  ] },
  { title: "Gift cards and store credit", rows: [
    { name: "New gift card", when: "Sent to the recipient when a gift card is issued to them", handle: "gift_card_created", topic: "gift_cards/create" },
    { name: "Gift card receipt", when: "For the buyer of an active gift card", handle: "gift_card_receipt", topic: "gift_cards/receipt" },
    { name: "Store credit issued", when: "Sent to the customer when store credit is added to their account", handle: "store_credit_issued", topic: "store_credit/credit" },
  ] },
  { title: "Back in stock", rows: [
    { name: "Back in stock", when: "Sent to a shopper on a product's waitlist when the product is available again", handle: "back_in_stock", topic: "back_in_stock/notify" },
  ] },
  { title: "Customer accounts", rows: [
    { name: "Customer account invite", when: "Sent to the customer when you invite them to create an account", handle: "customer_account_invite", topic: "customer_invites/create" },
    { name: "Customer account welcome", when: "Sent to the customer when their account is activated", handle: "customer_account_welcome", topic: "customers/enable" },
    { name: "Customer password reset", when: "Accounts use passwordless sign-in with a one-time code (OTP)", handle: "customer_password_reset", topic: null },
    { name: "Email change confirmation", when: "For confirmation at the new email address", handle: "customer_email_change_confirmation", topic: "customers/email_changed" },
    { name: "Marketing confirmation", when: "For confirmation of a marketing subscription", handle: "customer_marketing_confirmation", topic: "customers/marketing_confirmed" },
    { name: "Contact customer", when: "For a message from your staff to a customer", handle: "contact_customer", topic: "customers/contacted" },
  ] },
  { title: "Saved payment methods", rows: [
    { name: "Add a payment method", when: "Sent to ask a customer to save a payment method", handle: "customer_payment_method_add_request", topic: null },
    { name: "Update a payment method", when: "For a request to update a saved payment method", handle: "customer_payment_method_update_request", topic: "customer_payment_methods/update_requested" },
    { name: "Restore a payment method", when: "Sent to ask a customer to save a removed payment method again", handle: "customer_payment_method_restore_request", topic: null },
  ] },
  { title: "Abandoned checkouts", rows: [
    { name: "Abandoned checkout", when: "Sent to the customer when they leave a checkout without paying", handle: "abandoned_checkout", topic: "checkouts/abandoned" },
  ] },
];
