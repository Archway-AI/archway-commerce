-- migrate: no-transaction
-- migrate: deploy=expand
-- Hot-path read and anti-join indexes discovered via PG18 pg_stat_statements at 500-1,000 VUs:
--   1. cm__checkouts_cart_ix: eliminates full Seq Scan in prior_cart_payment on order placement.
--   2. cm__inventory_adjustments_ref_ix: eliminates full Seq Scan in order_committed_by_location.
--   3. cm__return_exchange_lines_order_ix: covers order_id lookups in order_committed_by_location.
--   4. cm__subscription_contracts_stripe_customer_ix: eliminates full Seq Scan in payment-methods lookup.
--   5. cm__customers_redacted_ix: covers redacted-customer anti-join in serverevents/dispatch.
--   6. cm__order_discounts_order_ix: covers order-discount lookup per order placement/rendering.
SET lock_timeout = '10s';

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__checkouts_cart_ix
  ON base.cm__checkouts (org_id, cart_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__inventory_adjustments_ref_ix
  ON base.cm__inventory_adjustments (org_id, ref_type, ref_id)
  WHERE committed_delta <> 0 AND ref_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__return_exchange_lines_order_ix
  ON base.cm__return_exchange_lines (org_id, order_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__subscription_contracts_stripe_customer_ix
  ON base.cm__subscription_contracts (org_id, stripe_customer_id, legacy_id)
  WHERE billing_engine = 'stripe_billing' AND stripe_customer_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__customers_redacted_ix
  ON base.cm__customers (org_id, id)
  WHERE redacted_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__order_discounts_order_ix
  ON base.cm__order_discounts (org_id, order_id);

RESET lock_timeout;
