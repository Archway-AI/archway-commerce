-- migrate: no-transaction
-- 0729: the merchandise credits that fund an edit's purchase and their Stripe Tax reversals (lane TAXCALC). Not applied outside lane databases
-- (TAXREC4 round 2, owner fact): rewritten in place so no step holds a lock that stops writers while it builds an index or reads a table. The
-- schema is the one the single-transaction text gave.
--   1. cm__order_edits gets exchange_sale_minor (nullable) and exchange_funded_minor (NOT NULL DEFAULT 0, a constant default kept in the
--      catalogue, so no row is rewritten): ACCESS EXCLUSIVE for an instant.
--   2. The payment tax range of cm__order_edit_tax_payments is widened to allow 0: the new CHECK is added NOT VALID (an instant), validated by
--      its own statement (SHARE UPDATE EXCLUSIVE: reads and writes go on), and only then is the old CHECK dropped (an instant).
--   3. The funded-tax-due index on cm__order_edits is built CONCURRENTLY (SHARE UPDATE EXCLUSIVE). An index a stopped build left invalid is
--      renamed and dropped CONCURRENTLY first; a valid one is kept.
--   4. cm__edit_tax_transfers is new and empty, created with no foreign key. Each foreign key is then added NOT VALID by its own statement
--      (SHARE ROW EXCLUSIVE on the one table it references, for an instant) and validated by its own statement (ROW SHARE on that table: reads
--      and writes go on). One statement never locks cm__orders and cm__order_edits together, so a writer that holds one and waits for the other
--      cannot close a cycle with it. Its indexes are built CONCURRENTLY too, with the same repair.
-- Statements run one at a time with no transaction (src/db/migration-sql.ts). Each waits at most 5 s for a lock and is safe to repeat.
SET lock_timeout = '5s';

ALTER TABLE base.cm__order_edits
  ADD COLUMN IF NOT EXISTS exchange_sale_minor bigint,
  ADD COLUMN IF NOT EXISTS exchange_funded_minor bigint NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='base.cm__order_edit_tax_payments'::regclass AND conname='cm__order_edit_tax_payments_check')
    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='base.cm__order_edit_tax_payments'::regclass AND conname='cm__edit_payment_tax_range') THEN
    ALTER TABLE base.cm__order_edit_tax_payments ADD CONSTRAINT cm__edit_payment_tax_range CHECK (tax_minor BETWEEN 0 AND amount_minor) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='base.cm__order_edit_tax_payments'::regclass AND conname='cm__edit_payment_tax_range' AND NOT convalidated) THEN
    ALTER TABLE base.cm__order_edit_tax_payments VALIDATE CONSTRAINT cm__edit_payment_tax_range;
  END IF;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='base.cm__order_edit_tax_payments'::regclass AND conname='cm__edit_payment_tax_range')
    AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='base.cm__order_edit_tax_payments'::regclass AND conname='cm__order_edit_tax_payments_check') THEN
    ALTER TABLE base.cm__order_edit_tax_payments DROP CONSTRAINT cm__order_edit_tax_payments_check;
  END IF;
END $$;

DROP INDEX CONCURRENTLY IF EXISTS base.cm__order_edits_funded_tax_due_invalid;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.cm__order_edits_funded_tax_due') AND NOT (indisvalid AND indisready)) THEN
    ALTER INDEX base.cm__order_edits_funded_tax_due RENAME TO cm__order_edits_funded_tax_due_invalid;
  END IF;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__order_edits_funded_tax_due_invalid;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__order_edits_funded_tax_due ON base.cm__order_edits (org_id, order_id)
  WHERE exchange_sale_minor > 0 AND exchange_sale_minor <= exchange_funded_minor + coalesce(allocated_paid_minor, 0)
    AND tax_transaction_id IS NULL AND tax_reconciliation_error IS NULL;

CREATE TABLE IF NOT EXISTS base.cm__edit_tax_transfers (
  org_id uuid NOT NULL,
  order_id uuid NOT NULL,
  edit_id uuid NOT NULL,
  credit_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  source_edit_id uuid,
  reference text,
  gross_minor bigint NOT NULL CHECK (gross_minor > 0),
  tax_minor bigint NOT NULL CHECK (tax_minor BETWEEN 0 AND gross_minor),
  reversal_id text,
  error text,
  PRIMARY KEY (org_id, edit_id, credit_id)
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__edit_tax_transfers'::regclass AND conname = 'cm__edit_tax_transfers_org_id_order_id_fkey') THEN
    ALTER TABLE base.cm__edit_tax_transfers ADD CONSTRAINT cm__edit_tax_transfers_org_id_order_id_fkey
      FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders(org_id, id) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__edit_tax_transfers'::regclass AND conname = 'cm__edit_tax_transfers_org_id_edit_id_fkey') THEN
    ALTER TABLE base.cm__edit_tax_transfers ADD CONSTRAINT cm__edit_tax_transfers_org_id_edit_id_fkey
      FOREIGN KEY (org_id, edit_id) REFERENCES base.cm__order_edits(org_id, id) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__edit_tax_transfers'::regclass AND conname = 'cm__edit_tax_transfers_org_id_source_edit_id_fkey') THEN
    ALTER TABLE base.cm__edit_tax_transfers ADD CONSTRAINT cm__edit_tax_transfers_org_id_source_edit_id_fkey
      FOREIGN KEY (org_id, source_edit_id) REFERENCES base.cm__order_edits(org_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__edit_tax_transfers VALIDATE CONSTRAINT cm__edit_tax_transfers_org_id_order_id_fkey;
ALTER TABLE base.cm__edit_tax_transfers VALIDATE CONSTRAINT cm__edit_tax_transfers_org_id_edit_id_fkey;
ALTER TABLE base.cm__edit_tax_transfers VALIDATE CONSTRAINT cm__edit_tax_transfers_org_id_source_edit_id_fkey;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__edit_tax_transfers_order_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__edit_tax_transfers_pending_invalid;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.cm__edit_tax_transfers_order') AND NOT (indisvalid AND indisready)) THEN
    ALTER INDEX base.cm__edit_tax_transfers_order RENAME TO cm__edit_tax_transfers_order_invalid;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.cm__edit_tax_transfers_pending') AND NOT (indisvalid AND indisready)) THEN
    ALTER INDEX base.cm__edit_tax_transfers_pending RENAME TO cm__edit_tax_transfers_pending_invalid;
  END IF;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__edit_tax_transfers_order_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__edit_tax_transfers_pending_invalid;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__edit_tax_transfers_order ON base.cm__edit_tax_transfers (org_id, order_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__edit_tax_transfers_pending ON base.cm__edit_tax_transfers (org_id)
  WHERE reversal_id IS NULL AND error IS NULL;

RESET lock_timeout;
