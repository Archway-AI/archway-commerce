-- 0744: a draft's commit that failed after Stripe changed (gate finding A-P1-1 on PR #139).
-- cm__subscription_drafts.stripe_restore_due_at: the commit failed after a Stripe write and owes Stripe the contract's state. The commit's own
--   restore clears it; if that restore did not reach Stripe, the contract's next commit sends all it bills and clears it.
-- Additive: one nullable column; code deployed before it reads and writes as before.
-- Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__subscription_drafts ADD COLUMN IF NOT EXISTS stripe_restore_due_at timestamptz;
COMMIT;
