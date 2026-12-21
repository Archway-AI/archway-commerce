-- migrate: no-transaction
-- 0510: an outcome that is not known, and a durable report of an outcome to the decider (lane BASE0). Applied once; never edit it after it is applied. Additive.
-- The lane named it 0299; it is numbered 0510 because the runner refuses a file numbered below one already applied (m1/v1 had reached 0500).
--
-- cm__gov_requests.status gains 'outcome_unknown': the action may have had its effect (a provider timed out) and its end is not known. The same
-- idempotency key may run it again. cm__gov_receipts.event gains the same word.
-- 'closed' (status, receipt event, outbox state): an owner ended a request that Base holds, here, with a reason (cm.approval.close, BASE0B). Base is told nothing.
-- cm__gov_outcome_outbox holds the outcome of a request that Base has not yet been told: one row per request, retried with backoff by the cron route
-- /internal/governance/deliver-outcomes until Base accepts it or refuses it. It is empty in standalone mode.
-- A file with no transaction is not atomic: it can stop part way, is not recorded, and starts again from its first statement, so every statement
-- below is guarded: run on a database that already has this file, it changes nothing. The two CHECKs are replaced NOT VALID (a catalog change that does not
-- scan the table) only while the old one is still there, and validated on their own (it scans the rows but blocks no writes) only while one is not
-- validated; the index on cm__gov_requests, which grows, is built CONCURRENTLY (VBASE0 LOW 9) unless a valid one with this definition exists. The new table is empty.
-- lock_timeout is the session's for the catalog changes (as 0480-0490's SET LOCAL, which a file with no transaction cannot use) and is reset before the index build,
-- which has to wait for older transactions.
-- cm__gov_requests.first_run_at: when a caller first claimed the request to run it (BASE0B, VBASE0 MED 2). A payment link's life and the window in which an
-- earlier try's session is looked for count from here, not from when the request was made: a request approved a day late must still get a full link.
SET lock_timeout = '5s';
ALTER TABLE base.cm__gov_requests ADD COLUMN IF NOT EXISTS first_run_at timestamptz;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__gov_requests'::regclass AND conname = 'cm__gov_requests_status_check' AND pg_catalog.pg_get_constraintdef(oid) LIKE '%''closed''%') THEN
    ALTER TABLE base.cm__gov_requests DROP CONSTRAINT IF EXISTS cm__gov_requests_status_check;
    ALTER TABLE base.cm__gov_requests ADD CONSTRAINT cm__gov_requests_status_check
      CHECK (status IN ('pending','approved','rejected','executed','failed','expired','outcome_unknown','closed')) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__gov_requests'::regclass AND conname = 'cm__gov_requests_status_check' AND NOT convalidated) THEN
    ALTER TABLE base.cm__gov_requests VALIDATE CONSTRAINT cm__gov_requests_status_check;
  END IF;
END $$;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__gov_receipts'::regclass AND conname = 'cm__gov_receipts_event_check' AND pg_catalog.pg_get_constraintdef(oid) LIKE '%''closed''%') THEN
    ALTER TABLE base.cm__gov_receipts DROP CONSTRAINT IF EXISTS cm__gov_receipts_event_check;
    ALTER TABLE base.cm__gov_receipts ADD CONSTRAINT cm__gov_receipts_event_check
      CHECK (event IN ('denied','requested','approved','rejected','executed','failed','expired','outcome_unknown','closed')) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__gov_receipts'::regclass AND conname = 'cm__gov_receipts_event_check' AND NOT convalidated) THEN
    ALTER TABLE base.cm__gov_receipts VALIDATE CONSTRAINT cm__gov_receipts_event_check;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS base.cm__gov_outcome_outbox (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  request_id uuid NOT NULL,
  -- What Base is to be told: {ok:true,detail?}, {ok:false,error} or {unknown:true,reason}. A newer outcome of the same request replaces an undelivered one.
  outcome jsonb NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','delivered','refused','closed')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  -- The last failure: why Base could not be told, or the code of the refusal that ended the retries.
  last_error text,
  delivered_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, request_id),
  FOREIGN KEY (org_id, request_id) REFERENCES base.cm__gov_requests (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__gov_outcome_outbox_due_ix ON base.cm__gov_outcome_outbox (next_attempt_at) WHERE state = 'pending';

-- The start-up check "does Base still hold requests" (standalone mode) and its per-request guard read only rows that Base made.
-- A half-built index (an earlier build stopped part way) or one with another definition is dropped; a valid one with this definition stays and nothing is rebuilt.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'base' AND c.relname = 'cm__gov_requests_base_open_ix' AND (NOT i.indisvalid OR NOT i.indisready OR pg_catalog.pg_get_indexdef(i.indexrelid) NOT LIKE '%outcome_unknown%')) THEN
    DROP INDEX base.cm__gov_requests_base_open_ix;
  END IF;
END $$;
RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__gov_requests_base_open_ix ON base.cm__gov_requests (org_id) WHERE base_request_id IS NOT NULL AND status IN ('pending','approved','outcome_unknown');
