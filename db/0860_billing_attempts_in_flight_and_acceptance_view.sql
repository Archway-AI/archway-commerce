-- migrate: no-transaction
SET lock_timeout = '5s';

DO $$
DECLARE
  ix regclass := to_regclass('base.cm__billing_attempts_one_in_flight_ux');
  stale regclass := to_regclass('base.cm__billing_attempts_one_in_flight_ux_invalid');
BEGIN
  IF stale IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = stale AND indrelid = 'base.cm__subscription_billing_attempts'::regclass AND NOT (indisvalid AND indisready)
  ) THEN
    RAISE EXCEPTION 'base.cm__billing_attempts_one_in_flight_ux_invalid exists and is not an invalid index on base.cm__subscription_billing_attempts: inspect it before rerunning 0860';
  END IF;
  IF ix IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = ix AND indrelid = 'base.cm__subscription_billing_attempts'::regclass) THEN
    RAISE EXCEPTION 'base.cm__billing_attempts_one_in_flight_ux is not an index on base.cm__subscription_billing_attempts: inspect it before rerunning 0860';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = ix AND NOT (indisvalid AND indisready)) THEN
    IF stale IS NOT NULL THEN
      RAISE EXCEPTION 'both base.cm__billing_attempts_one_in_flight_ux and its _invalid copy are invalid: drop the _invalid copy CONCURRENTLY first';
    END IF;
    ALTER INDEX base.cm__billing_attempts_one_in_flight_ux RENAME TO cm__billing_attempts_one_in_flight_ux_invalid;
  ELSIF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid JOIN pg_catalog.pg_am am ON am.oid = c.relam
    WHERE i.indexrelid = ix AND i.indisunique AND am.amname = 'btree' AND i.indnatts = 2
      AND pg_catalog.pg_get_indexdef(ix, 1, true) = 'org_id' AND pg_catalog.pg_get_indexdef(ix, 2, true) = 'cycle_charge_id'
      AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) = $p$((status = 'dispatching'::text) AND (cycle_charge_id IS NOT NULL))$p$
  ) THEN
    RAISE EXCEPTION 'base.cm__billing_attempts_one_in_flight_ux has an unexpected definition: %', pg_catalog.pg_get_indexdef(ix);
  END IF;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__billing_attempts_one_in_flight_ux_invalid;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__billing_attempts_one_in_flight_ux
  ON base.cm__subscription_billing_attempts (org_id, cycle_charge_id)
  WHERE status = 'dispatching' AND cycle_charge_id IS NOT NULL;

CREATE OR REPLACE VIEW base.cm__payment_acceptance_v WITH (security_invoker = true) AS
WITH events AS (
  SELECT org_id, provider AS payment_provider, merchant_account_id, currency,
         (created_at AT TIME ZONE 'UTC')::date AS day, status AS outcome,
         NULL::bigint AS gross_minor, NULL::bigint AS fee_minor
    FROM base.cm__payment_transactions t
   WHERE kind = 'sale' AND status IN ('succeeded', 'failed') AND provider <> 'gift_card'
     AND NOT (t.provider = 'stripe' AND t.status = 'failed' AND EXISTS (
       SELECT FROM base.cm__payment_attempts a
        WHERE a.org_id = t.org_id AND coalesce(a.payment_provider, 'stripe') = 'stripe'
          AND a.merchant_account_id IS NOT DISTINCT FROM t.merchant_account_id
          AND a.status = 'failed'
          AND coalesce(a.provider_payment_id, a.stripe_payment_intent_id) = coalesce(t.provider_payment_id, t.stripe_object_id)))
  UNION ALL
  SELECT org_id, payment_provider, merchant_account_id, currency,
         (attempted_at AT TIME ZONE 'UTC')::date, 'failed', NULL, NULL
    FROM base.cm__payment_attempts WHERE status = 'failed'
  UNION ALL
  SELECT a.org_id, a.payment_provider, a.merchant_account_id, a.currency,
         (a.attempted_at AT TIME ZONE 'UTC')::date,
         CASE WHEN a.status = 'success' THEN 'succeeded' ELSE 'failed' END, NULL, NULL
    FROM base.cm__subscription_billing_attempts a
   WHERE a.status IN ('failure', 'challenged')
      OR (a.status = 'success' AND NOT EXISTS (
        SELECT FROM base.cm__payment_transactions t
         WHERE t.org_id = a.org_id AND t.order_id = a.order_id
           AND t.kind = 'sale' AND t.status = 'succeeded' AND t.provider <> 'gift_card'))
  UNION ALL
  SELECT org_id, payment_provider, merchant_account_id, currency,
         (provider_created_at AT TIME ZONE 'UTC')::date, NULL, gross_minor, fee_minor
    FROM base.cm__provider_balance_transactions
   WHERE lower(coalesce(reporting_category, type, provider_type)) IN ('sale', 'charge')
)
SELECT org_id, payment_provider, merchant_account_id, currency, day,
       count(*) FILTER (WHERE outcome = 'succeeded') AS succeeded_sales,
       count(*) FILTER (WHERE outcome = 'failed') AS failed_attempts,
       count(outcome) AS total_attempts,
       coalesce(sum(gross_minor), 0) AS gross_minor,
       coalesce(sum(fee_minor), 0) AS fee_minor
  FROM events
 GROUP BY org_id, payment_provider, merchant_account_id, currency, day;

RESET lock_timeout;
