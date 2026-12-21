-- DUN also supplies this column in 0200_subscription_dunning.sql.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__selling_plans ADD COLUMN IF NOT EXISTS trial_days integer NOT NULL DEFAULT 0 CHECK (trial_days BETWEEN 0 AND 730);
COMMIT;
