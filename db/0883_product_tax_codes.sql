-- migrate: no-transaction
-- migrate: deploy=expand
-- 0883: An optional provider tax code per product (Stripe Tax `txcd_*`, Avalara `P0000000`, an Anrok product ID).
-- Null means the provider's default. The CHECK is added NOT VALID, then validated, so the add takes no long lock.
SET lock_timeout = '5s';

ALTER TABLE base.cm__products
  ADD COLUMN IF NOT EXISTS tax_code text;

DO $product_tax_code$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_catalog.pg_constraint
      WHERE conrelid = 'base.cm__products'::regclass AND conname = 'cm__products_tax_code_ck') THEN
    ALTER TABLE base.cm__products ADD CONSTRAINT cm__products_tax_code_ck
      CHECK (tax_code IS NULL OR tax_code ~ '^[A-Za-z0-9._:-]{1,64}$') NOT VALID;
  END IF;
END
$product_tax_code$;

ALTER TABLE base.cm__products VALIDATE CONSTRAINT cm__products_tax_code_ck;

RESET lock_timeout;
