-- 0542 (lane RECON3): a finding for a Stripe payment that no order owns keeps the payment intent of that payment, so the check can close the finding once an
-- order books the payment as an order edit's (cm__payment_transactions names the payment intent, the finding names the session or the charge).
-- Additive and replay-safe: code that does not know the column neither reads nor writes it. Run this file, then deploy. A null intent is a finding made before
-- the file, or one about something that is not a payment; those close as they did.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__reconcile_findings ADD COLUMN IF NOT EXISTS payment_intent text;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cm__reconcile_findings_payment_intent_ck') THEN
    ALTER TABLE base.cm__reconcile_findings ADD CONSTRAINT cm__reconcile_findings_payment_intent_ck CHECK (payment_intent IS NULL OR payment_intent ~ '^[A-Za-z0-9_:.-]{1,255}$');
  END IF;
END $$;
COMMIT;
