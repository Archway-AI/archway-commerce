-- 0716 (0290 on lane FIN1): the Finance section's cache of the shop's own Stripe account (lane FIN1, docs/finance.md). Applied once; never edit it after it is applied. Additive.
--
-- Payouts and balance transactions are copied from Stripe, keyed by (org_id, Stripe id), and re-copied idempotently. The balance and the time of the last
-- good sync are in cm__finance_state. legacy_id is the number in the Shopify gid (ShopifyPaymentsPayout, ShopifyPaymentsBalanceTransaction,
-- ShopifyPaymentsDispute); it comes from an identity column, not from cm__shops.next_legacy_id.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__payouts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  stripe_payout_id text NOT NULL CHECK (stripe_payout_id ~ '^po_'),
  legacy_id bigint GENERATED ALWAYS AS IDENTITY,
  status text NOT NULL CHECK (status IN ('pending', 'in_transit', 'paid', 'failed', 'canceled')),
  amount_minor bigint NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  arrival_date timestamptz NOT NULL,
  stripe_created_at timestamptz NOT NULL,
  automatic boolean NOT NULL,
  livemode boolean NOT NULL,
  -- When this payout's balance transactions were last listed in full. Due again whenever the payout changes after it (updated_at).
  transactions_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, stripe_payout_id),
  UNIQUE (org_id, legacy_id)
);
CREATE INDEX IF NOT EXISTS cm__payouts_arrival_ix ON base.cm__payouts (org_id, arrival_date DESC, legacy_id DESC);
CREATE INDEX IF NOT EXISTS cm__payouts_created_ix ON base.cm__payouts (org_id, stripe_created_at DESC);

CREATE TABLE IF NOT EXISTS base.cm__balance_transactions (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  stripe_balance_transaction_id text NOT NULL CHECK (stripe_balance_transaction_id ~ '^txn_'),
  legacy_id bigint GENERATED ALWAYS AS IDENTITY,
  -- Shopify's ShopifyPaymentsTransactionType, from Stripe's reporting_category (src/finance/mapping.ts).
  type text NOT NULL,
  stripe_type text NOT NULL,
  reporting_category text NOT NULL,
  amount_minor bigint NOT NULL,
  fee_minor bigint NOT NULL,
  net_minor bigint NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status text NOT NULL CHECK (status IN ('available', 'pending')),
  stripe_created_at timestamptz NOT NULL,
  available_on timestamptz NOT NULL,
  source_id text,
  source_kind text,
  charge_id text,
  payment_intent_id text,
  refund_id text,
  dispute_id text,
  -- The payout this transaction was paid out in; null until a listing of that payout names it.
  stripe_payout_id text,
  -- The order the money belongs to, resolved from the charge, payment intent, refund or dispute; re-resolved on every sync while null.
  order_id uuid,
  livemode boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, stripe_balance_transaction_id),
  UNIQUE (org_id, legacy_id),
  FOREIGN KEY (org_id, stripe_payout_id) REFERENCES base.cm__payouts (org_id, stripe_payout_id)
);
CREATE INDEX IF NOT EXISTS cm__balance_transactions_created_ix ON base.cm__balance_transactions (org_id, stripe_created_at DESC, legacy_id DESC);
CREATE INDEX IF NOT EXISTS cm__balance_transactions_payout_ix ON base.cm__balance_transactions (org_id, stripe_payout_id);
CREATE INDEX IF NOT EXISTS cm__balance_transactions_unlinked_ix ON base.cm__balance_transactions (org_id) WHERE order_id IS NULL;

CREATE TABLE IF NOT EXISTS base.cm__finance_state (
  org_id uuid NOT NULL PRIMARY KEY REFERENCES base.orgs (id),
  -- Stripe's balance at the last good sync: [{ "currency": "USD", "amountMinor": "1250" }].
  available jsonb NOT NULL DEFAULT '[]',
  pending jsonb NOT NULL DEFAULT '[]',
  synced_at timestamptz,
  attempted_at timestamptz,
  last_error text,
  -- One sync at a time per shop: a run claims the lease, and a lease past this time is stale (its run crashed or outlived it).
  sync_lease_until timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- The finance scope (Shopify's "View payouts" permission) beside customer_pii. Widens 0026's list; every stored value still passes.
ALTER TABLE base.cm__gov_keys DROP CONSTRAINT IF EXISTS cm__gov_keys_scopes_check;
ALTER TABLE base.cm__gov_keys ADD CONSTRAINT cm__gov_keys_scopes_check CHECK (scopes <@ ARRAY['customer_pii', 'finance']::text[]);

-- A dispute's number for its ShopifyPaymentsDispute gid. Existing rows are numbered as the column is added.
ALTER TABLE base.cm__disputes ADD COLUMN IF NOT EXISTS legacy_id bigint GENERATED ALWAYS AS IDENTITY;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__disputes'::regclass AND conname = 'cm__disputes_org_legacy_key') THEN
    ALTER TABLE base.cm__disputes ADD CONSTRAINT cm__disputes_org_legacy_key UNIQUE (org_id, legacy_id);
  END IF;
END $$;

COMMIT;
