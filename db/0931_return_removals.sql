-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

-- Keep the line identity for delivery history. The first removal freezes the
-- credit basis so that repeated reductions round just once per component.
ALTER TABLE base.cm__return_lines
  ADD COLUMN IF NOT EXISTS original_quantity integer,
  ADD COLUMN IF NOT EXISTS original_credit_minor bigint,
  ADD COLUMN IF NOT EXISTS original_credit_tax_minor bigint;

DO $removal$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__return_lines'::regclass AND conname = 'cm__return_lines_removal_check') THEN
    ALTER TABLE base.cm__return_lines ADD CONSTRAINT cm__return_lines_removal_check CHECK (
      (original_quantity IS NULL AND original_credit_minor IS NULL AND original_credit_tax_minor IS NULL AND quantity > 0)
      OR (original_quantity IS NOT NULL AND original_credit_minor IS NOT NULL AND original_credit_tax_minor IS NOT NULL
        AND quantity >= 0 AND original_quantity > quantity
        AND original_credit_minor >= original_credit_tax_minor AND original_credit_tax_minor >= 0
        AND credit_minor IS NOT NULL AND credit_tax_minor IS NOT NULL
        AND credit_minor <= original_credit_minor AND credit_tax_minor <= original_credit_tax_minor
        AND (quantity > 0 OR (credit_minor = 0 AND restocking_fee_minor = 0)))
    ) NOT VALID;
  END IF;
END
$removal$;
ALTER TABLE base.cm__return_lines VALIDATE CONSTRAINT cm__return_lines_removal_check;
ALTER TABLE base.cm__return_lines DROP CONSTRAINT IF EXISTS cm__return_lines_quantity_check;

RESET lock_timeout;
