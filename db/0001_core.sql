-- Archway Commerce module `cm`, Milestone 1 tables (guest shopper path to Stripe checkout).
-- v3 (2026-12-05): merges the Claude and Gemini design reviews, the seed lane's gaps and the API lane's blockers.
--
-- Written to base-layer's module rules so it moves in as one module migration (cx module 0600 is the model):
--   * only CREATE TABLE / INDEX / TRIGGER on core functions; no CREATE FUNCTION, SEQUENCE, SCHEMA, DOMAIN or EXTENSION;
--   * every table has org_id uuid NOT NULL REFERENCES base.orgs (id), and its primary key leads with org_id;
--   * no column defaults that call module code: the app supplies UUIDv7 ids and legacy ids;
--   * append-only history is BEFORE UPDATE base.refuse_column_change(...) (DELETE stays possible for tenant erasure).
-- In this scratch repo, db/0000_scratch_core.sql stands in for base-layer core.
--
-- Conventions: money is bigint minor units (>= 0) plus a 3-letter uppercase currency. Ids are UUIDv7 from the app.
-- Storefront-visible entities carry legacy_id (numeric, for gid://shopify/<Type>/<n>); new ones are allocated from
-- cm__shops.next_legacy_id, which starts above every imported Shopify id and below 2^53. Mutable aggregates carry
-- `version` for optimistic locking. Emails are stored lowercased; discount codes uppercased.

BEGIN;
SET LOCAL lock_timeout = '5s';
DO $migration$
BEGIN
  IF to_regclass('base.cm__outbox_pending_ix') IS NOT NULL THEN
    RETURN;
  END IF;

-- Shop -----------------------------------------------------------------------------------
CREATE TABLE base.cm__shops (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  name text NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  country char(2) NOT NULL DEFAULT 'US' CHECK (country ~ '^[A-Z]{2}$'),
  storefront_token_sha256 text NOT NULL UNIQUE,
  stripe_account_id text UNIQUE,
  -- The one flat shipping rate checkout charges when any cart line ships (Milestone 1). Tax is 0 and recorded as 0.
  flat_shipping_minor bigint NOT NULL DEFAULT 0 CHECK (flat_shipping_minor >= 0),
  next_order_number integer NOT NULL DEFAULT 1001 CHECK (next_order_number > 0),
  next_legacy_id bigint NOT NULL DEFAULT 1000000000000000 CHECK (next_legacy_id < 9007199254740992),
  created_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id)
);

CREATE TABLE base.cm__shop_policies (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  kind text NOT NULL CHECK (kind IN ('privacy','refund','shipping','terms_of_service','terms_of_sale','subscription','contact','legal_notice')),
  legacy_id bigint NOT NULL,
  title text NOT NULL,
  handle text NOT NULL,
  body_html text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, kind),
  UNIQUE (org_id, legacy_id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

-- Catalog --------------------------------------------------------------------------------
-- Shopify's standard product taxonomy (ids such as "aa-1-2"), per org.
CREATE TABLE base.cm__taxonomy_categories (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id text NOT NULL,
  name text NOT NULL,
  parent_id text,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, parent_id) REFERENCES base.cm__taxonomy_categories (org_id, id)
);

CREATE TABLE base.cm__products (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  handle text NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  description_html text NOT NULL DEFAULT '',
  vendor text NOT NULL DEFAULT '',
  product_type text NOT NULL DEFAULT '',
  tags text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','draft','archived')),
  is_gift_card boolean NOT NULL DEFAULT false,
  category_id text,
  -- Combined listing: a child product (one colour) points at its parent (the listing the shopper sees).
  -- The parent's variants are its children's variants.
  combined_listing_parent_id uuid,
  seo_title text,
  seo_description text,
  -- Full-text search document, written by the catalog write path (title, description, vendor, type, tags).
  search tsvector NOT NULL DEFAULT ''::tsvector,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, handle),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id),
  FOREIGN KEY (org_id, category_id) REFERENCES base.cm__taxonomy_categories (org_id, id),
  FOREIGN KEY (org_id, combined_listing_parent_id) REFERENCES base.cm__products (org_id, id),
  CHECK (combined_listing_parent_id IS NULL OR combined_listing_parent_id <> id)
);
CREATE INDEX cm__products_search_ix ON base.cm__products USING gin (search);
CREATE INDEX cm__products_parent_ix ON base.cm__products (org_id, combined_listing_parent_id) WHERE combined_listing_parent_id IS NOT NULL;

