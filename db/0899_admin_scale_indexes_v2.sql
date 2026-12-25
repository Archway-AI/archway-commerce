-- migrate: no-transaction
-- migrate: deploy=expand
-- Wave 2 Admin scale indexes: eliminates full-table scans on Home native-order check,
-- Orders status/fulfillment/financial tabs, Order detail child tables (fulfillment_lines,
-- refund_lines, return_lines, order_gift_cards), report/metrics date windows, pending
-- approvals badge, subscribed customer scans, and list default sorts.
-- Every index is built CONCURRENTLY with a bounded lock_timeout; retry-safe via DROP IF EXISTS.
SET lock_timeout = '10s';

DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_native_created_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_unfulfilled_created_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_unpaid_created_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_status_created_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__fulfillment_lines_org_order_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__refund_lines_org_order_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__return_lines_org_order_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__order_gift_cards_org_order_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__order_edits_paid_at_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__payment_transactions_manual_created_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__webhook_deliveries_failed_created_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__gov_requests_pending_exp_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__customers_marketing_active_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__products_org_created_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__collections_org_updated_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__discount_codes_org_sort_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__gift_cards_org_created_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__returns_org_requested_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__draft_orders_org_created_num_ix;

-- Home setup-guide check (GET /orders?limit=1&imported=false): 0 bytes on pure-imported stores.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_native_created_ix
  ON base.cm__orders (org_id, created_at DESC, number DESC)
  WHERE source IS NULL;

-- Orders list tabs: Unfulfilled, Unpaid, Open/Archived/Cancelled.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_unfulfilled_created_ix
  ON base.cm__orders (org_id, fulfillment_status, created_at DESC, number DESC)
  WHERE fulfillment_status <> 'fulfilled';

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_unpaid_created_ix
  ON base.cm__orders (org_id, financial_status, created_at DESC, number DESC)
  WHERE financial_status <> 'paid';

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_status_created_ix
  ON base.cm__orders (org_id, status, created_at DESC, number DESC);

-- Order detail & lineStates child-table lookups by (org_id, order_id).
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__fulfillment_lines_org_order_ix
  ON base.cm__fulfillment_lines (org_id, order_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__refund_lines_org_order_ix
  ON base.cm__refund_lines (org_id, order_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__return_lines_org_order_ix
  ON base.cm__return_lines (org_id, order_id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__order_gift_cards_org_order_ix
  ON base.cm__order_gift_cards (org_id, order_id);

-- Reports & briefing metrics date-windowed scans.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__order_edits_paid_at_ix
  ON base.cm__order_edits (org_id, paid_at)
  WHERE paid_minor > 0 AND paid_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__payment_transactions_manual_created_ix
  ON base.cm__payment_transactions (org_id, created_at)
  WHERE kind = 'manual' AND status = 'succeeded';

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__webhook_deliveries_failed_created_ix
  ON base.cm__webhook_deliveries (org_id, created_at)
  WHERE delivered_at IS NULL AND last_error IS NOT NULL;

-- Pending approvals sidebar badge count & expiry check.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__gov_requests_pending_exp_ix
  ON base.cm__gov_requests (org_id, expires_at)
  WHERE status = 'pending';

-- Marketing subscribed customers filter & count.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__customers_marketing_active_ix
  ON base.cm__customers (org_id, id)
  WHERE accepts_marketing AND redacted_at IS NULL;

-- Default list sorts across Catalog, Discounts, Gift Cards, Returns, and Drafts.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__products_org_created_ix
  ON base.cm__products (org_id, created_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__collections_org_updated_ix
  ON base.cm__collections (org_id, updated_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__discount_codes_org_sort_ix
  ON base.cm__discount_codes (org_id, method, code, id);

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__gift_cards_org_created_ix
  ON base.cm__gift_cards (org_id, created_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__returns_org_requested_ix
  ON base.cm__returns (org_id, requested_at DESC, id DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__draft_orders_org_created_num_ix
  ON base.cm__draft_orders (org_id, created_at DESC, number DESC);

RESET lock_timeout;
