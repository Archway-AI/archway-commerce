-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

-- Validate outside the exclusive lock. Keep the final names used by 0872 so
-- replaying that migration cannot reinstall checks that reject existing markets.
DO $add$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__metafield_definitions'::regclass AND (
      conname = 'cm__metafield_definitions_owner_v4' OR
      (conname = 'cm__metafield_definitions_owner_v3' AND position('''MARKET''' in pg_get_constraintdef(oid)) > 0))) THEN
    ALTER TABLE base.cm__metafield_definitions ADD CONSTRAINT cm__metafield_definitions_owner_v4
      CHECK (owner_type IN ('PRODUCT','PRODUCTVARIANT','COLLECTION','PAGE','ARTICLE','BLOG','SHOP','LOCATION','ORDER','CUSTOMER','MARKET')) NOT VALID;
  END IF;
END $add$;

DO $validate$
BEGIN
  IF EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__metafield_definitions'::regclass
      AND conname = 'cm__metafield_definitions_owner_v4' AND NOT convalidated) THEN
    ALTER TABLE base.cm__metafield_definitions VALIDATE CONSTRAINT cm__metafield_definitions_owner_v4;
  END IF;
END $validate$;

DO $swap$
BEGIN
  IF EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__metafield_definitions'::regclass
      AND conname = 'cm__metafield_definitions_owner_v4' AND convalidated) THEN
    ALTER TABLE base.cm__metafield_definitions DROP CONSTRAINT IF EXISTS cm__metafield_definitions_owner_v3;
    ALTER TABLE base.cm__metafield_definitions RENAME CONSTRAINT cm__metafield_definitions_owner_v4 TO cm__metafield_definitions_owner_v3;
  END IF;
END $swap$;

DO $add$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__metafields'::regclass AND (
      conname = 'cm__metafields_owner_v4' OR
      (conname = 'cm__metafields_owner_v3' AND position('''MARKET''' in pg_get_constraintdef(oid)) > 0))) THEN
    ALTER TABLE base.cm__metafields ADD CONSTRAINT cm__metafields_owner_v4
      CHECK (owner_type IN ('PRODUCT','PRODUCTVARIANT','COLLECTION','PAGE','ARTICLE','BLOG','SHOP','LOCATION','ORDER','CUSTOMER','MARKET')) NOT VALID;
  END IF;
END $add$;

DO $validate$
BEGIN
  IF EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__metafields'::regclass
      AND conname = 'cm__metafields_owner_v4' AND NOT convalidated) THEN
    ALTER TABLE base.cm__metafields VALIDATE CONSTRAINT cm__metafields_owner_v4;
  END IF;
END $validate$;

DO $swap$
BEGIN
  IF EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__metafields'::regclass
      AND conname = 'cm__metafields_owner_v4' AND convalidated) THEN
    ALTER TABLE base.cm__metafields DROP CONSTRAINT IF EXISTS cm__metafields_owner_v3;
    ALTER TABLE base.cm__metafields RENAME CONSTRAINT cm__metafields_owner_v4 TO cm__metafields_owner_v3;
  END IF;
END $swap$;

RESET lock_timeout;
