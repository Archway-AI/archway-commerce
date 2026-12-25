-- migrate: no-transaction
-- migrate: deploy=expand
-- 0873: Order edit shipping lines and customer store credit checkout redemption.
-- Additive columns and cm__store_credit_holds carry forced tenant RLS; payment transaction provider checks expand in-place with NOT VALID + VALIDATE.
SET lock_timeout = '5s';

CREATE OR REPLACE FUNCTION pg_temp.cm_needs_constraint(target regclass, constraint_name text, previous text, expected text)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $fn$
DECLARE
  actual text;
BEGIN
  SELECT regexp_replace(pg_get_constraintdef(oid, true), ' NOT VALID$', '')
    INTO actual FROM pg_constraint WHERE conrelid = target AND conname = constraint_name;
  IF NOT FOUND OR actual = previous THEN
    RETURN true;
  END IF;
  IF actual <> expected THEN
    RAISE EXCEPTION 'Unexpected definition for %.%: %', target, constraint_name, actual;
  END IF;
  RETURN false;
END
$fn$;

DO $order_edit_store_credit$
DECLARE
  new_holds boolean := to_regclass('base.cm__store_credit_holds') IS NULL;
  grantee name;
BEGIN
  ALTER TABLE base.cm__order_edit_sessions
    ADD COLUMN IF NOT EXISTS shipping_lines jsonb NOT NULL DEFAULT '[]'::jsonb;

  ALTER TABLE base.cm__order_edits
    ADD COLUMN IF NOT EXISTS shipping_difference_minor bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS shipping_changes jsonb NOT NULL DEFAULT '[]'::jsonb;

  ALTER TABLE base.cm__carts
    ADD COLUMN IF NOT EXISTS use_store_credit boolean NOT NULL DEFAULT false;

  ALTER TABLE base.cm__checkouts
    ADD COLUMN IF NOT EXISTS store_credit_minor bigint NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS store_credit_customer_id uuid;

  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
      WHERE conrelid = 'base.cm__checkouts'::regclass AND conname = 'cm__checkouts_store_credit_minor_ck') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm__checkouts_store_credit_minor_ck
      CHECK (store_credit_minor >= 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
      WHERE conrelid = 'base.cm__checkouts'::regclass AND conname = 'cm__checkouts_store_credit_customer_fk') THEN
    ALTER TABLE base.cm__checkouts ADD CONSTRAINT cm__checkouts_store_credit_customer_fk
      FOREIGN KEY (org_id, store_credit_customer_id) REFERENCES base.cm__customers (org_id, id) NOT VALID;
  END IF;

  ALTER TABLE base.cm__orders
    ADD COLUMN IF NOT EXISTS store_credit_minor bigint NOT NULL DEFAULT 0;

  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
      WHERE conrelid = 'base.cm__orders'::regclass AND conname = 'cm__orders_store_credit_minor_ck') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm__orders_store_credit_minor_ck
      CHECK (store_credit_minor >= 0) NOT VALID;
  END IF;

  CREATE TABLE IF NOT EXISTS base.cm__store_credit_holds (
    org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
    id uuid NOT NULL,
    checkout_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
    amount_minor bigint NOT NULL CHECK (amount_minor > 0),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'committed', 'released')),
    order_id uuid,
    allocations jsonb NOT NULL DEFAULT '[]'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    closed_at timestamptz,
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, checkout_id) REFERENCES base.cm__checkouts (org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id),
    FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS cm__store_credit_holds_checkout_ux
    ON base.cm__store_credit_holds (org_id, checkout_id);
  CREATE INDEX IF NOT EXISTS cm__store_credit_holds_customer_pending_ix
    ON base.cm__store_credit_holds (org_id, customer_id, currency) WHERE status = 'pending';

  ALTER TABLE ONLY base.cm__store_credit_holds ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__store_credit_holds FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__store_credit_holds'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__store_credit_holds
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__store_credit_holds FROM PUBLIC;
  IF new_holds THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__store_credit_holds'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__store_credit_holds FROM %I', grantee);
    END LOOP;
  END IF;

  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE base.cm__store_credit_holds TO %I', grantee);
  END LOOP;

  IF pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_payment_transactions_complete_w2',
      $def$CHECK ((provider <> ALL (ARRAY['stripe'::text, 'gift_card'::text, 'manual'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$,
      $def$CHECK ((provider <> ALL (ARRAY['stripe'::text, 'gift_card'::text, 'manual'::text, 'store_credit'::text])) IS NOT TRUE OR provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)$def$) THEN
    ALTER TABLE base.cm__payment_transactions
      DROP CONSTRAINT IF EXISTS cm_payment_transactions_complete_w2,
      ADD CONSTRAINT cm_payment_transactions_complete_w2
        CHECK ((provider NOT IN ('stripe', 'gift_card', 'manual', 'store_credit')) IS NOT TRUE OR (provider_account_id IS NOT NULL AND merchant_account_id IS NOT NULL)) NOT VALID;
  END IF;

  IF pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_payment_txn_provider_domain_w2',
      $def$CHECK ((provider <> ALL (ARRAY['gift_card'::text, 'manual'::text])) AND gift_card_id IS NULL AND kind <> 'manual'::text OR provider = 'gift_card'::text AND gift_card_id IS NOT NULL AND kind <> 'manual'::text OR provider = 'manual'::text AND gift_card_id IS NULL AND kind = 'manual'::text AND status = 'succeeded'::text)$def$,
      $def$CHECK ((provider <> ALL (ARRAY['gift_card'::text, 'manual'::text, 'store_credit'::text])) AND gift_card_id IS NULL AND kind <> 'manual'::text OR provider = 'gift_card'::text AND gift_card_id IS NOT NULL AND kind <> 'manual'::text OR provider = 'store_credit'::text AND gift_card_id IS NULL AND (kind = ANY (ARRAY['sale'::text, 'refund'::text])) OR provider = 'manual'::text AND gift_card_id IS NULL AND kind = 'manual'::text AND status = 'succeeded'::text)$def$) THEN
    ALTER TABLE base.cm__payment_transactions
      DROP CONSTRAINT IF EXISTS cm_payment_txn_provider_domain_w2,
      ADD CONSTRAINT cm_payment_txn_provider_domain_w2
        CHECK ((provider NOT IN ('gift_card', 'manual', 'store_credit') AND gift_card_id IS NULL AND kind <> 'manual')
          OR (provider = 'gift_card' AND gift_card_id IS NOT NULL AND kind <> 'manual')
          OR (provider = 'store_credit' AND gift_card_id IS NULL AND kind IN ('sale', 'refund'))
          OR (provider = 'manual' AND gift_card_id IS NULL AND kind = 'manual' AND status = 'succeeded')) NOT VALID;
  END IF;

  IF pg_temp.cm_needs_constraint('base.cm__payment_transactions', 'cm_required_object_id_w2',
      $def$CHECK (
CASE
    WHEN (provider <> ALL (ARRAY['stripe'::text, 'gift_card'::text, 'manual'::text])) IS TRUE THEN provider_object_id IS NOT NULL
    ELSE stripe_object_id IS NOT NULL
END)$def$,
      $def$CHECK (
CASE
    WHEN (provider <> ALL (ARRAY['stripe'::text, 'gift_card'::text, 'manual'::text, 'store_credit'::text])) IS TRUE THEN provider_object_id IS NOT NULL
    ELSE stripe_object_id IS NOT NULL
END)$def$) THEN
    ALTER TABLE base.cm__payment_transactions
      DROP CONSTRAINT IF EXISTS cm_required_object_id_w2,
      ADD CONSTRAINT cm_required_object_id_w2
        CHECK (CASE WHEN (provider NOT IN ('stripe', 'gift_card', 'manual', 'store_credit')) IS TRUE THEN provider_object_id IS NOT NULL
               ELSE stripe_object_id IS NOT NULL END) NOT VALID;
  END IF;
END
$order_edit_store_credit$;

ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm__checkouts_store_credit_minor_ck;
ALTER TABLE base.cm__checkouts VALIDATE CONSTRAINT cm__checkouts_store_credit_customer_fk;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm__orders_store_credit_minor_ck;
ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_payment_transactions_complete_w2;
ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_payment_txn_provider_domain_w2;
ALTER TABLE base.cm__payment_transactions VALIDATE CONSTRAINT cm_required_object_id_w2;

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
        OR (p.provider NOT IN ('gift_card', 'manual', 'store_credit') AND p.provider = o.payment_provider
          AND p.provider_account_id IS NOT NULL AND p.provider_account_id = o.provider_account_id
          AND p.merchant_account_id = o.merchant_account_id AND (
            (o.provider_payment_id IS NOT NULL AND (p.provider_payment_id = o.provider_payment_id OR p.provider_object_id = o.provider_payment_id))
            OR (o.provider_session_id IS NOT NULL AND (p.provider_session_id = o.provider_session_id OR p.provider_object_id = o.provider_session_id))
            OR EXISTS (SELECT FROM base.cm__subscription_cycle_charges c
              WHERE c.org_id = o.org_id AND c.id = o.mit_claim_id AND c.billing_engine = 'archway_mit'
                AND c.payment_provider = o.payment_provider AND c.provider_account_id = o.provider_account_id
                AND c.merchant_account_id = o.merchant_account_id
                AND c.provider_payment_id IN (p.provider_payment_id, p.provider_object_id))))
        OR (p.provider IN ('gift_card', 'store_credit') AND p.provider_event_id = o.checkout_id::text)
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
