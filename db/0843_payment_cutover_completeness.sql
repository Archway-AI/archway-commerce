-- migrate: no-transaction
SET lock_timeout = '5s';

-- A same-name constraint may be left by a previous run. Compare its catalog
-- definition before trusting it, regardless of whether validation finished.
CREATE OR REPLACE FUNCTION pg_temp.cm_needs_constraint(target regclass, constraint_name text, expected text)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  actual text;
BEGIN
  SELECT regexp_replace(pg_get_constraintdef(oid, true), ' NOT VALID$', '')
    INTO actual FROM pg_constraint WHERE conrelid = target AND conname = constraint_name;
  IF NOT FOUND THEN
    RETURN true;
  END IF;
  IF actual <> expected THEN
    RAISE EXCEPTION 'Unexpected definition for %.%: %', target, constraint_name, actual;
  END IF;
  RETURN false;
END $$;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkouts_complete',
      $def$CHECK ((payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkouts_complete
      CHECK ((payment_provider IN ('braintree', 'adyen')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkouts_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_orders_complete',
      $def$CHECK ((payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_orders_complete
      CHECK ((payment_provider IN ('braintree', 'adyen')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_orders_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_payment_transactions_complete',
      $def$CHECK ((provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__payment_transactions ADD CONSTRAINT cm_payment_transactions_complete
      CHECK ((provider IN ('braintree', 'adyen')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_payment_transactions_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__refunds', 'cm_refunds_complete',
      $def$CHECK ((payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__refunds ADD CONSTRAINT cm_refunds_complete
      CHECK ((payment_provider IN ('braintree', 'adyen')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__refunds VALIDATE CONSTRAINT cm_refunds_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__disputes', 'cm_disputes_complete',
      $def$CHECK ((payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__disputes ADD CONSTRAINT cm_disputes_complete
      CHECK ((payment_provider IN ('braintree', 'adyen')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__disputes VALIDATE CONSTRAINT cm_disputes_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__return_settlements', 'cm_return_settlements_complete',
      $def$CHECK ((payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__return_settlements ADD CONSTRAINT cm_return_settlements_complete
      CHECK ((payment_provider IN ('braintree', 'adyen')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__return_settlements VALIDATE CONSTRAINT cm_return_settlements_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__draft_orders', 'cm_draft_orders_complete',
      $def$CHECK ((payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__draft_orders ADD CONSTRAINT cm_draft_orders_complete
      CHECK ((payment_provider IN ('braintree', 'adyen')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__draft_orders VALIDATE CONSTRAINT cm_draft_orders_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_attempts', 'cm_payment_attempts_complete',
      $def$CHECK ((payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__payment_attempts ADD CONSTRAINT cm_payment_attempts_complete
      CHECK ((payment_provider IN ('braintree', 'adyen')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_attempts VALIDATE CONSTRAINT cm_payment_attempts_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__refund_plans', 'cm_refund_plans_complete',
      $def$CHECK ((payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__refund_plans ADD CONSTRAINT cm_refund_plans_complete
      CHECK ((payment_provider IN ('braintree', 'adyen')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__refund_plans VALIDATE CONSTRAINT cm_refund_plans_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_contracts', 'cm_subscription_contracts_complete',
      $def$CHECK (status = 'cancelled'::text AND billing_engine = 'stripe_billing'::text AND payment_provider IS NULL OR payment_provider IS NOT NULL AND provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL AND (billing_engine = 'stripe_billing'::text AND payment_provider = 'stripe'::text OR billing_engine = 'archway_mit'::text AND provider_customer_id IS NOT NULL AND provider_payment_method_id IS NOT NULL))$def$) THEN
    ALTER TABLE base.cm__subscription_contracts ADD CONSTRAINT cm_subscription_contracts_complete
      CHECK ((status = 'cancelled' AND billing_engine = 'stripe_billing' AND payment_provider IS NULL)
        OR (payment_provider IS NOT NULL AND provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL
          AND ((billing_engine = 'stripe_billing' AND payment_provider = 'stripe')
            OR (billing_engine = 'archway_mit' AND provider_customer_id IS NOT NULL AND provider_payment_method_id IS NOT NULL)))) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_contracts VALIDATE CONSTRAINT cm_subscription_contracts_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_cycle_charges', 'cm_subscription_cycle_charges_complete',
      $def$CHECK ((payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__subscription_cycle_charges ADD CONSTRAINT cm_subscription_cycle_charges_complete
      CHECK ((payment_provider IN ('braintree', 'adyen')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_cycle_charges VALIDATE CONSTRAINT cm_subscription_cycle_charges_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_billing_attempts', 'cm_subscription_billing_attempts_complete',
      $def$CHECK ((payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__subscription_billing_attempts ADD CONSTRAINT cm_subscription_billing_attempts_complete
      CHECK ((payment_provider IN ('braintree', 'adyen')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_billing_attempts VALIDATE CONSTRAINT cm_subscription_billing_attempts_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__customer_payment_methods', 'cm_customer_payment_methods_complete',
      $def$CHECK ((payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__customer_payment_methods ADD CONSTRAINT cm_customer_payment_methods_complete
      CHECK ((payment_provider IN ('braintree', 'adyen')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__customer_payment_methods VALIDATE CONSTRAINT cm_customer_payment_methods_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__agent_payment_attempts', 'cm_agent_payment_attempts_complete',
      $def$CHECK ((payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__agent_payment_attempts ADD CONSTRAINT cm_agent_payment_attempts_complete
      CHECK ((payment_provider IN ('braintree', 'adyen')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__agent_payment_attempts VALIDATE CONSTRAINT cm_agent_payment_attempts_complete;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_order_mit_complete',
      $def$CHECK (mit_claim_id IS NULL OR payment_provider IS NOT NULL AND provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_mit_complete
      CHECK (mit_claim_id IS NULL OR (payment_provider IS NOT NULL AND provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_order_mit_complete;

RESET lock_timeout;
