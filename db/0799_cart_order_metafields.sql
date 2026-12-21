-- migrate: no-transaction
-- Release the cart lock before changing either metafield table.
DO $$
BEGIN
  SET LOCAL lock_timeout = '5s';
  ALTER TABLE base.cm__carts ADD COLUMN IF NOT EXISTS cart_metafields jsonb NOT NULL DEFAULT '[]';
END $$;

SET lock_timeout = '5s';
ALTER TABLE base.cm__metafield_definitions ADD COLUMN IF NOT EXISTS cart_to_order_copyable boolean NOT NULL DEFAULT false;

-- Keep each old check until the replacement validates. A replay after a later owner extension leaves it alone.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__metafield_definitions'::regclass AND conname = 'cm__metafield_definitions_owner_type_check')
    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__metafield_definitions'::regclass AND conname = 'cm__metafield_definitions_owner_v2') THEN
    ALTER TABLE base.cm__metafield_definitions ADD CONSTRAINT cm__metafield_definitions_owner_v2
      CHECK (owner_type IN ('PRODUCT','PRODUCTVARIANT','COLLECTION','PAGE','ARTICLE','BLOG','SHOP','LOCATION','ORDER')) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__metafield_definitions'::regclass AND conname = 'cm__metafield_definitions_owner_v2' AND NOT convalidated) THEN
    ALTER TABLE base.cm__metafield_definitions VALIDATE CONSTRAINT cm__metafield_definitions_owner_v2;
  END IF;
END $$;
ALTER TABLE base.cm__metafield_definitions DROP CONSTRAINT IF EXISTS cm__metafield_definitions_owner_type_check;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__metafields'::regclass AND conname = 'cm__metafields_owner_type_check')
    AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__metafields'::regclass AND conname = 'cm__metafields_owner_v2') THEN
    ALTER TABLE base.cm__metafields ADD CONSTRAINT cm__metafields_owner_v2
      CHECK (owner_type IN ('PRODUCT','PRODUCTVARIANT','COLLECTION','PAGE','ARTICLE','BLOG','SHOP','LOCATION','ORDER')) NOT VALID;
  END IF;
END $$;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__metafields'::regclass AND conname = 'cm__metafields_owner_v2' AND NOT convalidated) THEN
    ALTER TABLE base.cm__metafields VALIDATE CONSTRAINT cm__metafields_owner_v2;
  END IF;
END $$;
ALTER TABLE base.cm__metafields DROP CONSTRAINT IF EXISTS cm__metafields_owner_type_check;

RESET lock_timeout;
