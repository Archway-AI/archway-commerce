-- 0007: the pricing engine's tables (lane P, sprint A2). Applied once, after 0006; never edit it after it is applied.
-- Everything is additive for the code that wrote the earlier tables: every new column has a default that keeps today's behaviour (an existing
-- discount code is still an order-class code that combines with everything, a shop with no zones still has its one flat shipping rate, tax is
-- still zero), so this file can be applied before the new code is deployed. Deploy order: run this file, then deploy.
BEGIN;
DO $migration$
BEGIN
  IF to_regclass('base.cm__scheduled_prices_variant_ix') IS NOT NULL THEN
    RETURN;
  END IF;

-- Tax. 'none': tax is zero and recorded as zero. 'stripe_tax': checkout sessions turn on Stripe's automatic tax and the order records the
-- tax amount Stripe computed.
ALTER TABLE base.cm__shops
  ADD COLUMN tax_mode text NOT NULL DEFAULT 'none' CHECK (tax_mode IN ('none', 'stripe_tax'));

-- Discounts v2. The table that held codes now holds every discount: a code (method 'code') or an automatic one (method 'automatic', no code).
-- The table keeps its name so the order, checkout and invariant code that refers to it keeps working.
-- The old kind checks are dropped by what they say, not by a name, because their names were made by Postgres.
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'base.cm__discount_codes'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '\mkind\M' LOOP
    EXECUTE format('ALTER TABLE base.cm__discount_codes DROP CONSTRAINT %I', c.conname);
  END LOOP;
  FOR c IN SELECT conname FROM pg_constraint
           WHERE conrelid = 'base.cm__order_discounts'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '\mkind\M' LOOP
    EXECUTE format('ALTER TABLE base.cm__order_discounts DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE base.cm__discount_codes
  ALTER COLUMN code DROP NOT NULL,
  ADD COLUMN title text,
  ADD COLUMN method text NOT NULL DEFAULT 'code' CHECK (method IN ('code', 'automatic')),
  -- Shopify's combination classes. The defaults are 'order' and combines-with-everything, which is how every code behaved before this file.
  ADD COLUMN class text NOT NULL DEFAULT 'order' CHECK (class IN ('product', 'order', 'shipping')),
  ADD COLUMN combines_with_product boolean NOT NULL DEFAULT true,
  ADD COLUMN combines_with_order boolean NOT NULL DEFAULT true,
  ADD COLUMN combines_with_shipping boolean NOT NULL DEFAULT true,
  -- Eligibility: which lines, which customers. Empty id lists mean "all" for customers and are unused for scope 'all'.
  ADD COLUMN applies_to text NOT NULL DEFAULT 'all' CHECK (applies_to IN ('all', 'products', 'collections')),
  ADD COLUMN product_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN collection_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN customer_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN min_quantity integer NOT NULL DEFAULT 0 CHECK (min_quantity >= 0),
  ADD COLUMN once_per_customer boolean NOT NULL DEFAULT false,
  -- Buy X get Y: the get items are discounted by percent_off (100 = free). get_applies_to 'all' means the same items as the buy items.
  ADD COLUMN buy_quantity integer CHECK (buy_quantity IS NULL OR buy_quantity > 0),
  ADD COLUMN get_quantity integer CHECK (get_quantity IS NULL OR get_quantity > 0),
  ADD COLUMN get_applies_to text NOT NULL DEFAULT 'all' CHECK (get_applies_to IN ('all', 'products', 'collections')),
  ADD COLUMN get_product_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN get_collection_ids uuid[] NOT NULL DEFAULT '{}',
  -- Free shipping: only rates up to this amount are free. NULL: every rate.
  ADD COLUMN max_shipping_minor bigint CHECK (max_shipping_minor IS NULL OR max_shipping_minor >= 0),
  ADD CONSTRAINT cm__discount_codes_kind_known CHECK (kind IN ('percentage', 'fixed_amount', 'buy_x_get_y', 'free_shipping')),
  ADD CONSTRAINT cm__discount_codes_kind_shape CHECK (
       (kind = 'percentage' AND percent_off IS NOT NULL AND amount_off_minor IS NULL)
    OR (kind = 'fixed_amount' AND amount_off_minor IS NOT NULL AND currency IS NOT NULL AND percent_off IS NULL)
    OR (kind = 'buy_x_get_y' AND percent_off IS NOT NULL AND amount_off_minor IS NULL AND buy_quantity IS NOT NULL AND get_quantity IS NOT NULL)
    OR (kind = 'free_shipping' AND percent_off IS NULL AND amount_off_minor IS NULL)),
  ADD CONSTRAINT cm__discount_codes_class_matches_kind CHECK ((kind = 'free_shipping') = (class = 'shipping') AND (kind <> 'buy_x_get_y' OR class = 'product')),
  -- A code discount has a code; an automatic one has none and no use count (Shopify gives automatic discounts no usage limit).
  ADD CONSTRAINT cm__discount_codes_method_shape CHECK (
       (method = 'code' AND code IS NOT NULL)
    OR (method = 'automatic' AND code IS NULL AND usage_limit IS NULL AND once_per_customer = false));
CREATE INDEX cm__discount_codes_automatic_ix ON base.cm__discount_codes (org_id) WHERE method = 'automatic' AND active;

-- The order keeps one row per discount that touched it, as it was. An automatic discount has no code: its title goes in the code column.
-- A free-shipping discount is a row with amount 0: what it took off is the shipping rate, which is recorded on the order's shipping method.
-- (order_discounts_add_up sums the item discounts only.) The row is what "once per customer" counts.
ALTER TABLE base.cm__order_discounts
  ADD CONSTRAINT cm__order_discounts_kind_known CHECK (kind IN ('percentage', 'fixed_amount', 'buy_x_get_y', 'free_shipping'));

-- Shipping zones and rates. A zone covers countries (ISO codes, or '*' for the rest of the world), or only the listed regions of them
-- ('US-CA'). The most specific zone for a destination wins. A shop with no zones keeps charging cm__shops.flat_shipping_minor.
CREATE TABLE base.cm__shipping_zones (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (name <> ''),
  position integer NOT NULL DEFAULT 0,
  countries text[] NOT NULL CHECK (cardinality(countries) > 0),
  regions text[] NOT NULL DEFAULT '{}',
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

-- A rate belongs to a zone, except local pickup, which belongs to the shop and is offered whatever the destination.
-- kind: flat, weight (the cart's weight must fall in the range), price (the order total after discounts must), pickup.
CREATE TABLE base.cm__shipping_rates (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  zone_id uuid,
  name text NOT NULL CHECK (name <> ''),
  kind text NOT NULL CHECK (kind IN ('flat', 'weight', 'price', 'pickup')),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  min_weight_grams integer CHECK (min_weight_grams IS NULL OR min_weight_grams >= 0),
  max_weight_grams integer CHECK (max_weight_grams IS NULL OR max_weight_grams >= 0),
  min_subtotal_minor bigint CHECK (min_subtotal_minor IS NULL OR min_subtotal_minor >= 0),
  max_subtotal_minor bigint CHECK (max_subtotal_minor IS NULL OR max_subtotal_minor >= 0),
  free_over_minor bigint CHECK (free_over_minor IS NULL OR free_over_minor >= 0),
  position integer NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, zone_id) REFERENCES base.cm__shipping_zones (org_id, id) ON DELETE CASCADE,
  CHECK ((kind = 'pickup') = (zone_id IS NULL)),
  CHECK (min_weight_grams IS NULL OR max_weight_grams IS NULL OR min_weight_grams <= max_weight_grams),
  CHECK (min_subtotal_minor IS NULL OR max_subtotal_minor IS NULL OR min_subtotal_minor <= max_subtotal_minor)
);
CREATE INDEX cm__shipping_rates_zone_ix ON base.cm__shipping_rates (org_id, zone_id);

-- Scheduled sale prices: while a window is open, the variant sells at price_minor (when that is lower than its price).
CREATE TABLE base.cm__scheduled_prices (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  variant_id uuid NOT NULL,
  price_minor bigint NOT NULL CHECK (price_minor >= 0),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz,
  note text,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, variant_id) REFERENCES base.cm__variants (org_id, id) ON DELETE CASCADE,
  CHECK (ends_at IS NULL OR ends_at > starts_at)
);
CREATE INDEX cm__scheduled_prices_variant_ix ON base.cm__scheduled_prices (org_id, variant_id, starts_at);

-- The delivery address a cart was given (Storefront API: buyerIdentity.deliveryAddressPreferences). It sets the destination shipping is priced for,
-- and a cart with one reports a delivery group with the rates that fit. A cart without one has no delivery groups, as in Shopify.
ALTER TABLE base.cm__carts ADD COLUMN delivery_address jsonb;

-- What a checkout offered. The shopper picks a shipping rate inside Stripe's page, so the amount is not known when the session is made;
-- the options Archway offered are kept, and the order accepts the amount Stripe reports only when it is one of them. tax_mode says whether
-- the session asked Stripe to compute tax (then the order takes the tax amount from the session).
ALTER TABLE base.cm__checkouts
  ADD COLUMN shipping_options jsonb,
  ADD COLUMN tax_mode text NOT NULL DEFAULT 'none' CHECK (tax_mode IN ('none', 'stripe_tax'));
END
$migration$;
COMMIT;
