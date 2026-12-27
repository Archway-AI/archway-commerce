-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

-- Older menus only have updated_at. Preserve it until the first edit or an import supplies the original date.
ALTER TABLE base.cm__menus
  ADD COLUMN IF NOT EXISTS created_at timestamptz,
  ADD COLUMN IF NOT EXISTS is_default boolean NOT NULL DEFAULT false,
  ALTER COLUMN created_at SET DEFAULT now();

-- Older policies have no timestamps. Their first observation is this migration.
ALTER TABLE base.cm__shop_policies
  ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__translations'::regclass AND conname = 'cm__translations_resource_type_check')
    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__translations'::regclass AND conname = 'cm__translations_resource_v2') THEN
    ALTER TABLE base.cm__translations ADD CONSTRAINT cm__translations_resource_v2 CHECK (
      resource_type IN ('product', 'product_variant', 'collection', 'page', 'article', 'shop_policy', 'metaobject', 'menu_item', 'menu')
    ) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__translations'::regclass AND conname = 'cm__translations_resource_v2' AND NOT convalidated) THEN
    ALTER TABLE base.cm__translations VALIDATE CONSTRAINT cm__translations_resource_v2;
  END IF;
END $$;
ALTER TABLE base.cm__translations DROP CONSTRAINT IF EXISTS cm__translations_resource_type_check;
RESET lock_timeout;
