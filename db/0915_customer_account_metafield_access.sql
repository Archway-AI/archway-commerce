-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

-- Existing values remain private until a merchant explicitly grants access.
ALTER TABLE base.cm__metafield_definitions
  ADD COLUMN IF NOT EXISTS customer_account_access text NOT NULL DEFAULT 'NONE';

DO $access$
BEGIN
  IF NOT EXISTS (
    SELECT FROM pg_constraint WHERE conname = 'cm__metafield_definitions_account_access'
      AND conrelid = 'base.cm__metafield_definitions'::regclass
  ) THEN
    ALTER TABLE base.cm__metafield_definitions
      ADD CONSTRAINT cm__metafield_definitions_account_access
      CHECK (customer_account_access = 'NONE' OR
        (owner_type = 'CUSTOMER' AND app_id IS NULL AND customer_account_access IN ('READ', 'READ_WRITE'))) NOT VALID;
  END IF;
END
$access$;

ALTER TABLE base.cm__metafield_definitions VALIDATE CONSTRAINT cm__metafield_definitions_account_access;
RESET lock_timeout;
