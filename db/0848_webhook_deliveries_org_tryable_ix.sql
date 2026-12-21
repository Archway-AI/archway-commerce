-- migrate: no-transaction
SET lock_timeout = '10s';

-- IF NOT EXISTS checks only the name. Keep a matching index and repair an interrupted build.
DO $$
DECLARE
  canonical regclass := to_regclass('base.cm__webhook_deliveries_org_tryable_ix');
  needs_repair boolean;
BEGIN
  IF canonical IS NOT NULL THEN
    SELECT NOT (indisvalid AND indisready) INTO needs_repair
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_am am ON am.oid = c.relam
    WHERE indexrelid = canonical AND indrelid = 'base.cm__webhook_deliveries'::regclass
      AND am.amname = 'btree' AND NOT indisunique AND indnatts = 5 AND indnkeyatts = 5
      AND indoption = '0 0 0 0 0'::int2vector
      AND ARRAY(SELECT pg_get_indexdef(indexrelid, k, false) FROM generate_series(1, 5) k ORDER BY k)
          = ARRAY['org_id', 'next_attempt_at', 'created_at', 'subscription_id', 'outbox_id']
      AND pg_get_expr(indpred, indrelid) = '((delivered_at IS NULL) AND (suppressed_at IS NULL) AND (attempts < 9))';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Unexpected definition of base.cm__webhook_deliveries_org_tryable_ix';
    END IF;
    IF needs_repair THEN
      ALTER INDEX base.cm__webhook_deliveries_org_tryable_ix RENAME TO cm__webhook_deliveries_org_tryable_ix_invalid;
    END IF;
  END IF;

  -- A previous run may have stopped after the rename.
  IF to_regclass('base.cm__webhook_deliveries_org_tryable_ix_invalid') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('base.cm__webhook_deliveries_org_tryable_ix_invalid')
      AND indrelid = 'base.cm__webhook_deliveries'::regclass AND NOT (indisvalid AND indisready)
  ) THEN
    RAISE EXCEPTION 'Refusing to drop base.cm__webhook_deliveries_org_tryable_ix_invalid';
  END IF;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__webhook_deliveries_org_tryable_ix_invalid;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__webhook_deliveries_org_tryable_ix ON base.cm__webhook_deliveries (org_id, next_attempt_at, created_at, subscription_id, outbox_id)
  WHERE delivered_at IS NULL AND suppressed_at IS NULL AND attempts < 9;
RESET lock_timeout;
