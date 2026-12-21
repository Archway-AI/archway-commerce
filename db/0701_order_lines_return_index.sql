-- migrate: no-transaction
-- Lane RET, step 2 of 4 (VRET MED 6): the index on cm__order_lines for lines an exchange added. cm__order_lines is a large, busy table, so the index
-- is built CONCURRENTLY (no write lock), which cannot run in a transaction: the runner runs this file a statement at a time (src/db/migration-sql.ts).
-- If a build is interrupted it leaves an INVALID index, which the next run drops (only an invalid one) and builds again; a valid index is left as it is,
-- so running the file again on a migrated database changes nothing. lock_timeout is set for the session (no transaction here) and reset at the end.
SET lock_timeout = '5s';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.cm__order_lines_return_ix') AND NOT indisvalid) THEN
    DROP INDEX base.cm__order_lines_return_ix;
  END IF;
END $$;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__order_lines_return_ix ON base.cm__order_lines (org_id, added_by_return_id) WHERE added_by_return_id IS NOT NULL;
RESET lock_timeout;
