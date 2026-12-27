-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

-- A final warehouse decision refers back to the inspection it resolves.
-- The original receipt remains immutable, even when decisions arrive in parts.
ALTER TABLE base.cm__return_dispositions ADD COLUMN IF NOT EXISTS resolves_disposition_id uuid;
DO $inspection$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__return_dispositions'::regclass
      AND conname = 'cm__return_dispositions_resolves_fk') THEN
    ALTER TABLE base.cm__return_dispositions ADD CONSTRAINT cm__return_dispositions_resolves_fk
      FOREIGN KEY (org_id, resolves_disposition_id) REFERENCES base.cm__return_dispositions (org_id, id) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__return_dispositions'::regclass
      AND conname = 'cm__return_dispositions_resolution_check') THEN
    ALTER TABLE base.cm__return_dispositions ADD CONSTRAINT cm__return_dispositions_resolution_check
      CHECK (resolves_disposition_id IS NULL OR (id <> resolves_disposition_id AND disposition_type <> 'PROCESSING_REQUIRED')) NOT VALID;
  END IF;
END
$inspection$;
ALTER TABLE base.cm__return_dispositions VALIDATE CONSTRAINT cm__return_dispositions_resolves_fk;
ALTER TABLE base.cm__return_dispositions VALIDATE CONSTRAINT cm__return_dispositions_resolution_check;
RESET lock_timeout;
