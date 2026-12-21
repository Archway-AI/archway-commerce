-- 0023: the component breakdown of a bundle on an order line. Applied once, after 0022; never edit it after it is applied.
-- Additive: code that does not know the column neither reads nor writes it, and every existing row reads as "not a bundle" ('[]').
-- Deploy order: run this file, then deploy.
--
--   * cm__order_lines.components: for a line that is a bundle, the parts one unit of it was made of when the order was placed, as a JSON list of
--     { variantId, productId, productTitle, variantTitle, sku, quantity, tracked }. Stock for the line (cancel, fulfilment, a return's restock)
--     follows this record, not the bundle's current definition, so an edit of the bundle never changes what an old order moves.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__order_lines'::regclass AND conname = 'cm__order_lines_components_array') THEN
    RETURN;
  END IF;

ALTER TABLE base.cm__order_lines ADD COLUMN IF NOT EXISTS components jsonb NOT NULL DEFAULT '[]'::jsonb;
-- Added unvalidated and then validated, so the long scan of a large table does not hold the exclusive lock.
ALTER TABLE base.cm__order_lines ADD CONSTRAINT cm__order_lines_components_array CHECK (jsonb_typeof(components) = 'array') NOT VALID;
ALTER TABLE base.cm__order_lines VALIDATE CONSTRAINT cm__order_lines_components_array;
END
$migration$;
COMMIT;
