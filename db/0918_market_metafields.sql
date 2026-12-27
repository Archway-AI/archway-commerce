-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

-- Install and validate the wider checks before retiring the previous ones.
DO $market_fields$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__metafield_definitions'::regclass
      AND conname = 'cm__metafield_definitions_owner_v4') THEN
    ALTER TABLE base.cm__metafield_definitions ADD CONSTRAINT cm__metafield_definitions_owner_v4
      CHECK (owner_type IN ('PRODUCT','PRODUCTVARIANT','COLLECTION','PAGE','ARTICLE','BLOG','SHOP','LOCATION','ORDER','CUSTOMER','MARKET')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'base.cm__metafields'::regclass
      AND conname = 'cm__metafields_owner_v4') THEN
    ALTER TABLE base.cm__metafields ADD CONSTRAINT cm__metafields_owner_v4
      CHECK (owner_type IN ('PRODUCT','PRODUCTVARIANT','COLLECTION','PAGE','ARTICLE','BLOG','SHOP','LOCATION','ORDER','CUSTOMER','MARKET')) NOT VALID;
  END IF;
END $market_fields$;

ALTER TABLE base.cm__metafield_definitions VALIDATE CONSTRAINT cm__metafield_definitions_owner_v4;
ALTER TABLE base.cm__metafields VALIDATE CONSTRAINT cm__metafields_owner_v4;
ALTER TABLE base.cm__metafield_definitions DROP CONSTRAINT IF EXISTS cm__metafield_definitions_owner_v3;
ALTER TABLE base.cm__metafields DROP CONSTRAINT IF EXISTS cm__metafields_owner_v3;
RESET lock_timeout;
