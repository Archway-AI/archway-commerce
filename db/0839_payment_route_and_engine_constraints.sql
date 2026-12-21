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

-- Keep each ADD in its own transaction. A restart can resume at VALIDATE
-- after a timeout without taking the stronger ADD lock again.
DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__shops', 'cm_shop_default_payment_fk',
      'FOREIGN KEY (org_id, default_payment_provider, default_payment_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__shops ADD CONSTRAINT cm_shop_default_payment_fk
      FOREIGN KEY (org_id, default_payment_provider, default_payment_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__shops VALIDATE CONSTRAINT cm_shop_default_payment_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__shops', 'cm_shop_default_payment_pair',
      'CHECK (num_nonnulls(default_payment_provider, default_payment_account_id) = ANY (ARRAY[0, 2]))') THEN
    ALTER TABLE base.cm__shops ADD CONSTRAINT cm_shop_default_payment_pair
      CHECK (num_nonnulls(default_payment_provider, default_payment_account_id) IN (0, 2)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__shops VALIDATE CONSTRAINT cm_shop_default_payment_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__shops', 'cm_shop_wallet_payment_fk',
      'FOREIGN KEY (org_id, wallet_payment_provider, wallet_payment_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__shops ADD CONSTRAINT cm_shop_wallet_payment_fk
      FOREIGN KEY (org_id, wallet_payment_provider, wallet_payment_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__shops VALIDATE CONSTRAINT cm_shop_wallet_payment_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__shops', 'cm_shop_wallet_payment_pair',
      'CHECK (num_nonnulls(wallet_payment_provider, wallet_payment_account_id) = ANY (ARRAY[0, 2]))') THEN
    ALTER TABLE base.cm__shops ADD CONSTRAINT cm_shop_wallet_payment_pair
      CHECK (num_nonnulls(wallet_payment_provider, wallet_payment_account_id) IN (0, 2)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__shops VALIDATE CONSTRAINT cm_shop_wallet_payment_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__shops', 'cm_shop_tax_fk',
      'FOREIGN KEY (org_id, tax_provider, tax_account_id) REFERENCES base.cm__tax_accounts(org_id, tax_provider, id)') THEN
    ALTER TABLE base.cm__shops ADD CONSTRAINT cm_shop_tax_fk
      FOREIGN KEY (org_id, tax_provider, tax_account_id)
      REFERENCES base.cm__tax_accounts (org_id, tax_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__shops VALIDATE CONSTRAINT cm_shop_tax_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__shops', 'cm_shop_tax_pair',
      'CHECK (num_nonnulls(tax_provider, tax_account_id) = ANY (ARRAY[0, 2]))') THEN
    ALTER TABLE base.cm__shops ADD CONSTRAINT cm_shop_tax_pair
      CHECK (num_nonnulls(tax_provider, tax_account_id) IN (0, 2)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__shops VALIDATE CONSTRAINT cm_shop_tax_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__checkouts', 'cm_checkout_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm_checkout_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm_checkout_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_order_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_order_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_order_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_order_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_order_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_order_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__draft_orders', 'cm_draft_order_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__draft_orders ADD CONSTRAINT cm_draft_order_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__draft_orders VALIDATE CONSTRAINT cm_draft_order_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__draft_orders', 'cm_draft_order_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__draft_orders ADD CONSTRAINT cm_draft_order_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__draft_orders VALIDATE CONSTRAINT cm_draft_order_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__draft_orders', 'cm_draft_order_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__draft_orders ADD CONSTRAINT cm_draft_order_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__draft_orders VALIDATE CONSTRAINT cm_draft_order_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_payment_transaction_route_fk',
      'FOREIGN KEY (org_id, provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__payment_transactions ADD CONSTRAINT cm_payment_transaction_route_fk
      FOREIGN KEY (org_id, provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_payment_transaction_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_payment_transaction_merchant_fk',
      'FOREIGN KEY (org_id, provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__payment_transactions ADD CONSTRAINT cm_payment_transaction_merchant_fk
      FOREIGN KEY (org_id, provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_payment_transaction_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_payment_transaction_route_pair',
      'CHECK (num_nonnulls(provider_account_id, merchant_account_id) = ANY (ARRAY[0, 2]))') THEN
    ALTER TABLE base.cm__payment_transactions ADD CONSTRAINT cm_payment_transaction_route_pair
      CHECK (num_nonnulls(provider_account_id, merchant_account_id) IN (0, 2)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_payment_transaction_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_attempts', 'cm_payment_attempt_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__payment_attempts ADD CONSTRAINT cm_payment_attempt_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_attempts VALIDATE CONSTRAINT cm_payment_attempt_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_attempts', 'cm_payment_attempt_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__payment_attempts ADD CONSTRAINT cm_payment_attempt_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_attempts VALIDATE CONSTRAINT cm_payment_attempt_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_attempts', 'cm_payment_attempt_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__payment_attempts ADD CONSTRAINT cm_payment_attempt_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__payment_attempts VALIDATE CONSTRAINT cm_payment_attempt_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__refunds', 'cm_refund_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__refunds ADD CONSTRAINT cm_refund_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__refunds VALIDATE CONSTRAINT cm_refund_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__refunds', 'cm_refund_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__refunds ADD CONSTRAINT cm_refund_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__refunds VALIDATE CONSTRAINT cm_refund_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__refunds', 'cm_refund_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__refunds ADD CONSTRAINT cm_refund_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__refunds VALIDATE CONSTRAINT cm_refund_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__refund_plans', 'cm_refund_plan_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__refund_plans ADD CONSTRAINT cm_refund_plan_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__refund_plans VALIDATE CONSTRAINT cm_refund_plan_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__refund_plans', 'cm_refund_plan_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__refund_plans ADD CONSTRAINT cm_refund_plan_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__refund_plans VALIDATE CONSTRAINT cm_refund_plan_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__refund_plans', 'cm_refund_plan_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__refund_plans ADD CONSTRAINT cm_refund_plan_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__refund_plans VALIDATE CONSTRAINT cm_refund_plan_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__disputes', 'cm_dispute_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__disputes ADD CONSTRAINT cm_dispute_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__disputes VALIDATE CONSTRAINT cm_dispute_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__disputes', 'cm_dispute_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__disputes ADD CONSTRAINT cm_dispute_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__disputes VALIDATE CONSTRAINT cm_dispute_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__disputes', 'cm_dispute_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__disputes ADD CONSTRAINT cm_dispute_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__disputes VALIDATE CONSTRAINT cm_dispute_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__return_settlements', 'cm_return_settlement_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__return_settlements ADD CONSTRAINT cm_return_settlement_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__return_settlements VALIDATE CONSTRAINT cm_return_settlement_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__return_settlements', 'cm_return_settlement_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__return_settlements ADD CONSTRAINT cm_return_settlement_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__return_settlements VALIDATE CONSTRAINT cm_return_settlement_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__return_settlements', 'cm_return_settlement_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__return_settlements ADD CONSTRAINT cm_return_settlement_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__return_settlements VALIDATE CONSTRAINT cm_return_settlement_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__agent_payment_attempts', 'cm_agent_payment_attempt_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__agent_payment_attempts ADD CONSTRAINT cm_agent_payment_attempt_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__agent_payment_attempts VALIDATE CONSTRAINT cm_agent_payment_attempt_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__agent_payment_attempts', 'cm_agent_payment_attempt_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__agent_payment_attempts ADD CONSTRAINT cm_agent_payment_attempt_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__agent_payment_attempts VALIDATE CONSTRAINT cm_agent_payment_attempt_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__agent_payment_attempts', 'cm_agent_payment_attempt_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__agent_payment_attempts ADD CONSTRAINT cm_agent_payment_attempt_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__agent_payment_attempts VALIDATE CONSTRAINT cm_agent_payment_attempt_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__reconcile_findings', 'cm_reconcile_finding_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__reconcile_findings ADD CONSTRAINT cm_reconcile_finding_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__reconcile_findings VALIDATE CONSTRAINT cm_reconcile_finding_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__reconcile_findings', 'cm_reconcile_finding_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__reconcile_findings ADD CONSTRAINT cm_reconcile_finding_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__reconcile_findings VALIDATE CONSTRAINT cm_reconcile_finding_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__reconcile_findings', 'cm_reconcile_finding_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__reconcile_findings ADD CONSTRAINT cm_reconcile_finding_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__reconcile_findings VALIDATE CONSTRAINT cm_reconcile_finding_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__provider_events', 'cm_provider_event_route_fk',
      'FOREIGN KEY (org_id, provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__provider_events ADD CONSTRAINT cm_provider_event_route_fk
      FOREIGN KEY (org_id, provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__provider_events VALIDATE CONSTRAINT cm_provider_event_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__provider_events', 'cm_provider_event_merchant_fk',
      'FOREIGN KEY (org_id, provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__provider_events ADD CONSTRAINT cm_provider_event_merchant_fk
      FOREIGN KEY (org_id, provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__provider_events VALIDATE CONSTRAINT cm_provider_event_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__provider_events', 'cm_provider_event_route_pair',
      'CHECK (num_nonnulls(provider_account_id, merchant_account_id) = ANY (ARRAY[0, 2]))') THEN
    ALTER TABLE base.cm__provider_events ADD CONSTRAINT cm_provider_event_route_pair
      CHECK (num_nonnulls(provider_account_id, merchant_account_id) IN (0, 2)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__provider_events VALIDATE CONSTRAINT cm_provider_event_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_contracts', 'cm_subscription_contract_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__subscription_contracts ADD CONSTRAINT cm_subscription_contract_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_contracts VALIDATE CONSTRAINT cm_subscription_contract_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_contracts', 'cm_subscription_contract_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__subscription_contracts ADD CONSTRAINT cm_subscription_contract_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_contracts VALIDATE CONSTRAINT cm_subscription_contract_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_contracts', 'cm_subscription_contract_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__subscription_contracts ADD CONSTRAINT cm_subscription_contract_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_contracts VALIDATE CONSTRAINT cm_subscription_contract_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_drafts', 'cm_subscription_draft_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__subscription_drafts ADD CONSTRAINT cm_subscription_draft_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_drafts VALIDATE CONSTRAINT cm_subscription_draft_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_drafts', 'cm_subscription_draft_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__subscription_drafts ADD CONSTRAINT cm_subscription_draft_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_drafts VALIDATE CONSTRAINT cm_subscription_draft_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_drafts', 'cm_subscription_draft_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__subscription_drafts ADD CONSTRAINT cm_subscription_draft_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_drafts VALIDATE CONSTRAINT cm_subscription_draft_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_cycle_charges', 'cm_subscription_cycle_charge_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__subscription_cycle_charges ADD CONSTRAINT cm_subscription_cycle_charge_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_cycle_charges VALIDATE CONSTRAINT cm_subscription_cycle_charge_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_cycle_charges', 'cm_subscription_cycle_charge_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__subscription_cycle_charges ADD CONSTRAINT cm_subscription_cycle_charge_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_cycle_charges VALIDATE CONSTRAINT cm_subscription_cycle_charge_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_cycle_charges', 'cm_subscription_cycle_charge_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__subscription_cycle_charges ADD CONSTRAINT cm_subscription_cycle_charge_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_cycle_charges VALIDATE CONSTRAINT cm_subscription_cycle_charge_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_billing_attempts', 'cm_subscription_billing_attempt_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__subscription_billing_attempts ADD CONSTRAINT cm_subscription_billing_attempt_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_billing_attempts VALIDATE CONSTRAINT cm_subscription_billing_attempt_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_billing_attempts', 'cm_subscription_billing_attempt_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__subscription_billing_attempts ADD CONSTRAINT cm_subscription_billing_attempt_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_billing_attempts VALIDATE CONSTRAINT cm_subscription_billing_attempt_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_billing_attempts', 'cm_subscription_billing_attempt_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__subscription_billing_attempts ADD CONSTRAINT cm_subscription_billing_attempt_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_billing_attempts VALIDATE CONSTRAINT cm_subscription_billing_attempt_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__customer_payment_methods', 'cm_customer_payment_method_route_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id) REFERENCES base.cm__payment_accounts(org_id, payment_provider, id)') THEN
    ALTER TABLE base.cm__customer_payment_methods ADD CONSTRAINT cm_customer_payment_method_route_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__customer_payment_methods VALIDATE CONSTRAINT cm_customer_payment_method_route_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__customer_payment_methods', 'cm_customer_payment_method_merchant_fk',
      'FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id) REFERENCES base.cm__payment_merchant_accounts(org_id, payment_provider, provider_account_id, id)') THEN
    ALTER TABLE base.cm__customer_payment_methods ADD CONSTRAINT cm_customer_payment_method_merchant_fk
      FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__customer_payment_methods VALIDATE CONSTRAINT cm_customer_payment_method_merchant_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__customer_payment_methods', 'cm_customer_payment_method_route_pair',
      'CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) = ANY (ARRAY[0, 3]))') THEN
    ALTER TABLE base.cm__customer_payment_methods ADD CONSTRAINT cm_customer_payment_method_route_pair
      CHECK (num_nonnulls(payment_provider, provider_account_id, merchant_account_id) IN (0, 3)) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__customer_payment_methods VALIDATE CONSTRAINT cm_customer_payment_method_route_pair;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_contracts', 'cm_contract_engine_domain',
      $def$CHECK (billing_engine = ANY (ARRAY['stripe_billing'::text, 'archway_mit'::text]))$def$) THEN
    ALTER TABLE base.cm__subscription_contracts ADD CONSTRAINT cm_contract_engine_domain
      CHECK (billing_engine IN ('stripe_billing', 'archway_mit')) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_contracts VALIDATE CONSTRAINT cm_contract_engine_domain;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_cycle_charges', 'cm_cycle_engine_domain',
      $def$CHECK (billing_engine = ANY (ARRAY['stripe_billing'::text, 'archway_mit'::text]))$def$) THEN
    ALTER TABLE base.cm__subscription_cycle_charges ADD CONSTRAINT cm_cycle_engine_domain
      CHECK (billing_engine IN ('stripe_billing', 'archway_mit')) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_cycle_charges VALIDATE CONSTRAINT cm_cycle_engine_domain;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_cycle_charges', 'cm_cycle_engine_fk',
      'FOREIGN KEY (org_id, contract_id, billing_engine) REFERENCES base.cm__subscription_contracts(org_id, id, billing_engine)') THEN
    ALTER TABLE base.cm__subscription_cycle_charges ADD CONSTRAINT cm_cycle_engine_fk
      FOREIGN KEY (org_id, contract_id, billing_engine)
      REFERENCES base.cm__subscription_contracts (org_id, id, billing_engine) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_cycle_charges VALIDATE CONSTRAINT cm_cycle_engine_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_billing_attempts', 'cm_attempt_engine_domain',
      $def$CHECK (billing_engine = ANY (ARRAY['stripe_billing'::text, 'archway_mit'::text]))$def$) THEN
    ALTER TABLE base.cm__subscription_billing_attempts ADD CONSTRAINT cm_attempt_engine_domain
      CHECK (billing_engine IN ('stripe_billing', 'archway_mit')) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_billing_attempts VALIDATE CONSTRAINT cm_attempt_engine_domain;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__subscription_billing_attempts', 'cm_attempt_engine_fk',
      'FOREIGN KEY (org_id, contract_id, billing_engine) REFERENCES base.cm__subscription_contracts(org_id, id, billing_engine)') THEN
    ALTER TABLE base.cm__subscription_billing_attempts ADD CONSTRAINT cm_attempt_engine_fk
      FOREIGN KEY (org_id, contract_id, billing_engine)
      REFERENCES base.cm__subscription_contracts (org_id, id, billing_engine) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__subscription_billing_attempts VALIDATE CONSTRAINT cm_attempt_engine_fk;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__order_money_entries', 'cm_ome_tender_domain',
      $def$CHECK (tender IS NULL OR (tender = ANY (ARRAY['stripe'::text, 'gift_card'::text, 'manual'::text, 'braintree'::text, 'adyen'::text])))$def$) THEN
    ALTER TABLE base.cm__order_money_entries ADD CONSTRAINT cm_ome_tender_domain
      CHECK (tender IS NULL OR tender IN ('stripe', 'gift_card', 'manual', 'braintree', 'adyen')) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__order_money_entries VALIDATE CONSTRAINT cm_ome_tender_domain;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__orders', 'cm_order_provider_amount',
      'CHECK (provider_amount_total_minor IS NULL OR provider_amount_total_minor >= 0)') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm_order_provider_amount
      CHECK (provider_amount_total_minor IS NULL OR provider_amount_total_minor >= 0) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm_order_provider_amount;

