BEGIN;
SET LOCAL lock_timeout = '5s';

UPDATE base.cm__gov_requests
SET status = 'pending', updated_at = now()
WHERE status = 'expired' AND base_request_id IS NOT NULL;

COMMIT;
