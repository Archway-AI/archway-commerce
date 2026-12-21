-- 0741: a subscription contract made through the Admin API (CORE-SUB-2: subscriptionContractCreate, subscriptionContractAtomicCreate), not by a checkout.
-- Such a contract has no checkout and no origin order, so both columns may be null. It ships to the address its creator gave (Shopify's
-- SubscriptionDeliveryMethodInput shipping address and option title), kept in delivery_method; a contract made by a checkout keeps null there and
-- ships to its origin order's address as before.
-- A draft of a contract not made yet has no contract until its commit: contract_id is null, and proposal holds what the contract will be (its
-- customer, currency, next billing date, billing and delivery policy, saved card and delivery method). The commit sets contract_id; proposal stays.
-- Additive: two columns lose NOT NULL and three nullable columns are added; code deployed before it writes every column as before.
-- Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__subscription_contracts ALTER COLUMN checkout_id DROP NOT NULL;
ALTER TABLE base.cm__subscription_contracts ALTER COLUMN origin_order_id DROP NOT NULL;
ALTER TABLE base.cm__subscription_contracts ADD COLUMN IF NOT EXISTS delivery_method jsonb;
ALTER TABLE base.cm__subscription_drafts ALTER COLUMN contract_id DROP NOT NULL;
ALTER TABLE base.cm__subscription_drafts ADD COLUMN IF NOT EXISTS proposal jsonb;
ALTER TABLE base.cm__subscription_drafts DROP CONSTRAINT IF EXISTS cm__subscription_drafts_contract_or_proposal;
ALTER TABLE base.cm__subscription_drafts ADD CONSTRAINT cm__subscription_drafts_contract_or_proposal CHECK (contract_id IS NOT NULL OR proposal IS NOT NULL);
COMMIT;
