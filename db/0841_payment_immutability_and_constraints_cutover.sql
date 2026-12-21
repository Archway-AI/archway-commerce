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

CREATE OR REPLACE FUNCTION pg_temp.cm_superseded(target regclass, constraint_name text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT EXISTS (SELECT FROM pg_constraint WHERE conrelid = target AND conname = constraint_name || '_w2') $$;

CREATE OR REPLACE FUNCTION base.cm__guard_sale_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.provider = 'stripe' AND OLD.stripe_session_id IS NOT NULL
      AND OLD.provider_payment_id IS NOT DISTINCT FROM OLD.stripe_session_id
      AND NEW.provider_payment_id IS NOT NULL AND starts_with(NEW.provider_payment_id, 'pi_') THEN
    RETURN NEW;
  END IF;
  IF OLD.provider IN ('braintree', 'adyen') AND OLD.kind = 'sale' AND OLD.status = 'succeeded'
      AND (OLD.provider_payment_id IS NULL OR OLD.provider_payment_id IS NOT DISTINCT FROM OLD.provider_session_id)
      AND NEW.provider_payment_id IS NOT NULL AND NEW.provider_payment_id IS DISTINCT FROM OLD.provider_session_id
      AND NEW.provider_payment_id IS DISTINCT FROM NEW.provider_session_id THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'immutable_column: %.provider_payment_id', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END $$;

CREATE OR REPLACE TRIGGER cm__sale_payment_immutable BEFORE UPDATE OF provider_payment_id ON base.cm__payment_transactions
  FOR EACH ROW WHEN (OLD.provider_payment_id IS DISTINCT FROM NEW.provider_payment_id)
  EXECUTE FUNCTION base.cm__guard_sale_payment();

CREATE OR REPLACE TRIGGER cm__payment_provider_session_immutable BEFORE UPDATE OF provider_session_id ON base.cm__payment_transactions
  FOR EACH ROW WHEN (OLD.provider_session_id IS NOT NULL AND NEW.provider_session_id IS DISTINCT FROM OLD.provider_session_id)
  EXECUTE FUNCTION base.refuse_column_change('provider_session_id');

-- A late session must not turn a promoted payment back into a promotable placeholder.
CREATE OR REPLACE TRIGGER cm__payment_session_collision BEFORE UPDATE OF provider_session_id ON base.cm__payment_transactions
  FOR EACH ROW WHEN (OLD.provider IN ('braintree', 'adyen') AND OLD.provider_session_id IS NULL
    AND NEW.provider_session_id = OLD.provider_payment_id)
  EXECUTE FUNCTION base.refuse_column_change('provider_session_id');

CREATE OR REPLACE TRIGGER cm__payment_transactions_immutable BEFORE UPDATE ON base.cm__payment_transactions
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','order_id','kind','status','amount_minor','currency',
    'provider_currency','stripe_object_id','provider_event_id','created_at','provider');

CREATE OR REPLACE TRIGGER cm__payment_transactions_route_immutable BEFORE UPDATE ON base.cm__payment_transactions
  FOR EACH ROW WHEN (
    (OLD.provider_account_id IS NOT NULL AND NEW.provider_account_id IS DISTINCT FROM OLD.provider_account_id)
    OR (OLD.merchant_account_id IS NOT NULL AND NEW.merchant_account_id IS DISTINCT FROM OLD.merchant_account_id)
    OR (OLD.provider_object_id IS NOT NULL AND NEW.provider_object_id IS DISTINCT FROM OLD.provider_object_id)
    OR (OLD.provider_charge_id IS NOT NULL AND NEW.provider_charge_id IS DISTINCT FROM OLD.provider_charge_id))
  EXECUTE FUNCTION base.refuse_column_change('provider_account_id','merchant_account_id','provider_object_id','provider_charge_id');

