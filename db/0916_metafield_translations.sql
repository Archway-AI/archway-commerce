-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__translations'::regclass AND conname = 'cm__translations_resource_v3') THEN
    ALTER TABLE base.cm__translations ADD CONSTRAINT cm__translations_resource_v3 CHECK (
      resource_type IN ('product', 'product_variant', 'collection', 'page', 'article', 'shop_policy', 'metaobject', 'menu_item', 'menu', 'metafield')
    ) NOT VALID;
  END IF;
END $$;
ALTER TABLE base.cm__translations VALIDATE CONSTRAINT cm__translations_resource_v3;
ALTER TABLE base.cm__translations DROP CONSTRAINT IF EXISTS cm__translations_resource_v2;
RESET lock_timeout;
