-- 0745: an unskip in progress (gate finding B-P1-1 on PR #139). subscriptionBillingCycleUnskip marks the skip it gives back, under the contract's
-- lock and before it asks Stripe anything; a skip or another unskip of the contract is refused while the mark is there. The unskip's own end, or
-- the restore of Stripe's pause after it failed, clears the mark (unskip_started_at); unskip_request_id stays as the request that gave the skip back.
-- Additive: two nullable columns; code deployed before it reads and writes as before.
-- Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__subscription_skips ADD COLUMN IF NOT EXISTS unskip_request_id text;
ALTER TABLE base.cm__subscription_skips ADD COLUMN IF NOT EXISTS unskip_started_at timestamptz;
COMMIT;
