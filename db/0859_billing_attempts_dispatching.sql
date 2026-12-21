-- migrate: no-transaction
SET lock_timeout = '5s';
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint
                 WHERE conrelid = 'base.cm__subscription_billing_attempts'::regclass
                   AND conname = 'cm__subscription_billing_attempts_status_check_v2') THEN
    ALTER TABLE base.cm__subscription_billing_attempts
      ADD CONSTRAINT cm__subscription_billing_attempts_status_check_v2
      CHECK (status IN ('success', 'failure', 'challenged', 'dispatching')) NOT VALID;
  END IF;
END;
$$;
ALTER TABLE base.cm__subscription_billing_attempts
  VALIDATE CONSTRAINT cm__subscription_billing_attempts_status_check_v2;
ALTER TABLE base.cm__subscription_billing_attempts
  DROP CONSTRAINT IF EXISTS cm__subscription_billing_attempts_status_check;
RESET lock_timeout;
