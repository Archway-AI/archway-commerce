-- 0520: unavailable inventory states (lane INV, worker E-A). Applied once, after 0173; never edit it after it is applied.
-- Additive: code that does not know these columns neither reads nor writes them.
--
-- Shopify has five states that make up a level's `on_hand`: available, committed, and four kinds of unavailable stock (damaged, quality control,
-- safety stock, other). Here `cm__inventory_levels.on_hand` stays the sellable pool (available + committed + reserved), so every query that sells
-- stock keeps working. The four unavailable states are columns of their own; what the API calls `on_hand` is the pool plus the four (docs/inventory-states.md).
--
--   * cm__inventory_levels: damaged, quality_control, safety_stock, other_unavailable;
--   * cm__inventory_adjustments: actor and reference_uri (who and which document), unavailable_name and unavailable_delta (one bucket per row; moving
--     stock from one bucket to another is two rows). The pool's own columns and the "on_hand equals the ledger" rule are unchanged;
--   * cm__stock_at_active_location also guards the four buckets, so an inactive location cannot gain or keep unavailable stock either.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__inventory_levels
  ADD COLUMN IF NOT EXISTS damaged integer NOT NULL DEFAULT 0 CHECK (damaged >= 0),
  ADD COLUMN IF NOT EXISTS quality_control integer NOT NULL DEFAULT 0 CHECK (quality_control >= 0),
  ADD COLUMN IF NOT EXISTS safety_stock integer NOT NULL DEFAULT 0 CHECK (safety_stock >= 0),
  ADD COLUMN IF NOT EXISTS other_unavailable integer NOT NULL DEFAULT 0 CHECK (other_unavailable >= 0);

ALTER TABLE base.cm__inventory_adjustments
  ADD COLUMN IF NOT EXISTS actor text,
  ADD COLUMN IF NOT EXISTS reference_uri text,
  ADD COLUMN IF NOT EXISTS unavailable_name text CHECK (unavailable_name IN ('damaged','quality_control','safety_stock','other_unavailable')),
  ADD COLUMN IF NOT EXISTS unavailable_delta integer CHECK (unavailable_delta <> 0);
DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__inventory_adjustments'::regclass AND conname = 'cm__inventory_adjustments_one_bucket') THEN
    ALTER TABLE base.cm__inventory_adjustments ADD CONSTRAINT cm__inventory_adjustments_one_bucket CHECK ((unavailable_name IS NULL) = (unavailable_delta IS NULL));
  END IF;
END $do$;

-- A row that only moves a bucket is a real ledger row.
DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__inventory_adjustments'::regclass AND conname = 'cm__inventory_adjustments_moves_something'
                   AND pg_get_constraintdef(oid) LIKE '%unavailable_delta%') THEN
    ALTER TABLE base.cm__inventory_adjustments DROP CONSTRAINT IF EXISTS cm__inventory_adjustments_moves_something;
    ALTER TABLE base.cm__inventory_adjustments ADD CONSTRAINT cm__inventory_adjustments_moves_something
      CHECK (on_hand_delta <> 0 OR committed_delta <> 0 OR incoming_delta <> 0 OR unavailable_delta IS NOT NULL);
  END IF;
END $do$;

DROP TRIGGER IF EXISTS cm__inventory_adjustments_immutable ON base.cm__inventory_adjustments;
CREATE TRIGGER cm__inventory_adjustments_immutable BEFORE UPDATE ON base.cm__inventory_adjustments
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','variant_id','location_id','on_hand_delta','committed_delta','incoming_delta','reason','ref_type','ref_id','note','created_at',
    'actor','reference_uri','unavailable_name','unavailable_delta');

DROP TRIGGER IF EXISTS cm__stock_at_active_location ON base.cm__inventory_levels;
CREATE TRIGGER cm__stock_at_active_location BEFORE INSERT OR UPDATE OF on_hand, reserved, committed, incoming, damaged, quality_control, safety_stock, other_unavailable, location_id
  ON base.cm__inventory_levels FOR EACH ROW
  WHEN (NEW.on_hand <> 0 OR NEW.reserved <> 0 OR NEW.committed <> 0 OR NEW.incoming <> 0
    OR NEW.damaged <> 0 OR NEW.quality_control <> 0 OR NEW.safety_stock <> 0 OR NEW.other_unavailable <> 0)
  EXECUTE FUNCTION base.cm__require_active_location();
COMMIT;
