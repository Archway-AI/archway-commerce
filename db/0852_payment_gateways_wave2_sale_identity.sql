-- migrate: no-transaction
SET lock_timeout = '5s';

-- IF NOT EXISTS alone silently accepts a wrong definition or an interrupted
-- build. Move only failed builds aside for concurrent removal (as in 0807).
DO $repair$
DECLARE
  spec record;
  idx regclass;
  staged regclass;
  duplicate boolean;
BEGIN
  FOR spec IN SELECT * FROM (VALUES
    ('cm__provider_sale_payment_once_w2', 'cm__payment_transactions', 'org_id, provider, provider_account_id, merchant_account_id, provider_payment_id, kind', $p$(provider <> ALL (ARRAY['stripe'::text, 'braintree'::text, 'adyen'::text, 'gift_card'::text, 'manual'::text])) AND kind = 'sale'::text AND status = 'succeeded'::text AND provider_payment_id IS NOT NULL$p$),
    ('cm__provider_sale_session_once_w2', 'cm__payment_transactions', 'org_id, provider, provider_account_id, merchant_account_id, provider_session_id, kind', $p$(provider <> ALL (ARRAY['stripe'::text, 'braintree'::text, 'adyen'::text, 'gift_card'::text, 'manual'::text])) AND kind = 'sale'::text AND status = 'succeeded'::text AND provider_session_id IS NOT NULL$p$)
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
    -- PostgreSQL treats any NULL key component as distinct.
    EXECUTE format('SELECT EXISTS (SELECT FROM base.%I WHERE (%s) AND ROW(%s) IS NOT NULL GROUP BY %s HAVING count(*) > 1)',
                   spec.tbl, coalesce(nullif(spec.predicate, ''), 'true'), spec.keys, spec.keys)
      INTO duplicate;
    IF duplicate THEN
      RAISE EXCEPTION 'Duplicate keys for %', spec.name USING ERRCODE = 'unique_violation';
    END IF;
  END LOOP;
END $repair$;

DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_sale_payment_once_w2_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_sale_session_once_w2_invalid;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_sale_payment_once_w2
  ON base.cm__payment_transactions (org_id, provider, provider_account_id, merchant_account_id, provider_payment_id, kind)
  WHERE provider NOT IN ('stripe', 'braintree', 'adyen', 'gift_card', 'manual') AND kind = 'sale' AND status = 'succeeded' AND provider_payment_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_sale_session_once_w2
  ON base.cm__payment_transactions (org_id, provider, provider_account_id, merchant_account_id, provider_session_id, kind)
  WHERE provider NOT IN ('stripe', 'braintree', 'adyen', 'gift_card', 'manual') AND kind = 'sale' AND status = 'succeeded' AND provider_session_id IS NOT NULL;

RESET lock_timeout;