CREATE OR REPLACE TRIGGER cm__provider_payouts_livemode_immutable BEFORE UPDATE OF livemode ON base.cm__provider_payouts
  FOR EACH ROW WHEN (OLD.livemode IS DISTINCT FROM NEW.livemode)
  EXECUTE FUNCTION base.refuse_column_change('livemode');
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__order_money_entries', 'cm_ome_tender_domain',
      $def$CHECK (tender IS NULL OR (tender = ANY (ARRAY['stripe'::text, 'gift_card'::text, 'manual'::text, 'braintree'::text, 'adyen'::text])))$def$)
     OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__order_money_entries'::regclass AND conname = 'cm_ome_tender_domain' AND convalidated) THEN
    RAISE EXCEPTION 'Missing validated cm_ome_tender_domain';
  END IF;
  IF NOT pg_temp.cm_needs_constraint('base.cm__order_money_entries', 'cm__order_money_entries_tender_check',
      $def$CHECK (tender = ANY (ARRAY['stripe'::text, 'gift_card'::text, 'manual'::text]))$def$) THEN
    ALTER TABLE base.cm__order_money_entries DROP CONSTRAINT cm__order_money_entries_tender_check;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__payment_transactions', 'cm_payment_txn_provider_domain')
     AND pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_payment_txn_provider_domain',
      $def$CHECK ((provider = ANY (ARRAY['stripe'::text, 'braintree'::text, 'adyen'::text])) AND gift_card_id IS NULL AND kind <> 'manual'::text OR provider = 'gift_card'::text AND gift_card_id IS NOT NULL AND kind <> 'manual'::text OR provider = 'manual'::text AND gift_card_id IS NULL AND kind = 'manual'::text AND status = 'succeeded'::text)$def$) THEN
    ALTER TABLE base.cm__payment_transactions ADD CONSTRAINT cm_payment_txn_provider_domain
      CHECK ((provider IN ('stripe', 'braintree', 'adyen') AND gift_card_id IS NULL AND kind <> 'manual')
        OR (provider = 'gift_card' AND gift_card_id IS NOT NULL AND kind <> 'manual')
        OR (provider = 'manual' AND gift_card_id IS NULL AND kind = 'manual' AND status = 'succeeded')) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__payment_transactions', 'cm_payment_txn_provider_domain') THEN
    EXECUTE 'ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_payment_txn_provider_domain';
  END IF;
END $$;
DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__payment_transactions', 'cm_payment_txn_provider_domain') THEN
    IF pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_payment_txn_provider_domain',
        $def$CHECK ((provider = ANY (ARRAY['stripe'::text, 'braintree'::text, 'adyen'::text])) AND gift_card_id IS NULL AND kind <> 'manual'::text OR provider = 'gift_card'::text AND gift_card_id IS NOT NULL AND kind <> 'manual'::text OR provider = 'manual'::text AND gift_card_id IS NULL AND kind = 'manual'::text AND status = 'succeeded'::text)$def$)
       OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__payment_transactions'::regclass AND conname = 'cm_payment_txn_provider_domain' AND convalidated) THEN
      RAISE EXCEPTION 'Missing validated cm_payment_txn_provider_domain';
    END IF;
  END IF;
  IF NOT pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm__payment_transactions_check',
      $def$CHECK (provider = 'stripe'::text AND gift_card_id IS NULL AND kind <> 'manual'::text OR provider = 'gift_card'::text AND gift_card_id IS NOT NULL AND kind <> 'manual'::text OR provider = 'manual'::text AND gift_card_id IS NULL AND kind = 'manual'::text AND status = 'succeeded'::text)$def$) THEN
    ALTER TABLE base.cm__payment_transactions DROP CONSTRAINT cm__payment_transactions_check;
  END IF;
