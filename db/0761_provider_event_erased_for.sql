-- 0761 (lane SECFIX1): a provider event that a customer's erasure matched while it still waited to be processed keeps its body, because its replay books
-- the money (a renewal order, a dispute's reason). `erased_for` records whose erasure kept it, so a repeat erasure after it is processed can clear it:
-- the addresses that matched it are gone by then. Numbered above 0760, which m1/v1 reached first.
-- Adds a nullable column with no default: no table rewrite. Replay-safe. Deploy order: run this file, then deploy.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__provider_events ADD COLUMN IF NOT EXISTS erased_for uuid[];
COMMIT;
