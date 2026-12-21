-- NULL leaves the contract's delivery method unchanged, including on existing drafts.
-- Apply before deploying the draft reader and writer. No default or table rewrite.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__subscription_drafts ADD COLUMN IF NOT EXISTS delivery_method jsonb;
COMMIT;