CREATE TABLE base.cm__media (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  -- Shopify's ProductImage id (gid://shopify/ProductImage/<n>); several media rows may share one image.
  image_legacy_id bigint,
  product_id uuid,
  position integer NOT NULL DEFAULT 0,
  kind text NOT NULL DEFAULT 'image' CHECK (kind IN ('image','video','external_video','model_3d')),
  url text NOT NULL,
  alt text,
  width integer,
  height integer,
  mime_type text,
  preview_url text,
  preview_width integer,
  preview_height integer,
  sources jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  FOREIGN KEY (org_id, product_id) REFERENCES base.cm__products (org_id, id) ON DELETE CASCADE
);
CREATE INDEX cm__media_product_ix ON base.cm__media (org_id, product_id, position);
CREATE INDEX cm__media_image_ix ON base.cm__media (org_id, image_legacy_id);

CREATE TABLE base.cm__product_options (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  product_id uuid NOT NULL,
  name text NOT NULL,
  position integer NOT NULL,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, product_id, name),
  FOREIGN KEY (org_id, product_id) REFERENCES base.cm__products (org_id, id) ON DELETE CASCADE
);
CREATE INDEX cm__product_options_product_ix ON base.cm__product_options (org_id, product_id, position);

CREATE TABLE base.cm__product_option_values (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  option_id uuid NOT NULL,
  name text NOT NULL,
  position integer NOT NULL,
  swatch_color text,
  swatch_media_id uuid,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, option_id, name),
  UNIQUE (org_id, option_id, id),
  FOREIGN KEY (org_id, option_id) REFERENCES base.cm__product_options (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, swatch_media_id) REFERENCES base.cm__media (org_id, id) ON DELETE SET NULL (swatch_media_id)
);

