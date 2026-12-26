-- migrate: deploy=expand
SET LOCAL lock_timeout = '5s';

-- Historic rows without a timestamp share their first observed date.
ALTER TABLE base.cm__variants
  ADD COLUMN IF NOT EXISTS province_of_origin text,
  ADD COLUMN IF NOT EXISTS country_hs_codes jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE base.cm__inventory_levels
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE OR REPLACE FUNCTION base.cm_inventory_modified_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := greatest(OLD.updated_at, clock_timestamp());
  RETURN NEW;
END
$$;

CREATE OR REPLACE TRIGGER cm_inventory_item_updated BEFORE UPDATE ON base.cm__variants
  FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*) EXECUTE FUNCTION base.cm_inventory_modified_at();
CREATE OR REPLACE TRIGGER cm_inventory_level_updated BEFORE UPDATE ON base.cm__inventory_levels
  FOR EACH ROW WHEN (OLD.* IS DISTINCT FROM NEW.*) EXECUTE FUNCTION base.cm_inventory_modified_at();
