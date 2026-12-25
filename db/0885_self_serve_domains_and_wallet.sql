-- migrate: no-transaction
-- migrate: deploy=expand
-- 0885: self-serve custom domains and Archway Shipping wallet funding.
--   * base.cm__domains: the DNS ownership challenge of a domain an owner connected from Settings > Domains (src/shop/domains-admin.ts). The token is
--     the value of the TXT record `_archway-verify.<host>`; it proves control of the name, not a secret. A row the platform bound has none.
--   * base.cm__shipping_accounts: when a tokenized wallet method was last attached to the account's EasyPost wallet and its priority. The Stripe
--     customer and payment method references are never stored (src/fulfillment/managed-shipping.ts).
-- Nullable columns without defaults are metadata-only; the priority check is added NOT VALID (no scan) and validated separately, as db/0830 does. Every statement is replay-safe.
SET lock_timeout = '5s';

ALTER TABLE base.cm__domains
  ADD COLUMN IF NOT EXISTS verification_token text,
  ADD COLUMN IF NOT EXISTS verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS dns_checked_at timestamptz;

ALTER TABLE base.cm__shipping_accounts
  ADD COLUMN IF NOT EXISTS wallet_funded_at timestamptz,
  ADD COLUMN IF NOT EXISTS wallet_method_priority text;


DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__shipping_accounts'::regclass AND conname = 'cm__shipping_accounts_wallet_method_priority_check') THEN
    ALTER TABLE base.cm__shipping_accounts ADD CONSTRAINT cm__shipping_accounts_wallet_method_priority_check
      CHECK (wallet_method_priority IN ('primary', 'secondary')) NOT VALID;
  END IF;
END
$do$;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__shipping_accounts'::regclass AND conname = 'cm__shipping_accounts_wallet_method_priority_check' AND NOT convalidated) THEN
    ALTER TABLE base.cm__shipping_accounts VALIDATE CONSTRAINT cm__shipping_accounts_wallet_method_priority_check;
  END IF;
END
$do$;

RESET lock_timeout;
