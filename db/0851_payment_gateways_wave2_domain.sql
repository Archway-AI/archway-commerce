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
  IF pg_temp.cm_needs_constraint('base.cm__payment_accounts', 'cm_payment_account_provider_domain',
      $def$CHECK (payment_provider = ANY (ARRAY['stripe'::text, 'braintree'::text, 'adyen'::text, 'nmi'::text, 'authorizenet'::text]))$def$) THEN
    ALTER TABLE base.cm__payment_accounts ADD CONSTRAINT cm_payment_account_provider_domain
      CHECK (payment_provider IN ('stripe', 'braintree', 'adyen', 'nmi', 'authorizenet')) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_accounts VALIDATE CONSTRAINT cm_payment_account_provider_domain;
DO $$
BEGIN
  IF NOT pg_temp.cm_needs_constraint('base.cm__payment_accounts', 'cm__payment_accounts_payment_provider_check',
      $def$CHECK (payment_provider = ANY (ARRAY['stripe'::text, 'braintree'::text, 'adyen'::text]))$def$) THEN
    ALTER TABLE base.cm__payment_accounts DROP CONSTRAINT cm__payment_accounts_payment_provider_check;
  END IF;
END $$;

-- Require complete routes before relaxing any transaction or identity check.
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkouts_complete_w2',
      $def$CHECK ((payment_provider <> 'stripe'::text) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkouts_complete_w2
      CHECK ((payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkouts_complete_w2;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_orders_complete_w2',
      $def$CHECK ((payment_provider <> 'stripe'::text) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_orders_complete_w2
      CHECK ((payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_orders_complete_w2;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_payment_transactions_complete_w2',
      $def$CHECK ((provider <> ALL (ARRAY['stripe'::text, 'gift_card'::text, 'manual'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__payment_transactions ADD CONSTRAINT cm_payment_transactions_complete_w2
      CHECK ((provider NOT IN ('stripe', 'gift_card', 'manual')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_payment_transactions_complete_w2;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__refunds', 'cm_refunds_complete_w2',
      $def$CHECK ((payment_provider <> 'stripe'::text) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__refunds ADD CONSTRAINT cm_refunds_complete_w2
      CHECK ((payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__refunds VALIDATE CONSTRAINT cm_refunds_complete_w2;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__refund_plans', 'cm_refund_plans_complete_w2',
      $def$CHECK ((payment_provider <> 'stripe'::text) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__refund_plans ADD CONSTRAINT cm_refund_plans_complete_w2
      CHECK ((payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__refund_plans VALIDATE CONSTRAINT cm_refund_plans_complete_w2;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__disputes', 'cm_disputes_complete_w2',
      $def$CHECK ((payment_provider <> 'stripe'::text) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__disputes ADD CONSTRAINT cm_disputes_complete_w2
      CHECK ((payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__disputes VALIDATE CONSTRAINT cm_disputes_complete_w2;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_attempts', 'cm_payment_attempts_complete_w2',
      $def$CHECK ((payment_provider <> 'stripe'::text) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__payment_attempts ADD CONSTRAINT cm_payment_attempts_complete_w2
      CHECK ((payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_attempts VALIDATE CONSTRAINT cm_payment_attempts_complete_w2;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__return_settlements', 'cm_return_settlements_complete_w2',
      $def$CHECK ((payment_provider <> 'stripe'::text) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__return_settlements ADD CONSTRAINT cm_return_settlements_complete_w2
      CHECK ((payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__return_settlements VALIDATE CONSTRAINT cm_return_settlements_complete_w2;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__draft_orders', 'cm_draft_orders_complete_w2',
      $def$CHECK ((payment_provider <> 'stripe'::text) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__draft_orders ADD CONSTRAINT cm_draft_orders_complete_w2
      CHECK ((payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__draft_orders VALIDATE CONSTRAINT cm_draft_orders_complete_w2;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_cycle_charges', 'cm_subscription_cycle_charges_complete_w2',
      $def$CHECK ((payment_provider <> 'stripe'::text) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__subscription_cycle_charges ADD CONSTRAINT cm_subscription_cycle_charges_complete_w2
      CHECK ((payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_cycle_charges VALIDATE CONSTRAINT cm_subscription_cycle_charges_complete_w2;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_billing_attempts', 'cm_subscription_billing_attempts_complete_w2',
      $def$CHECK ((payment_provider <> 'stripe'::text) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__subscription_billing_attempts ADD CONSTRAINT cm_subscription_billing_attempts_complete_w2
      CHECK ((payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_billing_attempts VALIDATE CONSTRAINT cm_subscription_billing_attempts_complete_w2;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__agent_payment_attempts', 'cm_agent_payment_attempts_complete_w2',
      $def$CHECK ((payment_provider <> 'stripe'::text) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__agent_payment_attempts ADD CONSTRAINT cm_agent_payment_attempts_complete_w2
      CHECK ((payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__agent_payment_attempts VALIDATE CONSTRAINT cm_agent_payment_attempts_complete_w2;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__customer_payment_methods', 'cm_customer_payment_methods_complete_w2',
      $def$CHECK ((payment_provider <> 'stripe'::text) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__customer_payment_methods ADD CONSTRAINT cm_customer_payment_methods_complete_w2
      CHECK ((payment_provider <> 'stripe') IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__customer_payment_methods VALIDATE CONSTRAINT cm_customer_payment_methods_complete_w2;

-- Validate each replacement before retiring its predecessor.
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_required_checkout_session_id_w2',
      $def$CHECK (
CASE
    WHEN (payment_provider <> 'stripe'::text OR mit_claim_id IS NOT NULL) IS TRUE THEN provider_session_id IS NOT NULL OR provider_payment_id IS NOT NULL OR mit_claim_id IS NOT NULL
    ELSE stripe_checkout_session_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_required_checkout_session_id_w2
      CHECK (CASE WHEN (payment_provider <> 'stripe' OR mit_claim_id IS NOT NULL) IS TRUE THEN (provider_session_id IS NOT NULL OR provider_payment_id IS NOT NULL OR mit_claim_id IS NOT NULL)
             ELSE stripe_checkout_session_id IS NOT NULL END) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_required_checkout_session_id_w2;
ALTER TABLE base.cm__orders DROP CONSTRAINT IF EXISTS cm_required_checkout_session_id;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_required_amount_total_minor_w2',
      $def$CHECK (
CASE
    WHEN (payment_provider <> 'stripe'::text) IS TRUE THEN provider_amount_total_minor IS NOT NULL
    ELSE stripe_amount_total_minor IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_required_amount_total_minor_w2
      CHECK (CASE WHEN (payment_provider <> 'stripe') IS TRUE THEN provider_amount_total_minor IS NOT NULL
             ELSE stripe_amount_total_minor IS NOT NULL END) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_required_amount_total_minor_w2;
ALTER TABLE base.cm__orders DROP CONSTRAINT IF EXISTS cm_required_amount_total_minor;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_payment_txn_provider_domain_w2',
      $def$CHECK ((provider <> ALL (ARRAY['gift_card'::text, 'manual'::text])) AND gift_card_id IS NULL AND kind <> 'manual'::text OR provider = 'gift_card'::text AND gift_card_id IS NOT NULL AND kind <> 'manual'::text OR provider = 'manual'::text AND gift_card_id IS NULL AND kind = 'manual'::text AND status = 'succeeded'::text)$def$) THEN
    ALTER TABLE base.cm__payment_transactions ADD CONSTRAINT cm_payment_txn_provider_domain_w2
      CHECK ((provider NOT IN ('gift_card', 'manual') AND gift_card_id IS NULL AND kind <> 'manual')
        OR (provider = 'gift_card' AND gift_card_id IS NOT NULL AND kind <> 'manual')
        OR (provider = 'manual' AND gift_card_id IS NULL AND kind = 'manual' AND status = 'succeeded')) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_payment_txn_provider_domain_w2;
ALTER TABLE base.cm__payment_transactions DROP CONSTRAINT IF EXISTS cm_payment_txn_provider_domain;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_required_object_id_w2',
      $def$CHECK (
CASE
    WHEN (provider <> ALL (ARRAY['stripe'::text, 'gift_card'::text, 'manual'::text])) IS TRUE THEN provider_object_id IS NOT NULL
    ELSE stripe_object_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__payment_transactions ADD CONSTRAINT cm_required_object_id_w2
      CHECK (CASE WHEN (provider NOT IN ('stripe', 'gift_card', 'manual')) IS TRUE THEN provider_object_id IS NOT NULL
             ELSE stripe_object_id IS NOT NULL END) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_required_object_id_w2;
ALTER TABLE base.cm__payment_transactions DROP CONSTRAINT IF EXISTS cm_required_object_id;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__refund_plans', 'cm_required_minor_w2',
      $def$CHECK (
CASE
    WHEN (payment_provider <> 'stripe'::text) IS TRUE THEN provider_minor IS NOT NULL
    ELSE stripe_minor IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__refund_plans ADD CONSTRAINT cm_required_minor_w2
      CHECK (CASE WHEN (payment_provider <> 'stripe') IS TRUE THEN provider_minor IS NOT NULL
             ELSE stripe_minor IS NOT NULL END) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__refund_plans VALIDATE CONSTRAINT cm_required_minor_w2;
ALTER TABLE base.cm__refund_plans DROP CONSTRAINT IF EXISTS cm_required_minor;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__disputes', 'cm_required_dispute_id_w2',
      $def$CHECK (
CASE
    WHEN (payment_provider <> 'stripe'::text) IS TRUE THEN provider_dispute_id IS NOT NULL
    ELSE stripe_dispute_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__disputes ADD CONSTRAINT cm_required_dispute_id_w2
      CHECK (CASE WHEN (payment_provider <> 'stripe') IS TRUE THEN provider_dispute_id IS NOT NULL
             ELSE stripe_dispute_id IS NOT NULL END) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__disputes VALIDATE CONSTRAINT cm_required_dispute_id_w2;
ALTER TABLE base.cm__disputes DROP CONSTRAINT IF EXISTS cm_required_dispute_id;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_attempts', 'cm_required_payment_intent_id_w2',
      $def$CHECK (
CASE
    WHEN (payment_provider <> 'stripe'::text) IS TRUE THEN provider_payment_id IS NOT NULL
    ELSE stripe_payment_intent_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__payment_attempts ADD CONSTRAINT cm_required_payment_intent_id_w2
      CHECK (CASE WHEN (payment_provider <> 'stripe') IS TRUE THEN provider_payment_id IS NOT NULL
             ELSE stripe_payment_intent_id IS NOT NULL END) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_attempts VALIDATE CONSTRAINT cm_required_payment_intent_id_w2;
ALTER TABLE base.cm__payment_attempts DROP CONSTRAINT IF EXISTS cm_required_payment_intent_id;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__customer_payment_methods', 'cm_required_payment_method_id_w2',
      $def$CHECK (
CASE
    WHEN (payment_provider <> 'stripe'::text) IS TRUE THEN provider_payment_method_id IS NOT NULL
    ELSE stripe_payment_method_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__customer_payment_methods ADD CONSTRAINT cm_required_payment_method_id_w2
      CHECK (CASE WHEN (payment_provider <> 'stripe') IS TRUE THEN provider_payment_method_id IS NOT NULL
             ELSE stripe_payment_method_id IS NOT NULL END) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__customer_payment_methods VALIDATE CONSTRAINT cm_required_payment_method_id_w2;
ALTER TABLE base.cm__customer_payment_methods DROP CONSTRAINT IF EXISTS cm_required_payment_method_id;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__customer_payment_methods', 'cm_required_customer_id_w2',
      $def$CHECK (
CASE
    WHEN (payment_provider <> 'stripe'::text) IS TRUE THEN provider_customer_id IS NOT NULL
    ELSE stripe_customer_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__customer_payment_methods ADD CONSTRAINT cm_required_customer_id_w2
      CHECK (CASE WHEN (payment_provider <> 'stripe') IS TRUE THEN provider_customer_id IS NOT NULL
             ELSE stripe_customer_id IS NOT NULL END) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__customer_payment_methods VALIDATE CONSTRAINT cm_required_customer_id_w2;
ALTER TABLE base.cm__customer_payment_methods DROP CONSTRAINT IF EXISTS cm_required_customer_id;

CREATE OR REPLACE FUNCTION base.cm__routed_money_timeline_rows(p_org uuid DEFAULT NULL, p_order uuid DEFAULT NULL)
RETURNS TABLE (org_id uuid, order_id uuid, kind text, id uuid, seq bigint, asked bigint, first boolean) LANGUAGE sql STABLE AS $fn$
  SELECT e.org_id, e.order_id, 'edit' AS kind, e.id, e.write_seq AS seq, null::bigint AS asked, false AS first FROM base.cm__order_edits e
    WHERE ($1::uuid IS NULL OR e.org_id = $1::uuid) AND ($2::uuid IS NULL OR e.order_id = $2::uuid)
  UNION ALL
  SELECT f.org_id, f.order_id, 'refund', f.id, f.write_seq, null::bigint, false FROM base.cm__refunds f
    WHERE ($1::uuid IS NULL OR f.org_id = $1::uuid) AND ($2::uuid IS NULL OR f.order_id = $2::uuid)
  UNION ALL
  SELECT p.org_id, p.order_id, 'payment', p.id, (to_jsonb(p) ->> 'write_seq')::bigint, null::bigint,
      coalesce((p.provider = 'stripe' AND (p.stripe_object_id IN (o.stripe_payment_intent_id, o.stripe_checkout_session_id)
          OR p.stripe_session_id = o.stripe_checkout_session_id))
        OR (p.provider = 'stripe' AND p.stripe_object_id = o.stripe_invoice_id AND o.stripe_checkout_session_id = 'invoice:' || o.stripe_invoice_id)
        OR (p.provider NOT IN ('gift_card', 'manual') AND p.provider = o.payment_provider
          AND p.provider_account_id IS NOT NULL AND p.provider_account_id = o.provider_account_id
          AND p.merchant_account_id = o.merchant_account_id AND (
            (o.provider_payment_id IS NOT NULL AND (p.provider_payment_id = o.provider_payment_id OR p.provider_object_id = o.provider_payment_id))
            OR (o.provider_session_id IS NOT NULL AND (p.provider_session_id = o.provider_session_id OR p.provider_object_id = o.provider_session_id))
            OR EXISTS (SELECT FROM base.cm__subscription_cycle_charges c
              WHERE c.org_id = o.org_id AND c.id = o.mit_claim_id AND c.billing_engine = 'archway_mit'
                AND c.payment_provider = o.payment_provider AND c.provider_account_id = o.provider_account_id
                AND c.merchant_account_id = o.merchant_account_id
                AND c.provider_payment_id IN (p.provider_payment_id, p.provider_object_id))))
        OR (p.provider = 'gift_card' AND p.provider_event_id = o.checkout_id::text)
        OR (o.source = 'shopify' AND p.stripe_object_id = 'shopify:' || o.source_id || ':sale'), false)
    FROM base.cm__payment_transactions p JOIN base.cm__orders o ON o.org_id = p.org_id AND o.id = p.order_id
    WHERE p.status = 'succeeded' AND p.kind IN ('sale', 'capture', 'manual')
      AND ($1::uuid IS NULL OR p.org_id = $1::uuid) AND ($2::uuid IS NULL OR p.order_id = $2::uuid)
  UNION ALL
  SELECT o.org_id, o.id, 'Base refund request', q.id, (to_jsonb(q) ->> 'write_seq')::bigint, (to_jsonb(q) ->> 'asked_seq')::bigint, false
    FROM base.cm__gov_requests q JOIN base.cm__orders o ON o.org_id = q.org_id
      AND (CASE WHEN q.params ->> 'idOrNumber' ~ '^[0-9]{1,9}$' THEN 'n:' || ltrim(q.params ->> 'idOrNumber', '0')
            WHEN q.params ->> 'idOrNumber' ~ '^[0-9]{10,18}$' THEN 'l:' || ltrim(q.params ->> 'idOrNumber', '0')
            ELSE 'u:' || lower(q.params ->> 'idOrNumber') END) IN ('u:' || o.id, 'n:' || o.number, 'l:' || o.legacy_id)
    WHERE q.action = 'cm.payment.refund' AND q.executor = 'base' AND q.status IN ('pending', 'approved', 'outcome_unknown', 'closed', 'executed')
      AND ($1::uuid IS NULL OR q.org_id = $1::uuid) AND ($2::uuid IS NULL OR o.id = $2::uuid)
$fn$;

RESET lock_timeout;
