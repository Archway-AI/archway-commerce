-- migrate: no-transaction
SET lock_timeout = '5s';

-- Publish new tables and tenant policies atomically. Each hot ALTER below commits separately.
DO $rls$
DECLARE
  target regclass;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__payment_accounts (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    payment_provider text NOT NULL,
    merchant_ref text NOT NULL,
    live boolean NOT NULL,
    accepting boolean NOT NULL DEFAULT false,
    retired_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (payment_provider IN ('stripe', 'braintree', 'adyen')),
    CHECK (retired_at IS NULL OR NOT accepting),
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, payment_provider, id),
    UNIQUE (payment_provider, live, merchant_ref),
    FOREIGN KEY (org_id)
      REFERENCES base.cm__shops (org_id)
  );

  CREATE OR REPLACE TRIGGER cm__payment_accounts_immutable
    BEFORE UPDATE ON base.cm__payment_accounts FOR EACH ROW
    EXECUTE FUNCTION base.refuse_column_change('org_id', 'id', 'payment_provider', 'merchant_ref', 'live');

  CREATE UNIQUE INDEX IF NOT EXISTS cm_payment_active_connection
    ON base.cm__payment_accounts (org_id, payment_provider, live) WHERE retired_at IS NULL;

  CREATE TABLE IF NOT EXISTS base.cm__payment_merchant_accounts (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    payment_provider text NOT NULL,
    provider_account_id uuid NOT NULL,
    external_ref text NOT NULL,
    currency text,
    region text,
    is_default boolean NOT NULL DEFAULT false,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, payment_provider, provider_account_id, id),
    UNIQUE (org_id, provider_account_id, external_ref),
    FOREIGN KEY (org_id, payment_provider, provider_account_id)
      REFERENCES base.cm__payment_accounts (org_id, payment_provider, id)
  );

  CREATE OR REPLACE TRIGGER cm__payment_merchant_accounts_immutable
    BEFORE UPDATE ON base.cm__payment_merchant_accounts FOR EACH ROW
    EXECUTE FUNCTION base.refuse_column_change('org_id', 'id', 'payment_provider', 'provider_account_id', 'external_ref');

  CREATE TABLE IF NOT EXISTS base.cm__provider_operations (
    org_id uuid NOT NULL,
    payment_provider text NOT NULL,
    provider_account_id uuid NOT NULL,
    merchant_account_id uuid NOT NULL,
    operation_key text NOT NULL,
    operation text NOT NULL,
    request_digest text NOT NULL,
    state text NOT NULL,
    remote_id text,
    attempt_fence integer NOT NULL DEFAULT 1,
    lease_until timestamptz,
    next_due_at timestamptz,
    last_error_code text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (state IN ('prepared', 'sent', 'confirmed', 'refused', 'unknown')),
    CHECK (attempt_fence >= 1),
    PRIMARY KEY (org_id, payment_provider, provider_account_id, merchant_account_id, operation_key),
    FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id)
  );

  CREATE TABLE IF NOT EXISTS base.cm__tax_accounts (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    tax_provider text NOT NULL,
    account_ref text NOT NULL,
    live boolean NOT NULL DEFAULT false,
    active boolean NOT NULL DEFAULT true,
    retired_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (tax_provider IN ('none', 'stripe_tax', 'avalara', 'taxjar', 'anrok', 'built_in_rates')),
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, tax_provider, id),
    FOREIGN KEY (org_id)
      REFERENCES base.cm__shops (org_id)
  );

  CREATE TABLE IF NOT EXISTS base.cm__tax_operations (
    org_id uuid NOT NULL,
    tax_provider text NOT NULL,
    tax_account_id uuid NOT NULL,
    operation_key text NOT NULL,
    operation text NOT NULL,
    request_digest text NOT NULL,
    state text NOT NULL,
    remote_id text,
    tax_minor bigint,
    currency text,
    receipt_snapshot jsonb,
    last_error_code text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (state IN ('prepared', 'sent', 'confirmed', 'refused', 'unknown')),
    CHECK (operation IN ('quote', 'commit', 'reverse')),
    PRIMARY KEY (org_id, tax_provider, tax_account_id, operation_key),
    FOREIGN KEY (org_id, tax_provider, tax_account_id)
      REFERENCES base.cm__tax_accounts (org_id, tax_provider, id)
  );

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class
    WHERE oid IN ('base.cm__orders'::regclass, 'base.cm__products'::regclass) AND relforcerowsecurity
  ) THEN
    FOREACH target IN ARRAY ARRAY[
      'base.cm__payment_accounts'::regclass,
      'base.cm__payment_merchant_accounts'::regclass,
      'base.cm__provider_operations'::regclass,
      'base.cm__tax_accounts'::regclass,
      'base.cm__tax_operations'::regclass
    ] LOOP
      EXECUTE format('ALTER TABLE ONLY %s ENABLE ROW LEVEL SECURITY', target);
      EXECUTE format('ALTER TABLE ONLY %s FORCE ROW LEVEL SECURITY', target);
      IF NOT EXISTS (SELECT FROM pg_catalog.pg_policy WHERE polrelid = target AND polname = 'tenant_org') THEN
        EXECUTE format($policy$
          CREATE POLICY tenant_org ON %s
            USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
            WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        $policy$, target);
      END IF;
    END LOOP;
  END IF;
