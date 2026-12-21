-- 0804: a subscription draft's staged status, next billing date and commit recovery.
-- subscriptionDraftUpdate and subscriptionDraftCommit are separate requests, so the draft keeps what the commit applies, as it keeps a note or a line:
-- cm__subscription_drafts.contract_status: 'active' | 'paused' | 'cancelled', the status the commit moves the contract to (the same Stripe change and
--   events as the pause, resume and cancel actions: src/subscriptions/contracts.ts). NULL: the draft leaves the contract's status as it is, and so does
--   every draft opened before this file. It is not the draft's own `status` ('open' or 'committed').
-- cm__subscription_drafts.next_billing_at: the contract's next billing date the commit sets (the same Stripe change as subscriptionContractSetNextBillingDate).
--   NULL: the commit leaves the date as it is.
-- base_digest records the canonical digest of an existing contract's lines, delivery price, note, custom attributes and active discounts at draft open.
--   NULL for drafts opened before this migration and drafts that create a contract.
-- status_change_sent_attempt records a draft commit attempt that sent its staged change to Stripe and left its outcome unknown.
--   NULL initially. Editing the staged status or committing the draft clears it.
-- All four columns are nullable with no default or constraint. Adding them does not rewrite existing rows.
-- Deploy order: run this file, then deploy. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__subscription_drafts ADD COLUMN IF NOT EXISTS contract_status text;
ALTER TABLE base.cm__subscription_drafts ADD COLUMN IF NOT EXISTS next_billing_at timestamptz;
ALTER TABLE base.cm__subscription_drafts ADD COLUMN IF NOT EXISTS base_digest text;
ALTER TABLE base.cm__subscription_drafts ADD COLUMN IF NOT EXISTS status_change_sent_attempt integer;
COMMIT;