DO $$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__refund_plans', 'cm_refund_plan_provider_amount',
      'CHECK (provider_minor IS NULL OR provider_minor >= 0)') THEN
    ALTER TABLE base.cm__refund_plans ADD CONSTRAINT cm_refund_plan_provider_amount
      CHECK (provider_minor IS NULL OR provider_minor >= 0) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__refund_plans VALIDATE CONSTRAINT cm_refund_plan_provider_amount;

CREATE OR REPLACE TRIGGER cm__checkouts_route_immutable
  BEFORE UPDATE ON base.cm__checkouts FOR EACH ROW
  WHEN (OLD.payment_provider IS NOT NULL AND
    (OLD.payment_provider, OLD.provider_account_id, OLD.merchant_account_id) IS DISTINCT FROM
    (NEW.payment_provider, NEW.provider_account_id, NEW.merchant_account_id))
  EXECUTE FUNCTION base.refuse_column_change('payment_provider', 'provider_account_id', 'merchant_account_id');

CREATE OR REPLACE TRIGGER cm__orders_route_immutable
  BEFORE UPDATE ON base.cm__orders FOR EACH ROW
  WHEN (OLD.payment_provider IS NOT NULL AND
    (OLD.payment_provider, OLD.provider_account_id, OLD.merchant_account_id) IS DISTINCT FROM
    (NEW.payment_provider, NEW.provider_account_id, NEW.merchant_account_id))
  EXECUTE FUNCTION base.refuse_column_change('payment_provider', 'provider_account_id', 'merchant_account_id');

CREATE OR REPLACE TRIGGER cm__subscription_contracts_route_immutable
  BEFORE UPDATE ON base.cm__subscription_contracts FOR EACH ROW
  WHEN (OLD.payment_provider IS NOT NULL AND
    (OLD.payment_provider, OLD.provider_account_id, OLD.merchant_account_id) IS DISTINCT FROM
    (NEW.payment_provider, NEW.provider_account_id, NEW.merchant_account_id))
  EXECUTE FUNCTION base.refuse_column_change('payment_provider', 'provider_account_id', 'merchant_account_id');

CREATE OR REPLACE TRIGGER cm__subscription_contracts_engine_immutable
  BEFORE UPDATE ON base.cm__subscription_contracts FOR EACH ROW
  WHEN (OLD.billing_engine IS DISTINCT FROM NEW.billing_engine)
  EXECUTE FUNCTION base.refuse_column_change('billing_engine');

RESET lock_timeout;
