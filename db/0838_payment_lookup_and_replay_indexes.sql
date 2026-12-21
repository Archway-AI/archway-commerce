-- migrate: no-transaction
SET lock_timeout = '5s';

-- 0014 used the requested charge index name for a payload lookup. Keep that
-- index intact under a distinct name before publishing the typed lookup.
DO $repair$
BEGIN
  IF EXISTS (
    SELECT FROM pg_index
    WHERE indexrelid = to_regclass('base.cm__provider_events_charge_ix')
      AND indrelid = 'base.cm__provider_events'::regclass
      AND indnatts = 2 AND NOT indisunique
      AND pg_get_indexdef(indexrelid, 1, true) = 'org_id'
      AND pg_get_indexdef(indexrelid, 2, true) = $expr$(payload #>> '{data,object,payment_intent}'::text[])$expr$
      AND pg_get_expr(indpred, indrelid, true) = $expr$type = 'charge.succeeded'::text$expr$
  ) THEN
    ALTER INDEX base.cm__provider_events_charge_ix RENAME TO cm__provider_events_charge_legacy_ix;
  END IF;
END $repair$;

-- IF NOT EXISTS alone silently accepts a wrong definition or an interrupted
-- build. Move only failed builds aside for concurrent removal (as in 0807).
DO $repair$
DECLARE
  spec record;
  idx regclass;
  staged regclass;
BEGIN
  FOR spec IN SELECT * FROM (VALUES
    ('cm__provider_events_payment_ix', 'cm__provider_events', 'org_id, provider, provider_account_id, merchant_account_id, provider_payment_id', $p$provider_payment_id IS NOT NULL$p$),
    ('cm__provider_events_charge_ix', 'cm__provider_events', 'org_id, provider, provider_account_id, merchant_account_id, provider_charge_id', $p$provider_charge_id IS NOT NULL$p$),
    ('cm__provider_events_refund_ix', 'cm__provider_events', 'org_id, provider, provider_account_id, merchant_account_id, provider_refund_id', $p$provider_refund_id IS NOT NULL$p$),
    ('cm__provider_events_dispute_ix', 'cm__provider_events', 'org_id, provider, provider_account_id, merchant_account_id, provider_dispute_id', $p$provider_dispute_id IS NOT NULL$p$),
    ('cm__provider_events_replay_due_ix', 'cm__provider_events', 'org_id, next_attempt_at, received_at', $p$processed_at IS NULL AND terminal_disposition IS NULL$p$),
    ('cm__orders_provider_charge_ix', 'cm__orders', 'org_id, provider_charge_id', $p$provider_charge_id IS NOT NULL$p$),
    ('cm__payment_transactions_provider_object_ix', 'cm__payment_transactions', 'org_id, provider, provider_object_id, created_at', $p$provider_object_id IS NOT NULL$p$),
    ('cm__cycle_charges_mit_due_ix', 'cm__subscription_cycle_charges', 'org_id, claim_state, next_attempt_at', $p$billing_engine = 'archway_mit'::text$p$),
    ('cm__billing_attempts_renewal_provider_invoice_ix', 'cm__subscription_billing_attempts', 'org_id, order_id, provider_invoice_id', $p$status = 'success'::text AND provider_invoice_id IS NOT NULL$p$),
    ('cm__provider_payouts_created_ix', 'cm__provider_payouts', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_created_at DESC', ''),
    ('cm__provider_balance_txns_created_ix', 'cm__provider_balance_transactions', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_created_at DESC', ''),
    ('cm__provider_balance_txns_payout_ix', 'cm__provider_balance_transactions', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_payout_id', $p$provider_payout_id IS NOT NULL$p$)
  ) AS expected(name, tbl, keys, predicate) LOOP
    idx := to_regclass('base.' || spec.name);
    staged := to_regclass('base.' || spec.name || '_invalid');
    IF staged IS NOT NULL AND (idx IS NOT NULL OR EXISTS (
      SELECT FROM pg_index WHERE indexrelid = staged AND indisvalid AND indisready
    )) THEN
      RAISE EXCEPTION 'Unexpected index in repair slot %', staged;
    END IF;
    IF coalesce(idx, staged) IS NOT NULL THEN
      IF NOT EXISTS (
        SELECT FROM pg_index
        WHERE indexrelid = coalesce(idx, staged) AND indrelid = ('base.' || spec.tbl)::regclass
          AND NOT indisunique
          AND strpos(pg_get_indexdef(indexrelid), ' USING btree (' || spec.keys || ')') > 0
          AND coalesce(pg_get_expr(indpred, indrelid, true), '') = spec.predicate
      ) THEN
        RAISE EXCEPTION 'Unexpected definition for %', coalesce(idx, staged);
      END IF;
      IF EXISTS (SELECT FROM pg_index WHERE indexrelid = idx AND indisvalid AND indisready) THEN
        CONTINUE;
      END IF;
      IF idx IS NOT NULL THEN
        EXECUTE format('ALTER INDEX base.%I RENAME TO %I', spec.name, spec.name || '_invalid');
      END IF;
    END IF;
  END LOOP;
END $repair$;

DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_events_payment_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_events_charge_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_events_refund_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_events_dispute_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_events_replay_due_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_provider_charge_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__payment_transactions_provider_object_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__cycle_charges_mit_due_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__billing_attempts_renewal_provider_invoice_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_payouts_created_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_balance_txns_created_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_balance_txns_payout_ix_invalid;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_events_payment_ix
  ON base.cm__provider_events (org_id, provider, provider_account_id, merchant_account_id, provider_payment_id)
  WHERE provider_payment_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_events_charge_ix
  ON base.cm__provider_events (org_id, provider, provider_account_id, merchant_account_id, provider_charge_id)
  WHERE provider_charge_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_events_refund_ix
  ON base.cm__provider_events (org_id, provider, provider_account_id, merchant_account_id, provider_refund_id)
  WHERE provider_refund_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_events_dispute_ix
  ON base.cm__provider_events (org_id, provider, provider_account_id, merchant_account_id, provider_dispute_id)
  WHERE provider_dispute_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_events_replay_due_ix
  ON base.cm__provider_events (org_id, next_attempt_at, received_at)
  WHERE processed_at IS NULL AND terminal_disposition IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_provider_charge_ix
  ON base.cm__orders (org_id, provider_charge_id)
  WHERE provider_charge_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__payment_transactions_provider_object_ix
  ON base.cm__payment_transactions (org_id, provider, provider_object_id, created_at)
  WHERE provider_object_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__cycle_charges_mit_due_ix
  ON base.cm__subscription_cycle_charges (org_id, claim_state, next_attempt_at)
  WHERE billing_engine = 'archway_mit';

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__billing_attempts_renewal_provider_invoice_ix
  ON base.cm__subscription_billing_attempts (org_id, order_id, provider_invoice_id)
  WHERE status = 'success' AND provider_invoice_id IS NOT NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_payouts_created_ix
  ON base.cm__provider_payouts (org_id, payment_provider, provider_account_id, merchant_account_id, provider_created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_balance_txns_created_ix
  ON base.cm__provider_balance_transactions (org_id, payment_provider, provider_account_id, merchant_account_id, provider_created_at DESC);

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_balance_txns_payout_ix
  ON base.cm__provider_balance_transactions (org_id, payment_provider, provider_account_id, merchant_account_id, provider_payout_id)
  WHERE provider_payout_id IS NOT NULL;

RESET lock_timeout;
