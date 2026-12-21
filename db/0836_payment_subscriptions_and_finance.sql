-- migrate: no-transaction
SET lock_timeout = '5s';

-- Publish new tables and tenant policies atomically. Each hot ALTER below commits separately.
DO $rls$
DECLARE
  target regclass;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__payment_consents (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    customer_id uuid NOT NULL,
    scope text NOT NULL,
    version text NOT NULL,
    text_hash text NOT NULL,
    accepted_at timestamptz NOT NULL,
    revoked_at timestamptz,
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id)
      REFERENCES base.cm__shops (org_id)
  );

  CREATE OR REPLACE TRIGGER cm__payment_consents_immutable
    BEFORE UPDATE ON base.cm__payment_consents FOR EACH ROW
    EXECUTE FUNCTION base.refuse_column_change('org_id', 'id', 'customer_id', 'scope', 'version', 'text_hash', 'accepted_at');

  CREATE TABLE IF NOT EXISTS base.cm__payment_snapshots (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    money jsonb NOT NULL,
    lines jsonb NOT NULL,
    tax jsonb NOT NULL,
    currency text NOT NULL,
    customer_details_ciphertext bytea,
    erased_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (erased_at IS NULL OR customer_details_ciphertext IS NULL),
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id)
      REFERENCES base.cm__shops (org_id)
  );

  CREATE OR REPLACE TRIGGER cm__payment_snapshots_immutable
    BEFORE UPDATE ON base.cm__payment_snapshots FOR EACH ROW
    EXECUTE FUNCTION base.refuse_column_change('org_id', 'id', 'money', 'lines', 'tax', 'currency', 'created_at');

  CREATE TABLE IF NOT EXISTS base.cm__provider_payouts (
    org_id uuid NOT NULL,
    payment_provider text NOT NULL,
    provider_account_id uuid NOT NULL,
    merchant_account_id uuid NOT NULL,
    provider_payout_id text NOT NULL,
    legacy_id bigint NOT NULL DEFAULT nextval('base.cm__payouts_legacy_id_seq'),
    kind text NOT NULL,
    status text NOT NULL,
    amount_minor bigint NOT NULL,
    currency text NOT NULL,
    arrival_date timestamptz,
    provider_created_at timestamptz NOT NULL,
    automatic boolean,
    livemode boolean NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (kind IN ('payout', 'batch')),
    PRIMARY KEY (org_id, payment_provider, provider_account_id, merchant_account_id, provider_payout_id),
    UNIQUE (org_id, legacy_id),
    FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id)
  );

  CREATE TABLE IF NOT EXISTS base.cm__provider_balance_transactions (
    org_id uuid NOT NULL,
    payment_provider text NOT NULL,
    provider_account_id uuid NOT NULL,
    merchant_account_id uuid NOT NULL,
    provider_balance_txn_id text NOT NULL,
    legacy_id bigint NOT NULL DEFAULT nextval('base.cm__balance_transactions_legacy_id_seq'),
    provider_payout_id text,
    order_id uuid,
    source_id text,
    source_kind text,
    provider_type text NOT NULL,
    reporting_category text,
    presentment_minor bigint,
    presentment_currency text,
    gross_minor bigint NOT NULL,
    fee_minor bigint NOT NULL,
    net_minor bigint NOT NULL,
    currency text NOT NULL,
    fx_rate text,
    status text NOT NULL,
    provider_created_at timestamptz NOT NULL,
    available_on timestamptz,
    provider_charge_id text,
    provider_payment_id text,
    provider_refund_id text,
    provider_dispute_id text,
    livemode boolean NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, payment_provider, provider_account_id, merchant_account_id, provider_balance_txn_id),
    UNIQUE (org_id, legacy_id),
    FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id),
    FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id, provider_payout_id)
      REFERENCES base.cm__provider_payouts (org_id, payment_provider, provider_account_id, merchant_account_id, provider_payout_id)
  );

  CREATE TABLE IF NOT EXISTS base.cm__provider_finance_state (
    org_id uuid NOT NULL,
    payment_provider text NOT NULL,
    provider_account_id uuid NOT NULL,
    merchant_account_id uuid NOT NULL,
    feed text NOT NULL,
    sync_lease_until timestamptz,
    cursor text,
    available jsonb,
    pending jsonb,
    synced_at timestamptz,
    attempted_at timestamptz,
    last_error text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, payment_provider, provider_account_id, merchant_account_id, feed),
    FOREIGN KEY (org_id, payment_provider, provider_account_id, merchant_account_id)
      REFERENCES base.cm__payment_merchant_accounts (org_id, payment_provider, provider_account_id, id)
  );

  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class
    WHERE oid IN ('base.cm__orders'::regclass, 'base.cm__products'::regclass) AND relforcerowsecurity
  ) THEN
    FOREACH target IN ARRAY ARRAY[
      'base.cm__payment_consents'::regclass,
      'base.cm__payment_snapshots'::regclass,
      'base.cm__provider_payouts'::regclass,
      'base.cm__provider_balance_transactions'::regclass,
      'base.cm__provider_finance_state'::regclass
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

ALTER TABLE base.cm__subscription_contracts
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS billing_engine text NOT NULL DEFAULT 'stripe_billing',
  ADD COLUMN IF NOT EXISTS provider_subscription_id text,
  ADD COLUMN IF NOT EXISTS provider_customer_id text,
  ADD COLUMN IF NOT EXISTS provider_payment_method_id text,
  ADD COLUMN IF NOT EXISTS provider_payment_method_synced_at timestamptz,
  ADD COLUMN IF NOT EXISTS customer_payment_method_id uuid,
  ADD COLUMN IF NOT EXISTS billing_revision integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS next_cycle_index integer NOT NULL DEFAULT 0;

ALTER TABLE base.cm__subscription_drafts
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS billing_engine text,
  ADD COLUMN IF NOT EXISTS provider_restore_due_at timestamptz,
  ADD COLUMN IF NOT EXISTS expected_billing_revision integer;

ALTER TABLE base.cm__subscription_discounts
  ADD COLUMN IF NOT EXISTS billing_engine text,
  ADD COLUMN IF NOT EXISTS provider_coupon_id text,
  ADD COLUMN IF NOT EXISTS provider_detached_at timestamptz;

ALTER TABLE base.cm__subscription_cycle_charges
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS billing_engine text NOT NULL DEFAULT 'stripe_billing',
  ADD COLUMN IF NOT EXISTS provider_invoice_id text,
  ADD COLUMN IF NOT EXISTS provider_payment_id text,
  ADD COLUMN IF NOT EXISTS claim_state text,
  ADD COLUMN IF NOT EXISTS claim_fence integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS lease_until timestamptz,
  ADD COLUMN IF NOT EXISTS billing_revision integer,
  ADD COLUMN IF NOT EXISTS snapshot_id uuid,
  ADD COLUMN IF NOT EXISTS attempt_number integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz;

ALTER TABLE base.cm__subscription_billing_attempts
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS billing_engine text NOT NULL DEFAULT 'stripe_billing',
  ADD COLUMN IF NOT EXISTS provider_invoice_id text,
  ADD COLUMN IF NOT EXISTS provider_payment_id text,
  ADD COLUMN IF NOT EXISTS cycle_charge_id uuid,
  ADD COLUMN IF NOT EXISTS attempt_number integer;

ALTER TABLE base.cm__customer_payment_methods
  ADD COLUMN IF NOT EXISTS payment_provider text,
  ADD COLUMN IF NOT EXISTS provider_account_id uuid,
  ADD COLUMN IF NOT EXISTS merchant_account_id uuid,
  ADD COLUMN IF NOT EXISTS provider_payment_method_id text,
  ADD COLUMN IF NOT EXISTS provider_customer_id text,
  ADD COLUMN IF NOT EXISTS provider_mandate_ref text,
  ADD COLUMN IF NOT EXISTS network_tx_id text,
  ADD COLUMN IF NOT EXISTS scheme_ref text,
  ADD COLUMN IF NOT EXISTS consent_id uuid,
  ADD COLUMN IF NOT EXISTS mit_eligible boolean NOT NULL DEFAULT false;

RESET lock_timeout;
