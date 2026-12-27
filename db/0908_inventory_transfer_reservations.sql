-- migrate: deploy=expand
-- An open transfer marked ready holds its unshipped units at the origin.
-- Preserve the timestamp after shipping to cover subsequent split shipments.
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__inventory_transfers ADD COLUMN IF NOT EXISTS ready_at timestamptz;
