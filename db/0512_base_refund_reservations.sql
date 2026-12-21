-- migrate: no-transaction
SET lock_timeout = '5s';

ALTER TABLE base.cm__refunds ADD COLUMN IF NOT EXISTS base_refund_request_id uuid;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                 WHERE conrelid = 'base.cm__refunds'::regclass AND conname = 'cm__refunds_base_request_fk') THEN
    ALTER TABLE base.cm__refunds ADD CONSTRAINT cm__refunds_base_request_fk
      FOREIGN KEY (org_id, base_refund_request_id) REFERENCES base.cm__gov_requests (org_id, id) NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
             WHERE conrelid = 'base.cm__refunds'::regclass AND conname = 'cm__refunds_base_request_fk' AND NOT convalidated) THEN
    ALTER TABLE base.cm__refunds VALIDATE CONSTRAINT cm__refunds_base_request_fk;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index
             WHERE indexrelid = to_regclass('base.cm__gov_requests_base_refund_order_ix')
               AND (NOT indisvalid OR NOT indisready)) THEN
    DROP INDEX base.cm__gov_requests_base_refund_order_ix;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index
             WHERE indexrelid = to_regclass('base.cm__gov_requests_base_id_ix')
               AND (NOT indisvalid OR NOT indisready)) THEN
    DROP INDEX base.cm__gov_requests_base_id_ix;
  END IF;
END $$;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__gov_requests_base_refund_order_ix ON base.cm__gov_requests
  (org_id, (CASE
    WHEN (params ->> 'idOrNumber') ~ '^[0-9]{1,9}$' THEN 'n:' || ltrim(params ->> 'idOrNumber', '0')
    WHEN (params ->> 'idOrNumber') ~ '^[0-9]{10,18}$' THEN 'l:' || ltrim(params ->> 'idOrNumber', '0')
    ELSE 'u:' || lower(params ->> 'idOrNumber') END))
  WHERE action = 'cm.payment.refund' AND executor = 'base'
    AND status IN ('pending', 'approved', 'outcome_unknown', 'closed', 'executed');

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__gov_requests_base_id_ix ON base.cm__gov_requests (org_id, base_request_id)
  WHERE base_request_id IS NOT NULL;

RESET lock_timeout;
