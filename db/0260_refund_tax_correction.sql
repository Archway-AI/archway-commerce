-- A refund whose tax was reversed and that the bank later returned (status failed) owes Stripe Tax a correction: the reversed amount sold again.
-- This column holds that correction's transaction id, so it is made once. The correction owed is the row's own state: failed, reversed, not yet corrected.
BEGIN;
ALTER TABLE base.cm__refunds ADD COLUMN IF NOT EXISTS tax_correction_id text;
COMMIT;
