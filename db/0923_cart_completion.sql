-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';
-- Editing a cart invalidates its buyer's free payment selection. Only a
-- successful submission stores the digest of its receipt capability.
ALTER TABLE base.cm__carts
  ADD COLUMN IF NOT EXISTS free_payment_version integer,
  ADD COLUMN IF NOT EXISTS completion_attempt_sha256 text;

-- Recover a build interrupted after the ALTER committed.
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_index WHERE indexrelid = to_regclass('base.cm__carts_completion_attempt') AND NOT (indisvalid AND indisready)) THEN
    ALTER INDEX base.cm__carts_completion_attempt RENAME TO cm__carts_completion_attempt_invalid;
  END IF;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__carts_completion_attempt_invalid;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__carts_completion_attempt
  ON base.cm__carts (org_id, completion_attempt_sha256)
  WHERE completion_attempt_sha256 IS NOT NULL;
RESET lock_timeout;
