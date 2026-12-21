-- 0717 (MQ7F sync with m1/v1): Settings > Checkout "Shipping address phone number" takes Shopify's third value, OPTIONAL. 0490 (lane SET1) allowed
-- only DONT_INCLUDE and REQUIRED, because Stripe cannot make its own phone collection optional; lane CHK's checkout page has its own phone field, so
-- OPTIONAL is that field, not required, kept on the checkout and copied to the order (src/checkout/consent.ts). Additive: every stored value stays valid.
-- Replay-safe: the constraint is dropped if present and made again, so a second run leaves the same schema.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__checkout_settings DROP CONSTRAINT IF EXISTS cm__checkout_settings_shipping_phone_check;
ALTER TABLE base.cm__checkout_settings
  ADD CONSTRAINT cm__checkout_settings_shipping_phone_check CHECK (shipping_phone IN ('DONT_INCLUDE', 'OPTIONAL', 'REQUIRED'));

COMMIT;
