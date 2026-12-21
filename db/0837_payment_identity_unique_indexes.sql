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
    ('cm__checkouts_handle_ux', 'cm__checkouts', 'checkout_handle', $p$checkout_handle IS NOT NULL$p$),
    ('cm__checkouts_provider_session_ux', 'cm__checkouts', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_session_id', $p$provider_session_id IS NOT NULL$p$),
    ('cm__orders_provider_session_ux', 'cm__orders', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_session_id', $p$provider_session_id IS NOT NULL$p$),
    ('cm__orders_provider_payment_ux', 'cm__orders', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_payment_id', $p$provider_payment_id IS NOT NULL$p$),
    ('cm__orders_provider_invoice_ux', 'cm__orders', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_invoice_id', $p$provider_invoice_id IS NOT NULL$p$),
    ('cm__orders_mit_claim_ux', 'cm__orders', 'org_id, mit_claim_id', $p$mit_claim_id IS NOT NULL$p$),
    ('cm__draft_orders_provider_session_ux', 'cm__draft_orders', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_session_id', $p$provider_session_id IS NOT NULL$p$),
    ('cm__provider_sale_payment_once', 'cm__payment_transactions', 'org_id, provider, provider_account_id, merchant_account_id, provider_payment_id, kind', $p$(provider = ANY (ARRAY['stripe'::text, 'braintree'::text, 'adyen'::text])) AND kind = 'sale'::text AND status = 'succeeded'::text AND provider_payment_id IS NOT NULL$p$),
    ('cm__provider_sale_session_once', 'cm__payment_transactions', 'org_id, provider, provider_account_id, merchant_account_id, provider_session_id, kind', $p$(provider = ANY (ARRAY['stripe'::text, 'braintree'::text, 'adyen'::text])) AND kind = 'sale'::text AND status = 'succeeded'::text AND provider_session_id IS NOT NULL$p$),
    ('cm__payment_transactions_event_provider_object_ux', 'cm__payment_transactions', 'org_id, provider, provider_account_id, merchant_account_id, provider_event_id, provider_object_id', $p$provider_object_id IS NOT NULL$p$),
    ('cm__refunds_provider_refund_ux', 'cm__refunds', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_refund_id', $p$provider_refund_id IS NOT NULL$p$),
    ('cm__disputes_provider_dispute_ux', 'cm__disputes', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_dispute_id', $p$provider_dispute_id IS NOT NULL$p$),
    ('cm__return_settlements_provider_payment_ux', 'cm__return_settlements', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_payment_id', $p$provider_payment_id IS NOT NULL$p$),
    ('cm__return_settlements_provider_session_ux', 'cm__return_settlements', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_session_id', $p$provider_session_id IS NOT NULL$p$),
    ('cm_contract_engine_ux', 'cm__subscription_contracts', 'org_id, id, billing_engine', ''),
    ('cm__subscription_contracts_provider_sub_ux', 'cm__subscription_contracts', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_subscription_id', $p$provider_subscription_id IS NOT NULL$p$),
    ('cm__cycle_charges_provider_invoice_ux', 'cm__subscription_cycle_charges', 'org_id, contract_id, provider_invoice_id', $p$provider_invoice_id IS NOT NULL$p$),
    ('cm__billing_attempts_claim_success_ux', 'cm__subscription_billing_attempts', 'org_id, cycle_charge_id', $p$status = 'success'::text AND cycle_charge_id IS NOT NULL$p$),
    ('cm__customer_pm_provider_ux', 'cm__customer_payment_methods', 'org_id, payment_provider, provider_account_id, merchant_account_id, provider_payment_method_id', $p$provider_payment_method_id IS NOT NULL$p$),
    ('cm__provider_payouts_legacy_id_ux', 'cm__provider_payouts', 'org_id, legacy_id', $p$legacy_id IS NOT NULL$p$),
    ('cm__provider_balance_transactions_legacy_id_ux', 'cm__provider_balance_transactions', 'org_id, legacy_id', $p$legacy_id IS NOT NULL$p$)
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

DROP INDEX CONCURRENTLY IF EXISTS base.cm__checkouts_handle_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__checkouts_provider_session_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_provider_session_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_provider_payment_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_provider_invoice_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__orders_mit_claim_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__draft_orders_provider_session_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_sale_payment_once_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_sale_session_once_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__payment_transactions_event_provider_object_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__refunds_provider_refund_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__disputes_provider_dispute_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__return_settlements_provider_payment_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__return_settlements_provider_session_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm_contract_engine_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__subscription_contracts_provider_sub_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__cycle_charges_provider_invoice_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__billing_attempts_claim_success_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__customer_pm_provider_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_payouts_legacy_id_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__provider_balance_transactions_legacy_id_ux_invalid;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__checkouts_handle_ux
  ON base.cm__checkouts (checkout_handle)
  WHERE checkout_handle IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__checkouts_provider_session_ux
  ON base.cm__checkouts (org_id, payment_provider, provider_account_id, merchant_account_id, provider_session_id)
  WHERE provider_session_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_provider_session_ux
  ON base.cm__orders (org_id, payment_provider, provider_account_id, merchant_account_id, provider_session_id)
  WHERE provider_session_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_provider_payment_ux
  ON base.cm__orders (org_id, payment_provider, provider_account_id, merchant_account_id, provider_payment_id)
  WHERE provider_payment_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_provider_invoice_ux
  ON base.cm__orders (org_id, payment_provider, provider_account_id, merchant_account_id, provider_invoice_id)
  WHERE provider_invoice_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__orders_mit_claim_ux
  ON base.cm__orders (org_id, mit_claim_id)
  WHERE mit_claim_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__draft_orders_provider_session_ux
  ON base.cm__draft_orders (org_id, payment_provider, provider_account_id, merchant_account_id, provider_session_id)
  WHERE provider_session_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_sale_payment_once
  ON base.cm__payment_transactions (org_id, provider, provider_account_id, merchant_account_id, provider_payment_id, kind)
  WHERE provider IN ('stripe', 'braintree', 'adyen') AND kind = 'sale' AND status = 'succeeded' AND provider_payment_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_sale_session_once
  ON base.cm__payment_transactions (org_id, provider, provider_account_id, merchant_account_id, provider_session_id, kind)
  WHERE provider IN ('stripe', 'braintree', 'adyen') AND kind = 'sale' AND status = 'succeeded' AND provider_session_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__payment_transactions_event_provider_object_ux
  ON base.cm__payment_transactions (org_id, provider, provider_account_id, merchant_account_id, provider_event_id, provider_object_id)
  WHERE provider_object_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__refunds_provider_refund_ux
  ON base.cm__refunds (org_id, payment_provider, provider_account_id, merchant_account_id, provider_refund_id)
  WHERE provider_refund_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__disputes_provider_dispute_ux
  ON base.cm__disputes (org_id, payment_provider, provider_account_id, merchant_account_id, provider_dispute_id)
  WHERE provider_dispute_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__return_settlements_provider_payment_ux
  ON base.cm__return_settlements (org_id, payment_provider, provider_account_id, merchant_account_id, provider_payment_id)
  WHERE provider_payment_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__return_settlements_provider_session_ux
  ON base.cm__return_settlements (org_id, payment_provider, provider_account_id, merchant_account_id, provider_session_id)
  WHERE provider_session_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm_contract_engine_ux
  ON base.cm__subscription_contracts (org_id, id, billing_engine);

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__subscription_contracts_provider_sub_ux
  ON base.cm__subscription_contracts (org_id, payment_provider, provider_account_id, merchant_account_id, provider_subscription_id)
  WHERE provider_subscription_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__cycle_charges_provider_invoice_ux
  ON base.cm__subscription_cycle_charges (org_id, contract_id, provider_invoice_id)
  WHERE provider_invoice_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__billing_attempts_claim_success_ux
  ON base.cm__subscription_billing_attempts (org_id, cycle_charge_id)
  WHERE status = 'success' AND cycle_charge_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__customer_pm_provider_ux
  ON base.cm__customer_payment_methods (org_id, payment_provider, provider_account_id, merchant_account_id, provider_payment_method_id)
  WHERE provider_payment_method_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_payouts_legacy_id_ux
  ON base.cm__provider_payouts (org_id, legacy_id)
  WHERE legacy_id IS NOT NULL;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__provider_balance_transactions_legacy_id_ux
  ON base.cm__provider_balance_transactions (org_id, legacy_id)
  WHERE legacy_id IS NOT NULL;

RESET lock_timeout;