CREATE TABLE base.cm__variants (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  product_id uuid NOT NULL,
  title text NOT NULL,
  sku text,
  barcode text,
  position integer NOT NULL,
  price_minor bigint NOT NULL CHECK (price_minor >= 0),
  compare_at_minor bigint CHECK (compare_at_minor IS NULL OR compare_at_minor >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  media_id uuid,
  taxable boolean NOT NULL DEFAULT true,
  requires_shipping boolean NOT NULL DEFAULT true,
  weight_grams integer CHECK (weight_grams IS NULL OR weight_grams >= 0),
  inventory_policy text NOT NULL DEFAULT 'deny' CHECK (inventory_policy IN ('deny','continue')),
  inventory_tracked boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  FOREIGN KEY (org_id, product_id) REFERENCES base.cm__products (org_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (org_id, media_id) REFERENCES base.cm__media (org_id, id) ON DELETE SET NULL (media_id)
);
CREATE INDEX cm__variants_product_ix ON base.cm__variants (org_id, product_id, position);

-- A variant's selected options: one value per option. A combined-listing parent's options may also
-- select a child's variants, so option_id is not forced onto the variant's own product.
CREATE TABLE base.cm__variant_option_values (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  variant_id uuid NOT NULL,
  option_id uuid NOT NULL,
  option_value_id uuid NOT NULL,
  PRIMARY KEY (org_id, variant_id, option_id),
  FOREIGN KEY (org_id, variant_id) REFERENCES base.cm__variants (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, option_id, option_value_id) REFERENCES base.cm__product_option_values (org_id, option_id, id) ON DELETE CASCADE
);
CREATE INDEX cm__variant_option_values_value_ix ON base.cm__variant_option_values (org_id, option_value_id);

CREATE TABLE base.cm__collections (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  handle text NOT NULL,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  description_html text NOT NULL DEFAULT '',
  image_legacy_id bigint,
  image_url text,
  image_alt text,
  image_width integer,
  image_height integer,
  seo_title text,
  seo_description text,
  sort_order text NOT NULL DEFAULT 'manual' CHECK (sort_order IN ('manual','best_selling','title','price','created')),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, handle),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

CREATE TABLE base.cm__collection_products (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  collection_id uuid NOT NULL,
  product_id uuid NOT NULL,
  position integer NOT NULL,
  PRIMARY KEY (org_id, collection_id, product_id),
  FOREIGN KEY (org_id, collection_id) REFERENCES base.cm__collections (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES base.cm__products (org_id, id) ON DELETE CASCADE
);
CREATE INDEX cm__collection_products_product_ix ON base.cm__collection_products (org_id, product_id);

-- Recommendations by intent (Shopify's RELATED and COMPLEMENTARY), written by the seed or a merchandiser.
CREATE TABLE base.cm__product_recommendations (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  product_id uuid NOT NULL,
  intent text NOT NULL CHECK (intent IN ('related','complementary')),
  recommended_product_id uuid NOT NULL,
  position integer NOT NULL,
  PRIMARY KEY (org_id, product_id, intent, recommended_product_id),
  FOREIGN KEY (org_id, product_id) REFERENCES base.cm__products (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, recommended_product_id) REFERENCES base.cm__products (org_id, id) ON DELETE CASCADE,
  CHECK (product_id <> recommended_product_id)
);

-- Content --------------------------------------------------------------------------------
CREATE TABLE base.cm__pages (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  handle text NOT NULL,
  title text NOT NULL,
  body_html text NOT NULL DEFAULT '',
  body_summary text NOT NULL DEFAULT '',
  seo_title text,
  seo_description text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, handle),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

CREATE TABLE base.cm__blogs (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  handle text NOT NULL,
  title text NOT NULL,
  seo_title text,
  seo_description text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, handle),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

CREATE TABLE base.cm__articles (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  blog_id uuid NOT NULL,
  handle text NOT NULL,
  title text NOT NULL,
  author_name text NOT NULL DEFAULT '',
  content_html text NOT NULL DEFAULT '',
  excerpt text NOT NULL DEFAULT '',
  image_legacy_id bigint,
  image_url text,
  image_alt text,
  image_width integer,
  image_height integer,
  seo_title text,
  seo_description text,
  published_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, blog_id, handle),
  FOREIGN KEY (org_id, blog_id) REFERENCES base.cm__blogs (org_id, id) ON DELETE CASCADE
);

-- Inventory ------------------------------------------------------------------------------
-- Levels are a projection of the append-only adjustment ledger plus active reservations.
-- Sellable = on_hand - committed - reserved, and the database refuses a negative sellable
-- unless the row allows overselling (copied from the variant's inventory_policy).
CREATE TABLE base.cm__locations (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  name text NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);
CREATE UNIQUE INDEX cm__locations_one_default ON base.cm__locations (org_id) WHERE is_default;

CREATE TABLE base.cm__inventory_levels (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  variant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  on_hand integer NOT NULL DEFAULT 0,
  committed integer NOT NULL DEFAULT 0 CHECK (committed >= 0),
  reserved integer NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  allow_oversell boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, variant_id, location_id),
  CHECK (allow_oversell OR on_hand - committed - reserved >= 0),
  FOREIGN KEY (org_id, variant_id) REFERENCES base.cm__variants (org_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (org_id, location_id) REFERENCES base.cm__locations (org_id, id)
);

CREATE TABLE base.cm__inventory_adjustments (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  variant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  on_hand_delta integer NOT NULL DEFAULT 0,
  committed_delta integer NOT NULL DEFAULT 0,
  reason text NOT NULL CHECK (reason IN ('seed','received','correction','order_placed','order_cancelled','order_fulfilled','restock')),
  ref_type text,
  ref_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  CHECK (on_hand_delta <> 0 OR committed_delta <> 0),
  CHECK ((ref_type IS NULL) = (ref_id IS NULL)),
  FOREIGN KEY (org_id, variant_id, location_id) REFERENCES base.cm__inventory_levels (org_id, variant_id, location_id)
);
-- One ledger entry per (reason, source record, variant, location): a replayed webhook cannot count twice.
CREATE UNIQUE INDEX cm__inventory_adjustments_once ON base.cm__inventory_adjustments (org_id, reason, ref_type, ref_id, variant_id, location_id) WHERE ref_id IS NOT NULL;
CREATE INDEX cm__inventory_adjustments_variant_ix ON base.cm__inventory_adjustments (org_id, variant_id, location_id);
CREATE TRIGGER cm__inventory_adjustments_immutable BEFORE UPDATE ON base.cm__inventory_adjustments
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','variant_id','location_id','on_hand_delta','committed_delta','reason','ref_type','ref_id','created_at');

-- Customers (guests are customers keyed by email; no login in Milestone 1). ---------------
CREATE TABLE base.cm__customers (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  email text NOT NULL CHECK (email = lower(email)),
  first_name text,
  last_name text,
  phone text,
  accepts_marketing boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, email),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

-- Discounts ------------------------------------------------------------------------------
CREATE TABLE base.cm__discount_codes (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  code text NOT NULL CHECK (code = upper(code) AND code <> ''),
  kind text NOT NULL CHECK (kind IN ('percentage','fixed_amount')),
  percent_off numeric(5,2) CHECK (percent_off IS NULL OR (percent_off > 0 AND percent_off <= 100)),
  amount_off_minor bigint CHECK (amount_off_minor IS NULL OR amount_off_minor > 0),
  currency char(3) CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  min_subtotal_minor bigint NOT NULL DEFAULT 0 CHECK (min_subtotal_minor >= 0),
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz,
  usage_limit integer CHECK (usage_limit IS NULL OR usage_limit > 0),
  -- Counted when a checkout is created (held), so the limit cannot be passed by parallel checkouts.
  used_count integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, code),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id),
  CHECK ((kind = 'percentage' AND percent_off IS NOT NULL AND amount_off_minor IS NULL)
      OR (kind = 'fixed_amount' AND amount_off_minor IS NOT NULL AND currency IS NOT NULL AND percent_off IS NULL)),
  CHECK (usage_limit IS NULL OR used_count <= usage_limit),
  CHECK (ends_at IS NULL OR ends_at > starts_at),
  CHECK (min_subtotal_minor = 0 OR currency IS NOT NULL)
);

-- Cart -----------------------------------------------------------------------------------
-- token is the public cart key (gid://shopify/Cart/<token>); key is the secret Hydrogen
-- appends as ?key=, so knowing a token alone does not open the cart.
CREATE TABLE base.cm__carts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  token text NOT NULL,
  key_sha256 text NOT NULL,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  buyer_email text CHECK (buyer_email IS NULL OR buyer_email = lower(buyer_email)),
  buyer_phone text,
  buyer_country char(2),
  note text,
  attributes jsonb NOT NULL DEFAULT '[]',
  discount_codes text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','checking_out','completed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, token),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);
-- The checkout URL carries the token but no org, so the checkout route finds the cart by token alone.
CREATE INDEX cm__carts_token_ix ON base.cm__carts (token);

CREATE TABLE base.cm__cart_lines (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  cart_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  attributes jsonb NOT NULL DEFAULT '[]',
  position integer NOT NULL,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, cart_id) REFERENCES base.cm__carts (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, variant_id) REFERENCES base.cm__variants (org_id, id)
);
CREATE INDEX cm__cart_lines_cart_ix ON base.cm__cart_lines (org_id, cart_id, position);

