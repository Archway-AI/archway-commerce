-- migrate: no-transaction
-- 0541 (lane RECON1, fix round RECON2): the Payments check reads the orders changed in its window by (org_id, updated_at). Built concurrently, so order writes
-- are not blocked while it builds. Replay-safe: an interrupted build leaves an INVALID index, which is dropped and built again; a finished one is left alone.
SET lock_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'cm__orders_updated_ix' AND c.relnamespace = 'base'::regnamespace AND NOT i.indisvalid) THEN
    DROP INDEX base.cm__orders_updated_ix;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_updated_ix ON base.cm__orders (org_id, updated_at);
