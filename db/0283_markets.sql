-- 0283: markets (lane MKT). Applied once, after 0282; never edit it after it is applied. (Lane MKT named it 0110; MQ6 numbered it 0283.)
-- Additive: code that does not know these tables and columns neither reads nor writes them, and a shop with no market sells exactly as before.
--
--   * cm__markets: a group of countries that shares a currency, a language list and a price rule (Shopify Markets). The primary market sells in the
--     shop's own currency. Every other market converts the shop's prices at a stored rate, then applies `price_adjustment_bp` and `rounding`.
--   * cm__market_countries: the countries of a market. A country is in at most one market; a country in none is sold to as the primary market.
--   * cm__market_prices: a fixed price for one variant in one market (Shopify "fixed prices"). It replaces the converted price of that variant.
--   * cm__exchange_rates: append-only history of the rate between the shop currency and a market's currency, with where it came from and when.
--   * Carts, checkouts and orders: a cart carries the market it prices in (its `currency` is the presentment currency). A checkout freezes the
--     rate it priced at. An order keeps both money sets: `currency` and the amounts beside it stay what the shopper paid (presentment_money),
--     and the `shop_*` columns are the same order in the shop's currency (shop_money). NULL `shop_*` means the order was placed in the shop
--     currency, so the two sets are equal.
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $migration$
BEGIN
  IF to_regclass('base.cm__exchange_rates') IS NOT NULL THEN
    RETURN;
  END IF;

CREATE TABLE base.cm__markets (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  handle text NOT NULL CHECK (handle ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 255),
  is_primary boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  languages text[] NOT NULL DEFAULT '{EN}' CHECK (cardinality(languages) BETWEEN 1 AND 20),
  default_language text NOT NULL DEFAULT 'EN',
  -- Added to converted prices, in basis points (500 = 5% dearer, -500 = 5% cheaper). Fixed prices are not adjusted.
  price_adjustment_bp integer NOT NULL DEFAULT 0 CHECK (price_adjustment_bp BETWEEN -9000 AND 100000),
  -- none: the nearest minor unit. ends_99 / ends_95: the nearest price that ends in .99 / .95 (EUR 12.40 becomes 11.99), never below .99 / .95.
  -- whole_unit: the nearest whole unit (EUR 12.40 becomes EUR 12.00). A tie rounds up. Only unit prices are rounded this way.
  rounding text NOT NULL DEFAULT 'none' CHECK (rounding IN ('none', 'ends_99', 'ends_95', 'whole_unit')),
  -- Prices in this market include tax (EU, UK, AU). The order then records `taxes_included`.
  tax_inclusive boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, handle),
  UNIQUE (org_id, id, currency),
  CHECK (default_language = ANY (languages)),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);
CREATE UNIQUE INDEX cm__markets_one_primary_ux ON base.cm__markets (org_id) WHERE is_primary;

CREATE TABLE base.cm__market_countries (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  country char(2) NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  market_id uuid NOT NULL,
  PRIMARY KEY (org_id, country),
  FOREIGN KEY (org_id, market_id) REFERENCES base.cm__markets (org_id, id) ON DELETE CASCADE
);
CREATE INDEX cm__market_countries_market_ix ON base.cm__market_countries (org_id, market_id);

CREATE TABLE base.cm__market_prices (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  market_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  price_minor bigint NOT NULL CHECK (price_minor >= 0),
  compare_at_minor bigint CHECK (compare_at_minor IS NULL OR compare_at_minor >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, market_id, variant_id),
  FOREIGN KEY (org_id, market_id) REFERENCES base.cm__markets (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, variant_id) REFERENCES base.cm__variants (org_id, id) ON DELETE CASCADE
);

-- `rate` is how many units of `quote_currency` one unit of `base_currency` buys. The current rate of a pair is its newest row by fetched_at.
CREATE TABLE base.cm__exchange_rates (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  base_currency char(3) NOT NULL CHECK (base_currency ~ '^[A-Z]{3}$'),
  quote_currency char(3) NOT NULL CHECK (quote_currency ~ '^[A-Z]{3}$' AND quote_currency <> base_currency),
  rate numeric(20, 10) NOT NULL CHECK (rate > 0),
  source text NOT NULL CHECK (length(source) BETWEEN 1 AND 100),
  fetched_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, base_currency, quote_currency, fetched_at),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);
CREATE TRIGGER cm__exchange_rates_immutable BEFORE UPDATE ON base.cm__exchange_rates
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','base_currency','quote_currency','rate','source','fetched_at','created_at');

-- The cart prices in the market of the shopper's country; its `currency` is that market's currency.
ALTER TABLE base.cm__carts
  ADD COLUMN market_id uuid,
  ADD FOREIGN KEY (org_id, market_id) REFERENCES base.cm__markets (org_id, id);

-- A checkout freezes what it priced at: the market, the shop currency and the rate (units of `currency` per unit of `shop_currency`) with its
-- source and time. The order is made from these, so a rate refreshed while the shopper pays changes nothing.
ALTER TABLE base.cm__checkouts
  ADD COLUMN market_id uuid,
  ADD COLUMN shop_currency char(3) CHECK (shop_currency IS NULL OR shop_currency ~ '^[A-Z]{3}$'),
  ADD COLUMN exchange_rate numeric(20, 10) NOT NULL DEFAULT 1 CHECK (exchange_rate > 0),
  ADD COLUMN rate_source text,
  ADD COLUMN rate_fetched_at timestamptz,
  ADD COLUMN taxes_included boolean NOT NULL DEFAULT false,
  ADD FOREIGN KEY (org_id, market_id) REFERENCES base.cm__markets (org_id, id);

ALTER TABLE base.cm__orders
  ADD COLUMN market_id uuid,
  ADD COLUMN shop_currency char(3) CHECK (shop_currency IS NULL OR shop_currency ~ '^[A-Z]{3}$'),
  ADD COLUMN exchange_rate numeric(20, 10) NOT NULL DEFAULT 1 CHECK (exchange_rate > 0),
  ADD COLUMN shop_subtotal_minor bigint CHECK (shop_subtotal_minor IS NULL OR shop_subtotal_minor >= 0),
  ADD COLUMN shop_discount_minor bigint CHECK (shop_discount_minor IS NULL OR shop_discount_minor >= 0),
  ADD COLUMN shop_shipping_minor bigint CHECK (shop_shipping_minor IS NULL OR shop_shipping_minor >= 0),
  ADD COLUMN shop_tax_minor bigint CHECK (shop_tax_minor IS NULL OR shop_tax_minor >= 0),
  ADD COLUMN shop_total_minor bigint CHECK (shop_total_minor IS NULL OR shop_total_minor >= 0),
  ADD COLUMN taxes_included boolean NOT NULL DEFAULT false,
  ADD FOREIGN KEY (org_id, market_id) REFERENCES base.cm__markets (org_id, id),
  ADD CONSTRAINT cm__orders_shop_money_all_or_none CHECK (
    (shop_currency IS NULL AND shop_subtotal_minor IS NULL AND shop_discount_minor IS NULL AND shop_shipping_minor IS NULL AND shop_tax_minor IS NULL AND shop_total_minor IS NULL)
    OR (shop_currency IS NOT NULL AND shop_subtotal_minor IS NOT NULL AND shop_discount_minor IS NOT NULL AND shop_shipping_minor IS NOT NULL AND shop_tax_minor IS NOT NULL AND shop_total_minor IS NOT NULL
      AND shop_total_minor = shop_subtotal_minor - shop_discount_minor + shop_shipping_minor + shop_tax_minor));
END
$migration$;
COMMIT;