-- Checkout -------------------------------------------------------------------------------
-- One Stripe Checkout Session per attempt, with the totals and lines Archway computed.
-- At most one open checkout per cart: a new attempt expires the old Stripe session first.
-- shipping/tax/total are filled from the completed session; the order records Stripe's own
-- amount_total beside Archway's computed total, so a mismatch is kept, not lost.
CREATE TABLE base.cm__checkouts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  cart_id uuid NOT NULL,
  cart_version integer NOT NULL,
  stripe_session_id text UNIQUE,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed','expired')),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  subtotal_minor bigint NOT NULL CHECK (subtotal_minor >= 0),
  discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  shipping_minor bigint CHECK (shipping_minor IS NULL OR shipping_minor >= 0),
  tax_minor bigint CHECK (tax_minor IS NULL OR tax_minor >= 0),
  total_minor bigint CHECK (total_minor IS NULL OR total_minor >= 0),
  discount_codes text[] NOT NULL DEFAULT '{}',
  note text,
  attributes jsonb NOT NULL DEFAULT '[]',
  lines jsonb NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  CHECK (discount_minor <= subtotal_minor),
  CHECK (total_minor IS NULL OR total_minor = subtotal_minor - discount_minor + coalesce(shipping_minor,0) + coalesce(tax_minor,0)),
  FOREIGN KEY (org_id, cart_id) REFERENCES base.cm__carts (org_id, id)
);
CREATE UNIQUE INDEX cm__checkouts_one_open_per_cart ON base.cm__checkouts (org_id, cart_id) WHERE status = 'open';

