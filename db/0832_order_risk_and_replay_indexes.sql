-- migrate: no-transaction
-- Clear any INVALID indexes left by interrupted concurrent builds before retrying.
SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_org_email_placed_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_org_customer_placed_ix;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_events_org_unprocessed_ix;
RESET lock_timeout;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_org_email_placed_ix
  ON base.cm__orders (org_id, email, placed_at DESC) WHERE email IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_org_customer_placed_ix
  ON base.cm__orders (org_id, customer_id, placed_at DESC) WHERE customer_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_events_org_unprocessed_ix
  ON base.cm__provider_events (org_id, provider, received_at) WHERE processed_at IS NULL;
