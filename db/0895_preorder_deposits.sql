-- migrate: no-transaction
-- migrate: deploy=expand
-- 0895: pre-orders and try-before-you-buy. A selling plan gets a category (Shopify's SellingPlanCategory): a SUBSCRIPTION plan keeps its recurring
-- billing and delivery; a PRE_ORDER or TRY_BEFORE_YOU_BUY plan has Shopify's fixed policies instead: what checkout charges (a percentage in basis
-- points, or a price per unit), when the rest is charged, and when the order is fulfilled. An order bought on such a plan is placed partially paid
-- (or pending, when nothing was charged) and keeps what it still owes as payment schedules, collected off-session later.
-- Additive: new columns with constant defaults, the recurring columns made nullable behind a CHECK that still requires them on subscriptions, the
-- order's financial_status widened with partially_paid, and one new tenant table with forced RLS. The order money ledger's status rule
-- (base.cm_money_rule_rows, db/0723 as db/0863 left it) derives partially_paid for an order with an open schedule.
SET lock_timeout = '5s';

ALTER TABLE base.cm__selling_plans
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'SUBSCRIPTION',
  ADD COLUMN IF NOT EXISTS checkout_charge_type text NOT NULL DEFAULT 'PERCENTAGE',
  ADD COLUMN IF NOT EXISTS checkout_charge_value bigint,
  ADD COLUMN IF NOT EXISTS remaining_balance_charge_trigger text,
  ADD COLUMN IF NOT EXISTS remaining_balance_charge_exact_time timestamptz,
  ADD COLUMN IF NOT EXISTS remaining_balance_charge_after_days integer,
  ADD COLUMN IF NOT EXISTS fulfillment_trigger text,
  ADD COLUMN IF NOT EXISTS fulfillment_exact_time timestamptz;

ALTER TABLE base.cm__selling_plans
  ALTER COLUMN billing_interval DROP NOT NULL,
  ALTER COLUMN billing_interval_count DROP NOT NULL,
  ALTER COLUMN delivery_interval DROP NOT NULL,
  ALTER COLUMN delivery_interval_count DROP NOT NULL;

DO $check$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__selling_plans'::regclass AND conname = 'cm__selling_plans_category_ck') THEN
    ALTER TABLE base.cm__selling_plans ADD CONSTRAINT cm__selling_plans_category_ck
      CHECK (category IN ('SUBSCRIPTION', 'PRE_ORDER', 'TRY_BEFORE_YOU_BUY')) NOT VALID;
  END IF;
  -- PERCENTAGE: basis points of the line (10000 is all of it). PRICE: minor units per unit.
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__selling_plans'::regclass AND conname = 'cm__selling_plans_checkout_charge_ck') THEN
    ALTER TABLE base.cm__selling_plans ADD CONSTRAINT cm__selling_plans_checkout_charge_ck
      CHECK (checkout_charge_type IN ('PERCENTAGE', 'PRICE') AND (checkout_charge_value IS NULL OR checkout_charge_value >= 0)
        AND (checkout_charge_type <> 'PERCENTAGE' OR checkout_charge_value IS NULL OR checkout_charge_value <= 10000)) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__selling_plans'::regclass AND conname = 'cm__selling_plans_triggers_ck') THEN
    ALTER TABLE base.cm__selling_plans ADD CONSTRAINT cm__selling_plans_triggers_ck
      CHECK ((remaining_balance_charge_trigger IS NULL OR remaining_balance_charge_trigger IN ('NO_REMAINING_BALANCE', 'EXACT_TIME', 'TIME_AFTER_CHECKOUT'))
        AND (fulfillment_trigger IS NULL OR fulfillment_trigger IN ('ASAP', 'EXACT_TIME', 'UNKNOWN'))
        AND (remaining_balance_charge_after_days IS NULL OR remaining_balance_charge_after_days BETWEEN 1 AND 365)) NOT VALID;
  END IF;
  -- A subscription bills and delivers on its intervals; a pre-order or a trial has its fixed terms, and no free-trial days.
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__selling_plans'::regclass AND conname = 'cm__selling_plans_category_terms_ck') THEN
    ALTER TABLE base.cm__selling_plans ADD CONSTRAINT cm__selling_plans_category_terms_ck
      CHECK (CASE WHEN category = 'SUBSCRIPTION' THEN billing_interval IS NOT NULL AND billing_interval_count IS NOT NULL
          AND delivery_interval IS NOT NULL AND delivery_interval_count IS NOT NULL
        ELSE checkout_charge_value IS NOT NULL AND remaining_balance_charge_trigger IS NOT NULL AND fulfillment_trigger IS NOT NULL AND trial_days = 0
          AND (remaining_balance_charge_trigger <> 'EXACT_TIME' OR remaining_balance_charge_exact_time IS NOT NULL)
          AND (remaining_balance_charge_trigger <> 'TIME_AFTER_CHECKOUT' OR remaining_balance_charge_after_days IS NOT NULL)
          AND (fulfillment_trigger <> 'EXACT_TIME' OR fulfillment_exact_time IS NOT NULL) END) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__orders'::regclass AND conname = 'cm__orders_financial_status_ck') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm__orders_financial_status_ck
      CHECK (financial_status IN ('pending', 'authorized', 'partially_paid', 'paid', 'partially_refunded', 'refunded', 'voided')) NOT VALID;
  END IF;
