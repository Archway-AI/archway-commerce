-- migrate: no-transaction
-- Lane RET, step 3 of 4 (VRET MED 6): the unique indexes that replace the unique constraint (org_id, order_id, location_id) of cm__fulfillment_orders, so that
-- an exchange return can have its own fulfilment order at a location the order already ships from. Built CONCURRENTLY, outside a transaction (see 0701).
-- Both exist and are valid before 0703 drops the old constraint, so one fulfilment order per order and location is enforced the whole time.
-- Replay-safe as 0701: only an INVALID leftover is dropped, so a valid unique index is never dropped on a migrated database.
SET lock_timeout = '5s';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.cm__fulfillment_orders_order_loc_ux') AND NOT indisvalid) THEN
    DROP INDEX base.cm__fulfillment_orders_order_loc_ux;
  END IF;
END $$;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__fulfillment_orders_order_loc_ux
  ON base.cm__fulfillment_orders (org_id, order_id, location_id) WHERE return_id IS NULL;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.cm__fulfillment_orders_return_loc_ux') AND NOT indisvalid) THEN
    DROP INDEX base.cm__fulfillment_orders_return_loc_ux;
  END IF;
END $$;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__fulfillment_orders_return_loc_ux
  ON base.cm__fulfillment_orders (org_id, order_id, location_id, return_id) WHERE return_id IS NOT NULL;
RESET lock_timeout;
