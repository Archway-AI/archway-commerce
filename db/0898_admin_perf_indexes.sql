-- migrate: no-transaction
-- migrate: deploy=expand
-- Admin list, summary, reports, and abandoned-checkout scale indexes.
-- Every index is built CONCURRENTLY with a bounded lock_timeout; no table rewrites or locks.
-- Clear any INVALID indexes left by interrupted concurrent builds before retrying (see db/0832).
-- Note on cm__checkouts: intentionally partial (status <> 'completed' OR close_requested_at IS NOT NULL)
-- so it never competes with cm__checkouts_pkey (org_id, id) under cold-org MCV skew (see db/0881).
SET lock_timeout = '10s';

DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_org_created_number_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_open_unfulfilled_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_org_lower_email_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__refunds_org_created_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__events_org_occurred_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__carts_org_non_completed_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__checkouts_org_abandoned_candidate_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__gov_requests_checkout_recover_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_events_stripe_recover_ix;

-- Orders list default sort (ORDER BY created_at DESC, number DESC) and date-windowed /orders/summary.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_org_created_number_ix
  ON base.cm__orders (org_id, created_at DESC, number DESC);

-- Admin sidebar open-unfulfilled badge (GET /orders/summary?fields=open_unfulfilled): index-only scan.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_open_unfulfilled_ix
  ON base.cm__orders (org_id)
  WHERE status = 'open' AND fulfillment_status = 'unfulfilled';

-- Case-insensitive email lookup shared by /orders?email=..., abandoned-checkout matching, and abandoned/queue.
-- Kept unconditional (no WHERE email IS NOT NULL) because Postgres predicate_implied_by cannot infer
-- email IS NOT NULL from lower(email) = $2 alone.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_org_lower_email_ix
  ON base.cm__orders (org_id, lower(email), created_at DESC);

-- Date-windowed succeeded refund scans in reports, tax liability, and briefing metrics.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__refunds_org_created_ix
  ON base.cm__refunds (org_id, created_at DESC)
  WHERE status = 'succeeded';

-- Date-windowed traffic / session / funnel event scans without a leading event name filter.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__events_org_occurred_ix
  ON base.cm__events (org_id, occurred_at);

-- Tiny partial candidate-discovery indexes for GET /abandoned-checkouts.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__carts_org_non_completed_ix
  ON base.cm__carts (org_id, id)
  WHERE status <> 'completed';

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__checkouts_org_abandoned_candidate_ix
  ON base.cm__checkouts (org_id, cart_id)
  WHERE status <> 'completed' OR close_requested_at IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__gov_requests_checkout_recover_ix
  ON base.cm__gov_requests (org_id, (params ->> 'ref'))
  WHERE action = 'cm.checkout.recover';

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_events_stripe_recover_ix
  ON base.cm__provider_events (org_id, event_id)
  WHERE provider = 'stripe' AND left(event_id, 12) = 'evt_recover_';

RESET lock_timeout;
