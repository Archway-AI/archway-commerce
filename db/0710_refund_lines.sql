-- Line-item refunds with restock outside returns (Shopify refundCreate / suggestedRefund).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__refund_lines
  ADD COLUMN IF NOT EXISTS restock_type text NOT NULL DEFAULT 'NO_RESTOCK' CHECK (restock_type IN ('RETURN', 'CANCEL', 'NO_RESTOCK')),
  ADD COLUMN IF NOT EXISTS location_id uuid,
  ADD COLUMN IF NOT EXISTS subtotal_minor bigint NOT NULL DEFAULT 0 CHECK (subtotal_minor >= 0),
  ADD COLUMN IF NOT EXISTS tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__refund_lines'::regclass AND conname = 'cm__refund_lines_location_fk') THEN
    ALTER TABLE base.cm__refund_lines ADD CONSTRAINT cm__refund_lines_location_fk FOREIGN KEY (org_id, location_id) REFERENCES base.cm__locations (org_id, id);
  END IF;
END $$;

ALTER TABLE base.cm__refund_plans
  ADD COLUMN IF NOT EXISTS restocked boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS restock_plan jsonb NOT NULL DEFAULT '[]'::jsonb;

COMMIT;
