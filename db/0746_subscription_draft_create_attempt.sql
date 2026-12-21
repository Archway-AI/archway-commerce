-- 0746: a new contract's commit that failed after it asked Stripe for the subscription (gate finding A-P2-1 on PR #139).
-- cm__subscription_drafts.create_attempt: how many such commits of the draft failed. The subscription's Stripe keys carry it, so a retry asks
--   Stripe for a new subscription instead of the one the failed commit made, which is cancelled (inline, or by Stripe's event for it).
-- Additive: one column with a default; code deployed before it reads and writes as before.
-- Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__subscription_drafts ADD COLUMN IF NOT EXISTS create_attempt integer NOT NULL DEFAULT 0 CHECK (create_attempt >= 0);
COMMIT;
