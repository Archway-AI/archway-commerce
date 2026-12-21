-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

ALTER TABLE base.cm__shops
  ADD COLUMN IF NOT EXISTS capture_method text NOT NULL DEFAULT 'automatic';

DO $check$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
                 WHERE conrelid = 'base.cm__shops'::regclass AND conname = 'cm__shops_capture_method_ck') THEN
    ALTER TABLE base.cm__shops ADD CONSTRAINT cm__shops_capture_method_ck
      CHECK (capture_method IN ('automatic', 'manual', 'manual_on_fulfill')) NOT VALID;
  END IF;
END $check$;

ALTER TABLE base.cm__shops VALIDATE CONSTRAINT cm__shops_capture_method_ck;

ALTER TABLE base.cm__checkouts
  ADD COLUMN IF NOT EXISTS capture_method text NOT NULL DEFAULT 'automatic';

DO $check$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
                 WHERE conrelid = 'base.cm__checkouts'::regclass AND conname = 'cm__checkouts_capture_method_ck') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm__checkouts_capture_method_ck
      CHECK (capture_method IN ('automatic', 'manual', 'manual_on_fulfill')) NOT VALID;
  END IF;
END $check$;

ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm__checkouts_capture_method_ck;

CREATE OR REPLACE TRIGGER cm__checkouts_capture_method_immutable
  BEFORE UPDATE ON base.cm__checkouts
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('capture_method');

ALTER TABLE base.cm__orders
  ADD COLUMN IF NOT EXISTS capture_method text NOT NULL DEFAULT 'automatic',
  ADD COLUMN IF NOT EXISTS authorized_minor bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS authorization_expires_at timestamptz;

DO $check$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
                 WHERE conrelid = 'base.cm__orders'::regclass AND conname = 'cm__orders_capture_method_ck') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm__orders_capture_method_ck
      CHECK (capture_method IN ('automatic', 'manual', 'manual_on_fulfill')) NOT VALID;
  END IF;
END $check$;

ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm__orders_capture_method_ck;

DO $check$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
                 WHERE conrelid = 'base.cm__orders'::regclass AND conname = 'cm__orders_authorized_minor_ck') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm__orders_authorized_minor_ck
      CHECK (authorized_minor >= 0) NOT VALID;
  END IF;
END $check$;

ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm__orders_authorized_minor_ck;

CREATE OR REPLACE TRIGGER cm__orders_capture_method_immutable
  BEFORE UPDATE ON base.cm__orders
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('capture_method');

DO $repair$
DECLARE
  spec record;
  idx regclass;
  staged regclass;
BEGIN
  FOR spec IN SELECT * FROM (VALUES
    ('cm__payment_txns_provider_authorization_ux', 'cm__payment_transactions', 'org_id, provider, provider_account_id, merchant_account_id, provider_payment_id, kind',
      $p$kind = 'authorization'::text AND status = 'succeeded'::text AND provider_payment_id IS NOT NULL AND provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL$p$),
    ('cm__payment_txns_manual_capture_order_ux', 'cm__payment_transactions', 'org_id, order_id',
      $p$kind = 'capture'::text AND status = 'succeeded'::text AND provider <> 'gift_card'::text AND provider_event_id ~~ 'manual_capture:%'::text AND provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL$p$)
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
          AND indisunique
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

DROP INDEX CONCURRENTLY IF EXISTS base.cm__payment_txns_provider_authorization_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__payment_txns_manual_capture_order_ux_invalid;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__payment_txns_provider_authorization_ux
  ON base.cm__payment_transactions (org_id, provider, provider_account_id, merchant_account_id, provider_payment_id, kind)
  WHERE kind = 'authorization' AND status = 'succeeded' AND provider_payment_id IS NOT NULL
    AND provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__payment_txns_manual_capture_order_ux
  ON base.cm__payment_transactions (org_id, order_id)
  WHERE kind = 'capture' AND status = 'succeeded' AND provider <> 'gift_card' AND provider_event_id LIKE 'manual_capture:%'
    AND provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL;

DO $ledger$
DECLARE
  definition text := pg_catalog.pg_get_functiondef('base.cm_money_rule_rows(uuid,uuid)'::regprocedure);
  previous_status text := $old$when o.status = 'cancelled' and t.captured = 0 then 'voided'
  when t.captured = 0 and t.charged > 0 then 'pending'$old$;
  current_status text := $new$when o.status = 'cancelled' and t.captured = 0 then 'voided'
  when t.captured = 0 and o.authorized_minor > 0 and t.charged > 0 then 'authorized'
  when t.captured = 0 and t.charged > 0 then 'pending'$new$;
BEGIN
  IF strpos(definition, current_status) > 0 THEN
    RETURN;
  END IF;
  IF cardinality(string_to_array(definition, previous_status)) <> 2 THEN
    RAISE EXCEPTION 'Unexpected P11_status in base.cm_money_rule_rows';
  END IF;
  EXECUTE replace(definition, previous_status, current_status);
END $ledger$;

RESET lock_timeout;
