-- 0700: exchanges, per-shop return policy, and customer returns portal (lane RET).
-- Additive migration; never edit existing migrations. Deploy order: run 0700 to 0703, then deploy. The indexes on tables that already hold rows are built
-- concurrently in 0701 and 0702, and 0703 drops the old fulfilment-order unique constraint (VRET MED 6).
--
--   * cm__return_policies         per-shop return window, final-sale tags, restocking fee %, return shipping fee, allow exchanges.
--   * cm__products.is_final_sale  product-level final-sale flag (alongside tag matching in cm__return_policies.final_sale_tags).
--   * cm__returns / cm__return_lines  source ('admin' | 'customer_portal'), fee and exchange money columns.
--   * cm__order_lines.added_by_return_id  exchange lines added when a return is approved (excluded from placed subtotal).
--   * cm__fulfillment_orders.return_id    allows a dedicated new fulfilment order per exchange return at the same warehouse location.
--   * cm__return_exchange_lines   exchange items chosen on a return, stock reservation and linked order line / fulfilment order.
--   * cm__return_settlements      ledger of exchange balance charges (Stripe PaymentIntent / payment link) and refunds.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Product final-sale flag ----------------------------------------------------------------
ALTER TABLE base.cm__products
  ADD COLUMN IF NOT EXISTS is_final_sale boolean NOT NULL DEFAULT false;

-- Per-shop return policy -----------------------------------------------------------------
CREATE TABLE IF NOT EXISTS base.cm__return_policies (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  return_window_days integer NOT NULL DEFAULT 30 CHECK (return_window_days >= 0 AND return_window_days <= 3650),
  final_sale_tags text[] NOT NULL DEFAULT '{final-sale,final_sale}',
  restocking_fee_percent numeric(5,2) NOT NULL DEFAULT 0 CHECK (restocking_fee_percent >= 0 AND restocking_fee_percent <= 100),
  free_return_shipping boolean NOT NULL DEFAULT true,
  return_shipping_fee_minor bigint NOT NULL DEFAULT 0 CHECK (return_shipping_fee_minor >= 0),
  allow_exchanges boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

-- Returns & return lines extensions ------------------------------------------------------
ALTER TABLE base.cm__returns
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'admin' CHECK (source IN ('admin', 'customer_portal')),
  ADD COLUMN IF NOT EXISTS return_shipping_fee_minor bigint NOT NULL DEFAULT 0 CHECK (return_shipping_fee_minor >= 0),
  ADD COLUMN IF NOT EXISTS restocking_fee_minor bigint NOT NULL DEFAULT 0 CHECK (restocking_fee_minor >= 0),
  ADD COLUMN IF NOT EXISTS exchange_total_minor bigint NOT NULL DEFAULT 0 CHECK (exchange_total_minor >= 0),
  ADD COLUMN IF NOT EXISTS return_value_minor bigint NOT NULL DEFAULT 0 CHECK (return_value_minor >= 0),
  ADD COLUMN IF NOT EXISTS net_difference_minor bigint NOT NULL DEFAULT 0;

ALTER TABLE base.cm__return_lines
  ADD COLUMN IF NOT EXISTS restocking_fee_percent numeric(5,2) NOT NULL DEFAULT 0 CHECK (restocking_fee_percent >= 0 AND restocking_fee_percent <= 100),
  ADD COLUMN IF NOT EXISTS restocking_fee_minor bigint NOT NULL DEFAULT 0 CHECK (restocking_fee_minor >= 0);

-- Order lines: exchange items added on return approval -----------------------------------
ALTER TABLE base.cm__order_lines
  ADD COLUMN IF NOT EXISTS added_by_return_id uuid;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__order_lines'::regclass AND conname = 'cm__order_lines_return_fk') THEN
    ALTER TABLE base.cm__order_lines ADD CONSTRAINT cm__order_lines_return_fk FOREIGN KEY (org_id, order_id, added_by_return_id) REFERENCES base.cm__returns (org_id, order_id, id);
  END IF;
END $$;
-- Its index on cm__order_lines is built concurrently by 0701.

-- Fulfilment orders: the column an exchange return's dedicated fulfilment order carries ----
ALTER TABLE base.cm__fulfillment_orders
  ADD COLUMN IF NOT EXISTS return_id uuid;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__fulfillment_orders'::regclass AND conname = 'cm__fulfillment_orders_return_fk') THEN
    ALTER TABLE base.cm__fulfillment_orders ADD CONSTRAINT cm__fulfillment_orders_return_fk FOREIGN KEY (org_id, order_id, return_id) REFERENCES base.cm__returns (org_id, order_id, id);
  END IF;
END $$;

-- The unique indexes that let one order have a dedicated fulfilment order per exchange return are built concurrently by 0702, and 0703 drops the
-- old unique constraint (org_id, order_id, location_id) once they are valid. Until then the old constraint still holds, so uniqueness is never lost.

-- Exchange lines -------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS base.cm__return_exchange_lines (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  return_id uuid NOT NULL,
  order_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  product_id uuid NOT NULL,
  product_title text NOT NULL,
  variant_title text NOT NULL,
  sku text,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_price_minor bigint NOT NULL CHECK (unit_price_minor >= 0),
  discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  discount_description text,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  location_id uuid,
  stock_reserved_at timestamptz,
  order_line_id uuid,
  fulfillment_order_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, order_id, return_id) REFERENCES base.cm__returns (org_id, order_id, id),
  FOREIGN KEY (org_id, variant_id) REFERENCES base.cm__variants (org_id, id),
  FOREIGN KEY (org_id, product_id) REFERENCES base.cm__products (org_id, id),
  FOREIGN KEY (org_id, location_id) REFERENCES base.cm__locations (org_id, id),
  FOREIGN KEY (org_id, order_id, order_line_id) REFERENCES base.cm__order_lines (org_id, order_id, id),
  FOREIGN KEY (org_id, order_id, fulfillment_order_id) REFERENCES base.cm__fulfillment_orders (org_id, order_id, id),
  CHECK (discount_minor <= unit_price_minor * quantity)
);
CREATE INDEX IF NOT EXISTS cm__return_exchange_lines_return_ix ON base.cm__return_exchange_lines (org_id, return_id);

-- Return/exchange financial settlements --------------------------------------------------
CREATE TABLE IF NOT EXISTS base.cm__return_settlements (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  return_id uuid NOT NULL,
  order_id uuid NOT NULL,
  direction text NOT NULL CHECK (direction IN ('charge', 'refund')),
  method text NOT NULL CHECK (method IN ('saved_payment_method', 'payment_link', 'refund')),
  status text NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  stripe_payment_intent_id text,
  stripe_checkout_session_id text,
  payment_url text,
  gov_request_id uuid,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, order_id, return_id) REFERENCES base.cm__returns (org_id, order_id, id)
);
CREATE INDEX IF NOT EXISTS cm__return_settlements_return_ix ON base.cm__return_settlements (org_id, return_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS cm__return_settlements_pi_ux ON base.cm__return_settlements (org_id, stripe_payment_intent_id) WHERE stripe_payment_intent_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS cm__return_settlements_session_ux ON base.cm__return_settlements (org_id, stripe_checkout_session_id) WHERE stripe_checkout_session_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS cm__return_settlements_gov_ux ON base.cm__return_settlements (org_id, gov_request_id) WHERE gov_request_id IS NOT NULL;

COMMIT;