-- Stock held for an open checkout. A hold lasts at least as long as its Stripe session
-- (expires_at >= the session's expires_at), so a completed session always finds its stock.
-- Each hold is mirrored in cm__inventory_levels.reserved in the same transaction.
CREATE TABLE base.cm__inventory_reservations (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  checkout_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  location_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','consumed','released')),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, checkout_id, variant_id, location_id),
  FOREIGN KEY (org_id, checkout_id) REFERENCES base.cm__checkouts (org_id, id),
  FOREIGN KEY (org_id, variant_id, location_id) REFERENCES base.cm__inventory_levels (org_id, variant_id, location_id)
);
CREATE INDEX cm__inventory_reservations_active_ix ON base.cm__inventory_reservations (org_id, expires_at) WHERE status = 'active';

-- Orders ---------------------------------------------------------------------------------
CREATE TABLE base.cm__orders (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  number integer NOT NULL,
  checkout_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  email text NOT NULL CHECK (email = lower(email)),
  phone text,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  subtotal_minor bigint NOT NULL CHECK (subtotal_minor >= 0),
  discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  shipping_minor bigint NOT NULL DEFAULT 0 CHECK (shipping_minor >= 0),
  tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  -- Stripe's own session.amount_total, kept beside Archway's total for reconciliation.
  stripe_amount_total_minor bigint NOT NULL CHECK (stripe_amount_total_minor >= 0),
  -- Money actually moved, updated in the same transaction as each payment transaction row.
  captured_minor bigint NOT NULL DEFAULT 0 CHECK (captured_minor >= 0),
  refunded_minor bigint NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0),
  financial_status text NOT NULL CHECK (financial_status IN ('pending','authorized','paid','partially_refunded','refunded','voided')),
  fulfillment_status text NOT NULL DEFAULT 'unfulfilled' CHECK (fulfillment_status IN ('unfulfilled','partial','fulfilled')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed','cancelled')),
  -- Set when the order needs a person, for example totals that do not match Stripe.
  attention_reason text,
  shipping_address jsonb,
  billing_address jsonb,
  shipping_method jsonb,
  note text,
  attributes jsonb NOT NULL DEFAULT '[]',
  stripe_checkout_session_id text NOT NULL,
  stripe_payment_intent_id text,
  stripe_charge_id text,
  placed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, number),
  UNIQUE (org_id, checkout_id),
  UNIQUE (org_id, stripe_checkout_session_id),
  UNIQUE (org_id, stripe_payment_intent_id),
  UNIQUE (org_id, id, currency),
  CHECK (discount_minor <= subtotal_minor),
  CHECK (total_minor = subtotal_minor - discount_minor + shipping_minor + tax_minor),
  CHECK (refunded_minor <= captured_minor),
  FOREIGN KEY (org_id, checkout_id) REFERENCES base.cm__checkouts (org_id, id),
  FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id)
);
CREATE INDEX cm__orders_placed_ix ON base.cm__orders (org_id, placed_at DESC);
CREATE INDEX cm__orders_charge_ix ON base.cm__orders (org_id, stripe_charge_id);

-- Line snapshot: prices and titles as they were when the order was placed.
CREATE TABLE base.cm__order_lines (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  variant_id uuid,
  product_id uuid,
  product_title text NOT NULL,
  variant_title text NOT NULL,
  sku text,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
  discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  requires_shipping boolean NOT NULL DEFAULT true,
  attributes jsonb NOT NULL DEFAULT '[]',
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, order_id, id),
  CHECK (discount_minor <= unit_price_minor * quantity),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id)
);
CREATE INDEX cm__order_lines_order_ix ON base.cm__order_lines (org_id, order_id);
CREATE TRIGGER cm__order_lines_immutable BEFORE UPDATE ON base.cm__order_lines
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','order_id','variant_id','product_id','product_title','variant_title','sku','quantity','unit_price_minor','discount_minor','tax_minor','requires_shipping','attributes');

