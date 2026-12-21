-- Lane RET, step 4 of 4 (VRET MED 6): drop the unique constraint (org_id, order_id, location_id) of cm__fulfillment_orders, now that 0702's indexes
-- do its work for an order's own fulfilment orders and allow one more per exchange return. Refuses to drop it while either index is missing or INVALID
-- (a CONCURRENTLY build that was interrupted), because that would leave the table without its uniqueness.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE c text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY['base.cm__fulfillment_orders_order_loc_ux', 'base.cm__fulfillment_orders_return_loc_ux']) AS n(name)
    WHERE to_regclass(n.name) IS NULL OR NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indexrelid = to_regclass(n.name) AND i.indisvalid AND i.indisunique)
  ) THEN
    RAISE EXCEPTION 'cm__fulfillment_orders_order_loc_ux and cm__fulfillment_orders_return_loc_ux must both exist and be valid before the old unique constraint is dropped (run 0702 again)';
  END IF;
  FOR c IN SELECT k.conname FROM pg_constraint k
    WHERE k.conrelid = 'base.cm__fulfillment_orders'::regclass AND k.contype = 'u'
      AND (SELECT array_agg(a.attname::text ORDER BY o.ord)
           FROM unnest(k.conkey) WITH ORDINALITY o(attnum, ord)
           JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = o.attnum) = ARRAY['org_id','order_id','location_id']
  LOOP
    EXECUTE format('ALTER TABLE base.cm__fulfillment_orders DROP CONSTRAINT %I', c);
  END LOOP;
END $$;

COMMIT;
