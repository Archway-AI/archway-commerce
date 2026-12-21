-- migrate: no-transaction
-- 0725: where a line's, an edit's, a payment's, a refund's and a return line's tax is recorded (lane TAXCALC). Not applied outside lane databases
-- (TAXREC4 round 2, owner fact): rewritten in place so no step holds a lock that stops writers while it reads a table.
--   * Each column is added on its own, nullable and with no default: a change to the catalogue only, under ACCESS EXCLUSIVE for an instant.
--   * Each CHECK is added NOT VALID (an instant, the same lock), then validated by its own statement under SHARE UPDATE EXCLUSIVE, which lets reads
--     and writes go on while it reads the table. The constraint names are the ones the inline CHECKs got, so the schema is the same.
-- Statements run one at a time with no transaction (src/db/migration-sql.ts). Each waits at most 5 s for its lock and is safe to repeat.
SET lock_timeout = '5s';

ALTER TABLE base.cm__order_lines ADD COLUMN IF NOT EXISTS tax_reference text, ADD COLUMN IF NOT EXISTS edited_tax_minor bigint;
ALTER TABLE base.cm__order_edits ADD COLUMN IF NOT EXISTS allocated_tax_minor bigint, ADD COLUMN IF NOT EXISTS tax_reconciliation_error text;
ALTER TABLE base.cm__payment_transactions ADD COLUMN IF NOT EXISTS edit_allocations jsonb;
ALTER TABLE base.cm__refunds ADD COLUMN IF NOT EXISTS tax_reversal_legs jsonb, ADD COLUMN IF NOT EXISTS return_id uuid,
  ADD COLUMN IF NOT EXISTS return_tax_credits jsonb;
ALTER TABLE base.cm__return_lines ADD COLUMN IF NOT EXISTS credit_minor bigint, ADD COLUMN IF NOT EXISTS credit_tax_minor bigint;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__order_lines'::regclass AND conname = 'cm__order_lines_edited_tax_minor_check') THEN
    ALTER TABLE base.cm__order_lines ADD CONSTRAINT cm__order_lines_edited_tax_minor_check CHECK (edited_tax_minor >= 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__return_lines'::regclass AND conname = 'cm__return_lines_credit_minor_check') THEN
    ALTER TABLE base.cm__return_lines ADD CONSTRAINT cm__return_lines_credit_minor_check CHECK (credit_minor >= 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__return_lines'::regclass AND conname = 'cm__return_lines_check2') THEN
    ALTER TABLE base.cm__return_lines ADD CONSTRAINT cm__return_lines_check2 CHECK (credit_tax_minor >= 0 AND credit_tax_minor <= credit_minor) NOT VALID;
  END IF;
END $$;

ALTER TABLE base.cm__order_lines VALIDATE CONSTRAINT cm__order_lines_edited_tax_minor_check;
ALTER TABLE base.cm__return_lines VALIDATE CONSTRAINT cm__return_lines_credit_minor_check;
ALTER TABLE base.cm__return_lines VALIDATE CONSTRAINT cm__return_lines_check2;

RESET lock_timeout;