-- Discounts applied to an order, as they were at the time.
CREATE TABLE base.cm__order_discounts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  discount_code_id uuid,
  code text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('percentage','fixed_amount')),
  percent_off numeric(5,2),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id),
  FOREIGN KEY (org_id, discount_code_id) REFERENCES base.cm__discount_codes (org_id, id)
);
CREATE TRIGGER cm__order_discounts_immutable BEFORE UPDATE ON base.cm__order_discounts
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','order_id','discount_code_id','code','kind','percent_off','amount_minor');

-- Payments -------------------------------------------------------------------------------
-- Append-only money events, one row per provider event: a status change (pending -> succeeded) is a new
-- row, and the latest row per stripe_object_id is its current state. The order's captured_minor and
-- refunded_minor carry the running totals. A zero-amount (100%-off) order writes no transaction.
CREATE TABLE base.cm__payment_transactions (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('authorization','capture','sale','void','refund','dispute')),
  status text NOT NULL CHECK (status IN ('pending','succeeded','failed')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  stripe_object_id text NOT NULL,
  provider_event_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, provider_event_id, stripe_object_id),
  FOREIGN KEY (org_id, order_id, currency) REFERENCES base.cm__orders (org_id, id, currency)
);
CREATE INDEX cm__payment_transactions_order_ix ON base.cm__payment_transactions (org_id, order_id);
CREATE INDEX cm__payment_transactions_object_ix ON base.cm__payment_transactions (org_id, stripe_object_id, created_at DESC);
CREATE TRIGGER cm__payment_transactions_immutable BEFORE UPDATE ON base.cm__payment_transactions
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','order_id','kind','status','amount_minor','currency','stripe_object_id','provider_event_id','created_at');

-- Refunds and fulfillments: tables now (hard to change later), code in the next milestone.
CREATE TABLE base.cm__refunds (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  shipping_minor bigint NOT NULL DEFAULT 0 CHECK (shipping_minor >= 0),
  tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  reason text,
  stripe_refund_id text,
  status text NOT NULL CHECK (status IN ('pending','succeeded','failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, stripe_refund_id),
  UNIQUE (org_id, order_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id)
);

CREATE TABLE base.cm__refund_lines (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  refund_id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  restock boolean NOT NULL DEFAULT false,
  PRIMARY KEY (org_id, refund_id, order_line_id),
  FOREIGN KEY (org_id, order_id, refund_id) REFERENCES base.cm__refunds (org_id, order_id, id),
  FOREIGN KEY (org_id, order_id, order_line_id) REFERENCES base.cm__order_lines (org_id, order_id, id)
);

CREATE TABLE base.cm__fulfillments (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  location_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','open','success','cancelled','failure')),
  tracking_company text,
  tracking_number text,
  tracking_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, order_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id),
  FOREIGN KEY (org_id, location_id) REFERENCES base.cm__locations (org_id, id)
);

CREATE TABLE base.cm__fulfillment_lines (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  fulfillment_id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, fulfillment_id, order_line_id),
  FOREIGN KEY (org_id, order_id, fulfillment_id) REFERENCES base.cm__fulfillments (org_id, order_id, id),
  FOREIGN KEY (org_id, order_id, order_line_id) REFERENCES base.cm__order_lines (org_id, order_id, id)
);

-- Events ---------------------------------------------------------------------------------
-- Inbound provider events, stored once: the idempotency key for order creation.
-- The org is known before insert: Stripe webhooks arrive on a per-org URL whose signing secret
-- proves the org, and every session carries org and checkout ids in its metadata.
CREATE TABLE base.cm__provider_events (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  provider text NOT NULL,
  event_id text NOT NULL,
  type text NOT NULL,
  payload jsonb NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  last_error text,
  PRIMARY KEY (org_id, provider, event_id)
);

-- Outbound events (Shopify-shaped webhooks to the storefront, later analytics).
CREATE TABLE base.cm__outbox (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  topic text NOT NULL,
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  PRIMARY KEY (org_id, id)
);
CREATE INDEX cm__outbox_pending_ix ON base.cm__outbox (next_attempt_at) WHERE delivered_at IS NULL;
END
$migration$;
COMMIT;
