-- migrate: no-transaction
-- 0726: the tax a hand-recorded sale carried, and which payment paid which edit's tax (lane TAXCALC). Not applied outside lane databases (TAXREC4
-- round 2, owner fact): rewritten in place so no step holds a lock that stops writers while it reads a table.
--   * cm__orders.manual_tax_sale_minor is added nullable with no default (catalogue only), then its CHECK NOT VALID (an instant) and validated
--     by its own statement under SHARE UPDATE EXCLUSIVE, which lets reads and writes go on. The name is the one the inline CHECK got.
--   * cm__order_edit_tax_payments is new and empty, created with no foreign key. Each foreign key is then added NOT VALID by its own
--     statement (SHARE ROW EXCLUSIVE on the one table it references, for an instant: writes to it wait that long, at most the 5 s
--     lock_timeout) and validated by its own statement (ROW SHARE on that table: reads and writes go on). One statement never locks
--     cm__order_edits and cm__payment_transactions together, so it cannot close a cycle with a writer that holds one and waits for the other.
-- Statements run one at a time with no transaction (src/db/migration-sql.ts). Each is safe to repeat.
SET lock_timeout = '5s';

ALTER TABLE base.cm__orders ADD COLUMN IF NOT EXISTS manual_tax_sale_minor bigint;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__orders'::regclass AND conname = 'cm__orders_manual_tax_sale_minor_check') THEN
    ALTER TABLE base.cm__orders ADD CONSTRAINT cm__orders_manual_tax_sale_minor_check CHECK (manual_tax_sale_minor >= 0) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__orders VALIDATE CONSTRAINT cm__orders_manual_tax_sale_minor_check;

CREATE TABLE IF NOT EXISTS base.cm__order_edit_tax_payments (
  org_id uuid NOT NULL,
  edit_id uuid NOT NULL,
  payment_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  tax_minor bigint NOT NULL CHECK (tax_minor > 0 AND tax_minor <= amount_minor),
  reference text NOT NULL,
  calculation_id text,
  tax_transaction_id text,
  PRIMARY KEY (org_id, edit_id, payment_id)
);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__order_edit_tax_payments'::regclass AND conname = 'cm__order_edit_tax_payments_org_id_edit_id_fkey') THEN
    ALTER TABLE base.cm__order_edit_tax_payments ADD CONSTRAINT cm__order_edit_tax_payments_org_id_edit_id_fkey
      FOREIGN KEY (org_id, edit_id) REFERENCES base.cm__order_edits (org_id, id) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__order_edit_tax_payments'::regclass AND conname = 'cm__order_edit_tax_payments_org_id_payment_id_fkey') THEN
    ALTER TABLE base.cm__order_edit_tax_payments ADD CONSTRAINT cm__order_edit_tax_payments_org_id_payment_id_fkey
      FOREIGN KEY (org_id, payment_id) REFERENCES base.cm__payment_transactions (org_id, id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__order_edit_tax_payments VALIDATE CONSTRAINT cm__order_edit_tax_payments_org_id_edit_id_fkey;
ALTER TABLE base.cm__order_edit_tax_payments VALIDATE CONSTRAINT cm__order_edit_tax_payments_org_id_payment_id_fkey;
ALTER TABLE base.cm__order_edit_tax_payments ADD COLUMN IF NOT EXISTS reconciliation_error text;

RESET lock_timeout;
