-- migrate: no-transaction
-- 0592 (MQ7B4, MQ7B6): the index that finds a customer's outbox events (0585's function, as 0590 left it), built without blocking writes to cm__outbox.
-- CREATE INDEX CONCURRENTLY cannot run in a transaction, so the runner applies this file a statement at a time, outside one (src/db/migration-sql.ts).
-- The file is not atomic and starts again from its first statement, so each statement is safe to repeat. A build that stopped part way (a cancel, a
-- lock_timeout while it waited for an open transaction, a crash) leaves an INVALID index of this name, and CREATE INDEX IF NOT EXISTS would then skip it for good
-- and leave the timeline reading cm__outbox without it. So a half-built index is dropped first (as 0510 does for its own), the build waits for older
-- transactions with no lock_timeout, and a valid index with this name is left alone. Edited in place: 0592 is not on m1/v1.
SET lock_timeout = '5s';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'base' AND c.relname = 'cm__outbox_customer_timeline_ix' AND (NOT i.indisvalid OR NOT i.indisready)) THEN
    DROP INDEX base.cm__outbox_customer_timeline_ix;
  END IF;
END $$;
RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__outbox_customer_timeline_ix
  ON base.cm__outbox (org_id, base.cm_timeline_customer_id(topic, payload), created_at, id)
  WHERE base.cm_timeline_customer_id(topic, payload) IS NOT NULL;
