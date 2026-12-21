BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__orders ADD COLUMN IF NOT EXISTS commit_duration_ms real;
COMMIT;
