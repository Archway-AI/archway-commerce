-- migrate: no-transaction
-- migrate: deploy=expand
-- Manual invoices never enter the deferred card collection queue.
SET lock_timeout = '5s';
ALTER TABLE base.cm__orders ADD COLUMN IF NOT EXISTS manual_payment_terms jsonb;

-- Replace only an interrupted index build on retry.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.cm__orders_manual_terms_ix') AND NOT (indisvalid AND indisready)) THEN
    ALTER INDEX base.cm__orders_manual_terms_ix RENAME TO cm__orders_manual_terms_ix_invalid;
  END IF;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_manual_terms_ix_invalid;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_manual_terms_ix
  ON base.cm__orders (org_id, (manual_payment_terms->>'id'))
  WHERE manual_payment_terms IS NOT NULL;
RESET lock_timeout;
