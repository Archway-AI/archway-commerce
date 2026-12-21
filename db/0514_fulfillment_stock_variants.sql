-- 0514: which variants a fulfilment took stock for (lane MQ7AF7, MQ7AF8). Applied once; never edit it after it is applied. Additive: code that predates it keeps working.
--   * cm__fulfillments.stock_variant_ids: the variants whose stock this fulfilment handled, as tracked at the moment it shipped. The fulfilment code sets it, to a list (an empty
--     list when nothing it shipped was tracked), whenever it takes stock. The invariant fulfilled_line_has_stock_movement (scripts/check-invariants.sql) judges the variants it
--     lists, so a variant whose tracking was switched on after it shipped is not reported.
--   * Every fulfilment that exists when this file runs is set to the empty list: it was made by code that recorded nothing, so none of it is judged. From then on null means
--     "made after this file, by code that did not record it" (an unrecorded path, or an older server still running during a deploy), and the invariant judges it by today's
--     tracked flag, as it did before the record existed. Run this file before deploying the code that writes the column.
-- Replay-safe: the column and the backfill happen only in the run that adds the column, so running the file again on a migrated database keeps every row (src/db/schema.test.ts
-- replays every file). A database that already has the column from the lane's first file (0511_fulfillment_stock_variants.sql, lane databases only) also gets its older null rows
-- set to the empty list: a row created before the cutoff below cannot have been made by code that records, and one after it is left alone.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'base.cm__fulfillments'::regclass AND attname = 'stock_variant_ids' AND NOT attisdropped) THEN
    ALTER TABLE base.cm__fulfillments ADD COLUMN stock_variant_ids uuid[];
    UPDATE base.cm__fulfillments SET stock_variant_ids = '{}';
  ELSE
    UPDATE base.cm__fulfillments SET stock_variant_ids = '{}' WHERE stock_variant_ids IS NULL AND created_at < timestamptz '2026-12-08 00:00:00+00';
  END IF;
END $$;
COMMIT;
