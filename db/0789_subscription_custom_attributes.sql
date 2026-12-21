-- 0789 (lane OPSPARITY1): a subscription contract's own custom attributes (Shopify's SubscriptionContract.customAttributes), which each renewal order
-- carries as its attributes (the order webhook's note_attributes).
-- cm__subscription_contracts.custom_attributes: a contract made at checkout starts with its origin order's attributes; one made through the Admin API
--   with the ones it was given; staff change them through a draft. NULL on a contract made before this file: such a contract reads its origin order's
--   attributes (src/subscriptions/custom-attributes.ts), so no row is backfilled and a contract made by the engine deployed before this file renews
--   as it did.
-- cm__subscription_drafts.custom_attributes: the draft's copy, written to the contract at commit. NULL on a draft opened before this file: its commit
--   leaves the contract's as they are.
-- A privacy erasure sets both to '[]' for the person's contracts and drafts (src/customer/privacy.ts), as it empties an order's attributes.
-- Additive: two nullable columns with no default, so adding them rewrites no row; code deployed before it reads and writes as before.
-- Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__subscription_contracts ADD COLUMN IF NOT EXISTS custom_attributes jsonb;
ALTER TABLE base.cm__subscription_drafts ADD COLUMN IF NOT EXISTS custom_attributes jsonb;
COMMIT;
