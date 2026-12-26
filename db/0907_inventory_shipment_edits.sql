-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';
ALTER TABLE base.cm__inventory_shipments
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS barcode text;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__inventory_shipments_barcode_ux
  ON base.cm__inventory_shipments (org_id, barcode) WHERE barcode IS NOT NULL;
RESET lock_timeout;