END $check$;

ALTER TABLE base.cm__selling_plans VALIDATE CONSTRAINT cm__selling_plans_category_ck;
ALTER TABLE base.cm__selling_plans VALIDATE CONSTRAINT cm__selling_plans_checkout_charge_ck;
ALTER TABLE base.cm__selling_plans VALIDATE CONSTRAINT cm__selling_plans_triggers_ck;
ALTER TABLE base.cm__selling_plans VALIDATE CONSTRAINT cm__selling_plans_category_terms_ck;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm__orders_financial_status_ck;
-- db/0001's inline CHECK, which the wider one above replaces.
ALTER TABLE base.cm__orders DROP CONSTRAINT IF EXISTS cm__orders_financial_status_check;

DO $schedules$
DECLARE
  new_table boolean := to_regclass('base.cm__order_payment_schedules') IS NULL;
  grantee name;
BEGIN
  -- What an order still owes after checkout: one row per amount and due date. A row is claimed and charged off-session with the card the checkout
  -- saved (stripe_customer_id, stripe_payment_method_id), under a Stripe idempotency key of its attempt; a card that needs the buyer, or is
  -- declined, leaves a hosted payment link (payment_session_id, payment_url) on the row.
  CREATE TABLE IF NOT EXISTS base.cm__order_payment_schedules (
    org_id uuid NOT NULL REFERENCES base.orgs (id),
    id uuid NOT NULL,
    order_id uuid NOT NULL,
    payment_terms_type text NOT NULL DEFAULT 'FIXED' CHECK (payment_terms_type IN ('FIXED', 'FULFILLMENT', 'RECEIPT')),
    amount_minor bigint NOT NULL CHECK (amount_minor > 0),
    currency char(3) NOT NULL,
    due_at timestamptz,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'overdue', 'paid', 'cancelled')),
    stripe_customer_id text,
    stripe_payment_method_id text,
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_attempt_at timestamptz,
    last_error text,
    payment_session_id text,
    payment_url text,
    payment_intent_id text,
    paid_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id),
    CHECK ((status = 'paid') = (paid_at IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS cm__order_payment_schedules_order_ix ON base.cm__order_payment_schedules (org_id, order_id, created_at);
  -- The due sweep (src/orders/deferred-balance.ts runDuePaymentSchedules): open rows whose next attempt has come, oldest first, FOR UPDATE SKIP LOCKED.
  CREATE INDEX IF NOT EXISTS cm__order_payment_schedules_due_ix ON base.cm__order_payment_schedules (org_id, next_attempt_at, id)
    WHERE status IN ('pending', 'overdue') AND next_attempt_at IS NOT NULL;

  ALTER TABLE ONLY base.cm__order_payment_schedules ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__order_payment_schedules FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__order_payment_schedules'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__order_payment_schedules
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__order_payment_schedules FROM PUBLIC;
  IF new_table THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__order_payment_schedules'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__order_payment_schedules FROM %I', grantee);
    END LOOP;
  END IF;

  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__orders'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__order_payment_schedules TO %I', grantee);
  END LOOP;
END
$schedules$;

-- The ledger's status rule (db/0723, as db/0863 left it): an order that has captured part of what it is charged, has refunded nothing, and still has
-- an open payment schedule is partially paid. Without an open schedule the order derives paid as before (an edit's balance due stays paid).
DO $ledger$
DECLARE
  definition text := pg_catalog.pg_get_functiondef('base.cm_money_rule_rows(uuid,uuid)'::regprocedure);
  previous_status text := $old$  when t.captured = 0 then 'paid'
  when t.refunded = 0 then 'paid'$old$;
  current_status text := $new$  when t.captured = 0 then 'paid'
  when t.refunded = 0 and t.captured < t.charged and exists (select 1 from base.cm__order_payment_schedules s
    where s.org_id = o.org_id and s.order_id = o.id and s.status in ('pending', 'overdue')) then 'partially_paid'
  when t.refunded = 0 then 'paid'$new$;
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
