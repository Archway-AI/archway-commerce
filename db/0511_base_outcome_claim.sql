BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__gov_outcome_outbox ADD COLUMN IF NOT EXISTS claim_id uuid;

COMMIT;
