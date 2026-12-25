-- migrate: no-transaction
-- migrate: deploy=expand
-- 0880 (SCALE-SERVEREVENTS1): narrow partial indexes for local server-side purchase recording.
--
-- Previously, dispatchServerEvents scanned every orders/paid row in cm__outbox within 7 days and ran a
-- NOT EXISTS anti-join against cm__events (causing Parallel Seq Scan on cm__outbox + Seq Scan on
-- cm__events at 500-1,000 VUs). Each index below holds only unrecorded, non-imported orders/paid rows;
-- rows leave both indexes immediately once server_purchase_recorded_at is stamped.
SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS base.cm__outbox_server_purchase_pending_ix;
RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_server_purchase_pending_ix
  ON base.cm__outbox (org_id, created_at, id)
  WHERE topic = 'orders/paid'
    AND server_purchase_recorded_at IS NULL
    AND COALESCE(payload ->> 'imported', '') <> 'true';

SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS base.cm__outbox_server_purchase_pending_all_ix;
RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_server_purchase_pending_all_ix
  ON base.cm__outbox (created_at, id)
  WHERE topic = 'orders/paid'
    AND server_purchase_recorded_at IS NULL
    AND COALESCE(payload ->> 'imported', '') <> 'true';
