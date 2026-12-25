-- migrate: no-transaction
-- migrate: deploy=expand
-- 0886: Shopify Functions beyond cart line discounts. base.cm__functions admits three more targets:
--   cart.delivery-options.discounts.generate.run (api_type discounts, discount class SHIPPING),
--   purchase.delivery-customization.run (api_type delivery_customization, no discount class),
--   purchase.payment-customization.run (api_type payment_customization, no discount class).
-- One CHECK ties each target to its api_type and discount classes. It replaces the three column checks from 0706.
-- Adds the Shopify schedule (starts_at, ends_at): an enabled function runs only inside its window.
-- Expand only: every row the previous release writes satisfies the new checks, and the previous release reads only its own target.
-- Replay-safe: each constraint is added NOT VALID once, validated in its own statement, and the old checks are dropped with IF EXISTS.
SET lock_timeout = '5s';

ALTER TABLE base.cm__functions ADD COLUMN IF NOT EXISTS starts_at timestamptz, ADD COLUMN IF NOT EXISTS ends_at timestamptz;

DO $functions_schedule$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__functions'::regclass AND conname = 'cm__functions_schedule_ck') THEN
    ALTER TABLE base.cm__functions ADD CONSTRAINT cm__functions_schedule_ck
      CHECK (ends_at IS NULL OR starts_at IS NULL OR ends_at > starts_at) NOT VALID;
  END IF;
END
$functions_schedule$;
ALTER TABLE base.cm__functions VALIDATE CONSTRAINT cm__functions_schedule_ck;

DO $functions_target$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__functions'::regclass AND conname = 'cm__functions_target_ck') THEN
    ALTER TABLE base.cm__functions ADD CONSTRAINT cm__functions_target_ck CHECK (
      (target = 'cart.lines.discounts.generate.run' AND api_type = 'discounts'
        AND cardinality(discount_classes) > 0 AND discount_classes <@ ARRAY['PRODUCT', 'ORDER']::text[])
      OR (target = 'cart.delivery-options.discounts.generate.run' AND api_type = 'discounts'
        AND discount_classes = ARRAY['SHIPPING']::text[])
      OR (target = 'purchase.delivery-customization.run' AND api_type = 'delivery_customization'
        AND cardinality(discount_classes) = 0)
      OR (target = 'purchase.payment-customization.run' AND api_type = 'payment_customization'
        AND cardinality(discount_classes) = 0)
    ) NOT VALID;
  END IF;
END
$functions_target$;
ALTER TABLE base.cm__functions VALIDATE CONSTRAINT cm__functions_target_ck;

ALTER TABLE base.cm__functions
  DROP CONSTRAINT IF EXISTS cm__functions_api_type_check,
  DROP CONSTRAINT IF EXISTS cm__functions_target_check,
  DROP CONSTRAINT IF EXISTS cm__functions_discount_classes_check;

RESET lock_timeout;
