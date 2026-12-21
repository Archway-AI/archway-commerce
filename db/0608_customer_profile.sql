-- 0580: customer profile depth (lane CUS, unit 1). Applied once, after 0173; never edit it after it is applied. Additive.
-- `locale` is the language the shop writes to the customer in (Shopify's Customer.locale and CustomerInput.locale, a BCP 47 tag such as "en" or "fr-CA").
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE base.cm__customers
  ADD COLUMN IF NOT EXISTS locale text CHECK (locale IS NULL OR (length(locale) BETWEEN 2 AND 35 AND locale ~ '^[A-Za-z0-9-]+$'));
COMMIT;