END $$;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_discounts', 'cm_discount_active_coupon',
      $def$CHECK (status <> 'active'::text OR (billing_engine = 'archway_mit'::text) IS TRUE OR stripe_coupon_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__subscription_discounts ADD CONSTRAINT cm_discount_active_coupon
      CHECK (status <> 'active' OR (billing_engine = 'archway_mit') IS TRUE OR stripe_coupon_id IS NOT NULL) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_discounts VALIDATE CONSTRAINT cm_discount_active_coupon;
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_discounts', 'cm_discount_active_coupon',
      $def$CHECK (status <> 'active'::text OR (billing_engine = 'archway_mit'::text) IS TRUE OR stripe_coupon_id IS NOT NULL)$def$)
     OR NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__subscription_discounts'::regclass AND conname = 'cm_discount_active_coupon' AND convalidated) THEN
    RAISE EXCEPTION 'Missing validated cm_discount_active_coupon';
  END IF;
  IF NOT pg_temp.cm_needs_constraint('base.cm__subscription_discounts', 'cm__subscription_discounts_check2',
      $def$CHECK (status <> 'active'::text OR stripe_coupon_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__subscription_discounts DROP CONSTRAINT cm__subscription_discounts_check2;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__orders', 'cm_required_checkout_session_id')
     AND pg_temp.cm_needs_constraint('base.cm__orders', 'cm_required_checkout_session_id',
      $def$CHECK (
CASE
    WHEN ((payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) OR mit_claim_id IS NOT NULL) IS TRUE THEN provider_session_id IS NOT NULL OR provider_payment_id IS NOT NULL OR mit_claim_id IS NOT NULL
    ELSE stripe_checkout_session_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_required_checkout_session_id
      CHECK (CASE WHEN (payment_provider IN ('braintree', 'adyen') OR mit_claim_id IS NOT NULL) IS TRUE THEN (provider_session_id IS NOT NULL OR provider_payment_id IS NOT NULL OR mit_claim_id IS NOT NULL)
             ELSE stripe_checkout_session_id IS NOT NULL END) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__orders', 'cm_required_checkout_session_id') THEN
    EXECUTE 'ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_required_checkout_session_id';
  END IF;
END $$;
ALTER TABLE base.cm__orders ALTER COLUMN stripe_checkout_session_id DROP NOT NULL;

DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__orders', 'cm_required_amount_total_minor')
     AND pg_temp.cm_needs_constraint('base.cm__orders', 'cm_required_amount_total_minor',
      $def$CHECK (
CASE
    WHEN (payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS TRUE THEN provider_amount_total_minor IS NOT NULL
    ELSE stripe_amount_total_minor IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_required_amount_total_minor
      CHECK (CASE WHEN (payment_provider IN ('braintree', 'adyen')) IS TRUE THEN provider_amount_total_minor IS NOT NULL
             ELSE stripe_amount_total_minor IS NOT NULL END) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__orders', 'cm_required_amount_total_minor') THEN
    EXECUTE 'ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_required_amount_total_minor';
  END IF;
END $$;
ALTER TABLE base.cm__orders ALTER COLUMN stripe_amount_total_minor DROP NOT NULL;

DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__payment_transactions', 'cm_required_object_id')
     AND pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_required_object_id',
      $def$CHECK (
CASE
    WHEN (provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS TRUE THEN provider_object_id IS NOT NULL
    ELSE stripe_object_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__payment_transactions ADD CONSTRAINT cm_required_object_id
      CHECK (CASE WHEN (provider IN ('braintree', 'adyen')) IS TRUE THEN provider_object_id IS NOT NULL
             ELSE stripe_object_id IS NOT NULL END) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__payment_transactions', 'cm_required_object_id') THEN
    EXECUTE 'ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_required_object_id';
  END IF;
END $$;
ALTER TABLE base.cm__payment_transactions ALTER COLUMN stripe_object_id DROP NOT NULL;

DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__disputes', 'cm_required_dispute_id')
     AND pg_temp.cm_needs_constraint('base.cm__disputes', 'cm_required_dispute_id',
      $def$CHECK (
CASE
    WHEN (payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS TRUE THEN provider_dispute_id IS NOT NULL
    ELSE stripe_dispute_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__disputes ADD CONSTRAINT cm_required_dispute_id
      CHECK (CASE WHEN (payment_provider IN ('braintree', 'adyen')) IS TRUE THEN provider_dispute_id IS NOT NULL
             ELSE stripe_dispute_id IS NOT NULL END) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__disputes', 'cm_required_dispute_id') THEN
    EXECUTE 'ALTER TABLE base.cm__disputes VALIDATE CONSTRAINT cm_required_dispute_id';
  END IF;
END $$;
ALTER TABLE base.cm__disputes ALTER COLUMN stripe_dispute_id DROP NOT NULL;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_contracts', 'cm_required_subscription_id',
      $def$CHECK (billing_engine = 'archway_mit'::text OR stripe_subscription_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__subscription_contracts ADD CONSTRAINT cm_required_subscription_id
      CHECK (billing_engine = 'archway_mit' OR stripe_subscription_id IS NOT NULL) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_contracts VALIDATE CONSTRAINT cm_required_subscription_id;
ALTER TABLE base.cm__subscription_contracts ALTER COLUMN stripe_subscription_id DROP NOT NULL;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_billing_attempts', 'cm_required_invoice_id',
      $def$CHECK (
CASE
    WHEN (billing_engine = 'archway_mit'::text) IS TRUE THEN cycle_charge_id IS NOT NULL
    ELSE stripe_invoice_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__subscription_billing_attempts ADD CONSTRAINT cm_required_invoice_id
      CHECK (CASE WHEN (billing_engine = 'archway_mit') IS TRUE THEN cycle_charge_id IS NOT NULL
             ELSE stripe_invoice_id IS NOT NULL END) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_billing_attempts VALIDATE CONSTRAINT cm_required_invoice_id;
ALTER TABLE base.cm__subscription_billing_attempts ALTER COLUMN stripe_invoice_id DROP NOT NULL;

DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__customer_payment_methods', 'cm_required_payment_method_id')
     AND pg_temp.cm_needs_constraint('base.cm__customer_payment_methods', 'cm_required_payment_method_id',
      $def$CHECK (
CASE
    WHEN (payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS TRUE THEN provider_payment_method_id IS NOT NULL
    ELSE stripe_payment_method_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__customer_payment_methods ADD CONSTRAINT cm_required_payment_method_id
      CHECK (CASE WHEN (payment_provider IN ('braintree', 'adyen')) IS TRUE THEN provider_payment_method_id IS NOT NULL
             ELSE stripe_payment_method_id IS NOT NULL END) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__customer_payment_methods', 'cm_required_payment_method_id') THEN
    EXECUTE 'ALTER TABLE base.cm__customer_payment_methods VALIDATE CONSTRAINT cm_required_payment_method_id';
  END IF;
END $$;
ALTER TABLE base.cm__customer_payment_methods ALTER COLUMN stripe_payment_method_id DROP NOT NULL;

DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__customer_payment_methods', 'cm_required_customer_id')
     AND pg_temp.cm_needs_constraint('base.cm__customer_payment_methods', 'cm_required_customer_id',
      $def$CHECK (
CASE
    WHEN (payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS TRUE THEN provider_customer_id IS NOT NULL
    ELSE stripe_customer_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__customer_payment_methods ADD CONSTRAINT cm_required_customer_id
      CHECK (CASE WHEN (payment_provider IN ('braintree', 'adyen')) IS TRUE THEN provider_customer_id IS NOT NULL
             ELSE stripe_customer_id IS NOT NULL END) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__customer_payment_methods', 'cm_required_customer_id') THEN
    EXECUTE 'ALTER TABLE base.cm__customer_payment_methods VALIDATE CONSTRAINT cm_required_customer_id';
  END IF;
END $$;
ALTER TABLE base.cm__customer_payment_methods ALTER COLUMN stripe_customer_id DROP NOT NULL;

DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__payment_attempts', 'cm_required_payment_intent_id')
     AND pg_temp.cm_needs_constraint('base.cm__payment_attempts', 'cm_required_payment_intent_id',
      $def$CHECK (
CASE
    WHEN (payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS TRUE THEN provider_payment_id IS NOT NULL
    ELSE stripe_payment_intent_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__payment_attempts ADD CONSTRAINT cm_required_payment_intent_id
      CHECK (CASE WHEN (payment_provider IN ('braintree', 'adyen')) IS TRUE THEN provider_payment_id IS NOT NULL
             ELSE stripe_payment_intent_id IS NOT NULL END) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__payment_attempts', 'cm_required_payment_intent_id') THEN
    EXECUTE 'ALTER TABLE base.cm__payment_attempts VALIDATE CONSTRAINT cm_required_payment_intent_id';
  END IF;
END $$;
ALTER TABLE base.cm__payment_attempts ALTER COLUMN stripe_payment_intent_id DROP NOT NULL;

DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__refund_plans', 'cm_required_minor')
     AND pg_temp.cm_needs_constraint('base.cm__refund_plans', 'cm_required_minor',
      $def$CHECK (
CASE
    WHEN (payment_provider = ANY (ARRAY['braintree'::text, 'adyen'::text])) IS TRUE THEN provider_minor IS NOT NULL
    ELSE stripe_minor IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__refund_plans ADD CONSTRAINT cm_required_minor
      CHECK (CASE WHEN (payment_provider IN ('braintree', 'adyen')) IS TRUE THEN provider_minor IS NOT NULL
             ELSE stripe_minor IS NOT NULL END) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF NOT pg_temp.cm_superseded('base.cm__refund_plans', 'cm_required_minor') THEN
    EXECUTE 'ALTER TABLE base.cm__refund_plans VALIDATE CONSTRAINT cm_required_minor';
  END IF;
END $$;
ALTER TABLE base.cm__refund_plans ALTER COLUMN stripe_minor DROP NOT NULL;

RESET lock_timeout;