END;
$rls$;

ALTER TABLE base.cm__shops
  ADD COLUMN IF NOT EXISTS default_payment_provider text,
  ADD COLUMN IF NOT EXISTS default_payment_account_id uuid,
  ADD COLUMN IF NOT EXISTS wallet_payment_provider text,
  ADD COLUMN IF NOT EXISTS wallet_payment_account_id uuid,
  ADD COLUMN IF NOT EXISTS tax_provider text,
  ADD COLUMN IF NOT EXISTS tax_account_id uuid;

ALTER TABLE base.cm__checkouts
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS checkout_handle text,
  ADD COLUMN IF NOT EXISTS provider_session_id text,
  ADD COLUMN IF NOT EXISTS provider_payment_id text,
  ADD COLUMN IF NOT EXISTS tax_provider text,
  ADD COLUMN IF NOT EXISTS tax_account_id uuid,
  ADD COLUMN IF NOT EXISTS tax_quote_snapshot_id uuid,
  ADD COLUMN IF NOT EXISTS billing_engine text;

ALTER TABLE base.cm__orders
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS provider_amount_total_minor bigint,
  ADD COLUMN IF NOT EXISTS provider_session_id text,
  ADD COLUMN IF NOT EXISTS provider_payment_id text,
  ADD COLUMN IF NOT EXISTS provider_charge_id text,
  ADD COLUMN IF NOT EXISTS provider_invoice_id text,
  ADD COLUMN IF NOT EXISTS mit_claim_id uuid,
  ADD COLUMN IF NOT EXISTS tax_provider text,
  ADD COLUMN IF NOT EXISTS tax_account_id uuid;

ALTER TABLE base.cm__draft_orders
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS provider_session_id text;

ALTER TABLE base.cm__payment_transactions
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS provider_object_id text,
  ADD COLUMN IF NOT EXISTS provider_session_id text,
  ADD COLUMN IF NOT EXISTS provider_charge_id text;

ALTER TABLE base.cm__payment_attempts
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS provider_payment_id text;

ALTER TABLE base.cm__refunds
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS provider_refund_id text,
  ADD COLUMN IF NOT EXISTS provider_payment_id text,
  ADD COLUMN IF NOT EXISTS tax_provider text,
  ADD COLUMN IF NOT EXISTS tax_account_id uuid;

ALTER TABLE base.cm__refund_plans
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS provider_minor bigint;

ALTER TABLE base.cm__disputes
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS provider_dispute_id text,
  ADD COLUMN IF NOT EXISTS provider_charge_id text,
  ADD COLUMN IF NOT EXISTS provider_payment_id text,
  ADD COLUMN IF NOT EXISTS provider_raw_status text;

ALTER TABLE base.cm__return_settlements
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS provider_payment_id text,
  ADD COLUMN IF NOT EXISTS provider_session_id text;

ALTER TABLE base.cm__agent_payment_attempts
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS provider_charge_id text;

ALTER TABLE base.cm__reconcile_findings
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS provider_minor bigint,
  ADD COLUMN IF NOT EXISTS provider_status text,
  ADD COLUMN IF NOT EXISTS provider_payment_id text;

ALTER TABLE base.cm__provider_events
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS provider_payment_id text,
  ADD COLUMN IF NOT EXISTS provider_charge_id text,
  ADD COLUMN IF NOT EXISTS provider_refund_id text,
  ADD COLUMN IF NOT EXISTS provider_dispute_id text,
  ADD COLUMN IF NOT EXISTS envelope_version integer,
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS lease_until timestamptz,
  ADD COLUMN IF NOT EXISTS terminal_disposition text;

RESET lock_timeout;
