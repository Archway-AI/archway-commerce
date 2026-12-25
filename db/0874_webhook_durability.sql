-- migrate: no-transaction
-- migrate: deploy=expand
-- 0874: durable webhook subscriptions and dead-letter queue (DLQ) support.
--   * base.cm__webhook_subscriptions.preserve_on_failure: when true, a subscription whose deliveries fail for more than 4 hours (or receive 410 Gone)
--     is disabled (`disabled_at` set) instead of deleted, preserving its delivery rows (which ON DELETE CASCADE would otherwise drop).
--   * base.cm__webhook_subscriptions.disabled_at: when the subscription was disabled after failure; null while active.
--   * base.cm__webhook_deliveries.dead_lettered_at: when a delivery entered the DLQ without a 2xx response, making it queryable for bulk replay.
-- Lock safety: ADD COLUMN with a constant nonvolatile default (false) or nullable timestamptz rewrites nothing in Postgres 18. The partial index
-- repairs any interrupted build via indisvalid/indisready and builds CONCURRENTLY under lock_timeout.
SET lock_timeout = '5s';

ALTER TABLE base.cm__webhook_subscriptions ADD COLUMN IF NOT EXISTS preserve_on_failure boolean NOT NULL DEFAULT false;
ALTER TABLE base.cm__webhook_subscriptions ADD COLUMN IF NOT EXISTS disabled_at timestamptz;
ALTER TABLE base.cm__webhook_deliveries ADD COLUMN IF NOT EXISTS dead_lettered_at timestamptz;

-- IF NOT EXISTS checks only the name. Keep a matching index and repair an interrupted build.
DO $$
DECLARE
  canonical regclass := to_regclass('base.cm__webhook_deliveries_dead_letter_ix');
  needs_repair boolean;
BEGIN
  IF canonical IS NOT NULL THEN
    SELECT NOT (indisvalid AND indisready) INTO needs_repair
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_am am ON am.oid = c.relam
    WHERE indexrelid = canonical AND indrelid = 'base.cm__webhook_deliveries'::regclass
      AND am.amname = 'btree' AND NOT indisunique AND indnatts = 3 AND indnkeyatts = 3
      AND indoption = '0 0 0'::int2vector
      AND ARRAY(SELECT pg_get_indexdef(indexrelid, k, false) FROM generate_series(1, 3) k ORDER BY k)
          = ARRAY['org_id', 'subscription_id', 'dead_lettered_at']
      AND pg_get_expr(indpred, indrelid) = '(dead_lettered_at IS NOT NULL)';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Unexpected definition of base.cm__webhook_deliveries_dead_letter_ix';
    END IF;
    IF needs_repair THEN
      ALTER INDEX base.cm__webhook_deliveries_dead_letter_ix RENAME TO cm__webhook_deliveries_dead_letter_ix_invalid;
    END IF;
  END IF;

  -- A previous run may have stopped after the rename.
  IF to_regclass('base.cm__webhook_deliveries_dead_letter_ix_invalid') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_index
    WHERE indexrelid = to_regclass('base.cm__webhook_deliveries_dead_letter_ix_invalid')
      AND indrelid = 'base.cm__webhook_deliveries'::regclass AND NOT (indisvalid AND indisready)
  ) THEN
    RAISE EXCEPTION 'Refusing to drop base.cm__webhook_deliveries_dead_letter_ix_invalid';
  END IF;
END $$;

DROP INDEX CONCURRENTLY IF EXISTS base.cm__webhook_deliveries_dead_letter_ix_invalid;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__webhook_deliveries_dead_letter_ix
  ON base.cm__webhook_deliveries (org_id, subscription_id, dead_lettered_at)
  WHERE dead_lettered_at IS NOT NULL;
RESET lock_timeout;
