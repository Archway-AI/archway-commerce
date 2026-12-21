-- 0490 (lane SET1): Settings pages General, Checkout and Customer accounts. Applied once, after 0173; never edit it after it is applied.
-- Additive. Every column on cm__shops has a default that equals what the engine did before this file, so code that does not know them is unchanged.
--   * cm__shops.unit_system, weight_unit: Shopify's Shop.unitSystem and Shop.weightUnit (the store's default units).
--   * cm__shops.details_version: the version the General page and PATCH /shop check (expectedVersion) and bump. cm__shops.version moves with every order
--     and customer, so it cannot say "the store details changed since you read them".
--   * cm__shops.money_with_currency_format, money_in_emails_format, money_with_currency_in_emails_format: the other three of Shop.currencyFormats
--     (moneyFormat is the existing money_format). NULL means "derived from money_format", as the admin shows it.
--   * cm__checkout_settings: one row per shop, made on the first save. What a merchant chose about the checkout form and order processing.
--   * cm__customer_account_settings: one row per shop, made on the first save. Shopify's Shop.customerAccounts (DISABLED, OPTIONAL, REQUIRED).
-- A shop with no row in the two settings tables behaves as the column defaults say: no phone collection, no auto-fulfil, no auto-archive, accounts optional.
-- Replay-safe: every statement below is guarded, so running the file again on a migrated database changes nothing (src/db/schema.test.ts replays every file). The
-- content hash therefore differs from the one first applied; both are pinned in scripts/lib/migration-replay-revisions.ts.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__shops
  ADD COLUMN IF NOT EXISTS unit_system text NOT NULL DEFAULT 'METRIC_SYSTEM' CHECK (unit_system IN ('IMPERIAL_SYSTEM', 'METRIC_SYSTEM')),
  ADD COLUMN IF NOT EXISTS weight_unit text NOT NULL DEFAULT 'GRAMS' CHECK (weight_unit IN ('GRAMS', 'KILOGRAMS', 'OUNCES', 'POUNDS')),
  ADD COLUMN IF NOT EXISTS details_version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS money_with_currency_format text,
  ADD COLUMN IF NOT EXISTS money_in_emails_format text,
  ADD COLUMN IF NOT EXISTS money_with_currency_in_emails_format text;

CREATE TABLE IF NOT EXISTS base.cm__checkout_settings (
  org_id uuid PRIMARY KEY REFERENCES base.cm__shops(org_id),
  -- The shipping address phone number: the checkout form asks for it (Stripe's phone_number_collection) or does not. Stripe cannot make it optional.
  shipping_phone text NOT NULL DEFAULT 'DONT_INCLUDE' CHECK (shipping_phone IN ('DONT_INCLUDE', 'REQUIRED')),
  -- Which of a paid order's lines are fulfilled with no one's action: none, only gift cards, or all.
  auto_fulfill text NOT NULL DEFAULT 'NONE' CHECK (auto_fulfill IN ('NONE', 'GIFT_CARDS', 'ALL')),
  -- Close the order once it is both paid and fulfilled.
  auto_archive boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS base.cm__customer_account_settings (
  org_id uuid PRIMARY KEY REFERENCES base.cm__shops(org_id),
  -- DISABLED: the sign-in refuses new sign-ins. OPTIONAL: shoppers may check out as guests. REQUIRED: checkout needs a signed-in customer.
  accounts text NOT NULL DEFAULT 'OPTIONAL' CHECK (accounts IN ('DISABLED', 'OPTIONAL', 'REQUIRED')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
