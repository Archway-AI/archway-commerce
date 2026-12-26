-- migrate: no-transaction
-- migrate: deploy=expand
-- An order line may ship more than once. Order-level requests and earlier
-- returns have no trustworthy shipment identifier and keep NULL.
SET lock_timeout = '5s';
ALTER TABLE base.cm__return_lines ADD COLUMN IF NOT EXISTS fulfillment_id uuid;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'base.cm__return_lines'::regclass AND conname = 'cm__return_lines_shipment_fk'
  ) THEN
    ALTER TABLE base.cm__return_lines ADD CONSTRAINT cm__return_lines_shipment_fk
      FOREIGN KEY (org_id, fulfillment_id, order_line_id)
      REFERENCES base.cm__fulfillment_lines (org_id, fulfillment_id, order_line_id) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__return_lines VALIDATE CONSTRAINT cm__return_lines_shipment_fk;
RESET lock_timeout;
