-- migrate: no-transaction
-- migrate: deploy=expand
-- Match the worker's claim predicate for delivery instructions. Refresh each
-- partial index separately as in db/0892, including on interrupted upgrades.
SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS base.cm__outbox_email_org_claim_ix;
RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_email_org_claim_ix ON base.cm__outbox (org_id, next_attempt_at, created_at, id)
  WHERE delivered_at IS NULL AND attempts < 12
    AND topic IN ('orders/create', 'orders/edited', 'refunds/create', 'fulfillments/create', 'fulfillments/update', 'checkouts/abandoned', 'disputes/create', 'orders/cancelled', 'returns/receive', 'gift_cards/create', 'draft_orders/update', 'staff_notifications/new_order', 'customer_invites/create', 'staff_notifications/webhook_removed', 'customers/enable', 'returns/request', 'returns/approve', 'returns/decline', 'inventory_levels/low_stock', 'store_credit/credit', 'draft_orders/create', 'orders/paid', 'shipping_labels/return_purchased', 'back_in_stock/notify', 'reverse_deliveries/attach_deliverable')
    AND COALESCE(payload ->> 'imported', '') <> 'true'
    and (topic <> 'orders/paid' or payload ->> 'separate_payment' = 'true' or payload ->> 'async_payment' = 'true');

SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS base.cm__outbox_email_claim_ix;
RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_email_claim_ix ON base.cm__outbox (next_attempt_at, created_at, id)
  WHERE delivered_at IS NULL AND attempts < 12
    AND topic IN ('orders/create', 'orders/edited', 'refunds/create', 'fulfillments/create', 'fulfillments/update', 'checkouts/abandoned', 'disputes/create', 'orders/cancelled', 'returns/receive', 'gift_cards/create', 'draft_orders/update', 'staff_notifications/new_order', 'customer_invites/create', 'staff_notifications/webhook_removed', 'customers/enable', 'returns/request', 'returns/approve', 'returns/decline', 'inventory_levels/low_stock', 'store_credit/credit', 'draft_orders/create', 'orders/paid', 'shipping_labels/return_purchased', 'back_in_stock/notify', 'reverse_deliveries/attach_deliverable')
    AND COALESCE(payload ->> 'imported', '') <> 'true'
    and (topic <> 'orders/paid' or payload ->> 'separate_payment' = 'true' or payload ->> 'async_payment' = 'true');
