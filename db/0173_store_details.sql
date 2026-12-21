-- 0173 (placeholder number, lane OPS): store details a merchant can edit after setup. Applied once, after 0172; never edit it after it is applied.
-- Additive: every column is nullable and no existing row changes; code that does not know them neither reads nor writes them.
--   * cm__shops.email: the store's contact email (Shopify's Shop.email).
--   * cm__shops.iana_timezone: the store's time zone as an IANA name (Shopify's Shop.ianaTimezone).
--   * cm__shops.address: the store's address as Shopify's MailingAddress fields (address1, address2, city, provinceCode, countryCode, zip, phone, company).
-- The name is the existing cm__shops.name. The currency and the country stay as set at setup: the currency prices every order.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__shops ADD COLUMN IF NOT EXISTS email text;
ALTER TABLE base.cm__shops ADD COLUMN IF NOT EXISTS iana_timezone text;
ALTER TABLE base.cm__shops ADD COLUMN IF NOT EXISTS address jsonb;

COMMIT;
