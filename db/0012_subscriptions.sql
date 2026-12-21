-- 0012: subscriptions (sprint A8, lane S). Applied once, after 0009 (0010 and 0011 belong to other lanes); never edit it after it is applied.
-- Additive: code that does not know these tables or columns neither reads nor writes them. Deploy order: run this file, then deploy.
--
--   * selling plan groups and their plans (delivery and billing interval, price adjustment), and the products and variants a group is offered on;
--   * a selling plan on a cart line (`cm__cart_lines.selling_plan_id`) and the checkout `mode`: payment (one-time, as before), subscription (a Stripe
--     Checkout session in subscription mode) or recurring (the bookkeeping checkout behind an order that a renewal invoice made);
--   * subscription contracts, mirroring Stripe subscriptions, and the billing attempts made against them;
--   * `cm__orders.subscription_contract_id` and `stripe_invoice_id`: one order per invoice (unique), recurring orders point at their contract.
BEGIN;
DO $migration$
BEGIN
  IF to_regclass('base.cm__subscription_billing_attempts') IS NOT NULL THEN
    RETURN;
  END IF;

CREATE TABLE base.cm__selling_plan_groups (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  name text NOT NULL,
  app_name text,
  -- The option names every plan of the group gives a value for ("Delivery every"); a plan's `option_values` line up with them.
  option_names text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

CREATE TABLE base.cm__selling_plans (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  group_id uuid NOT NULL,
  position integer NOT NULL DEFAULT 0,
  name text NOT NULL,
  description text,
  option_values text[] NOT NULL DEFAULT '{}',
  billing_interval text NOT NULL CHECK (billing_interval IN ('DAY','WEEK','MONTH','YEAR')),
  billing_interval_count integer NOT NULL CHECK (billing_interval_count BETWEEN 1 AND 365),
  delivery_interval text NOT NULL CHECK (delivery_interval IN ('DAY','WEEK','MONTH','YEAR')),
  delivery_interval_count integer NOT NULL CHECK (delivery_interval_count BETWEEN 1 AND 365),
  -- none: the variant's price; percentage: that many percent off (0 to 100); fixed_amount: that many minor units off each unit; price: each unit costs that.
  adjustment_type text NOT NULL DEFAULT 'none' CHECK (adjustment_type IN ('none','percentage','fixed_amount','price')),
  adjustment_value bigint NOT NULL DEFAULT 0 CHECK (adjustment_value >= 0),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  CHECK (adjustment_type <> 'none' OR adjustment_value = 0),
  CHECK (adjustment_type <> 'percentage' OR adjustment_value <= 100),
  FOREIGN KEY (org_id, group_id) REFERENCES base.cm__selling_plan_groups (org_id, id) ON DELETE CASCADE
);
CREATE INDEX cm__selling_plans_group_ix ON base.cm__selling_plans (org_id, group_id, position, legacy_id);

CREATE TABLE base.cm__selling_plan_group_products (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  group_id uuid NOT NULL,
  product_id uuid NOT NULL,
  PRIMARY KEY (org_id, group_id, product_id),
  FOREIGN KEY (org_id, group_id) REFERENCES base.cm__selling_plan_groups (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES base.cm__products (org_id, id) ON DELETE CASCADE
);
CREATE INDEX cm__selling_plan_group_products_product_ix ON base.cm__selling_plan_group_products (org_id, product_id);

CREATE TABLE base.cm__selling_plan_group_variants (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  group_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  PRIMARY KEY (org_id, group_id, variant_id),
  FOREIGN KEY (org_id, group_id) REFERENCES base.cm__selling_plan_groups (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, variant_id) REFERENCES base.cm__variants (org_id, id) ON DELETE CASCADE
);
CREATE INDEX cm__selling_plan_group_variants_variant_ix ON base.cm__selling_plan_group_variants (org_id, variant_id);

-- A selling plan on a cart line. Deleting the plan (or its group) turns the line back into a one-time purchase.
ALTER TABLE base.cm__cart_lines ADD COLUMN selling_plan_id uuid;
ALTER TABLE base.cm__cart_lines ADD FOREIGN KEY (org_id, selling_plan_id) REFERENCES base.cm__selling_plans (org_id, id) ON DELETE SET NULL (selling_plan_id);

ALTER TABLE base.cm__checkouts ADD COLUMN mode text NOT NULL DEFAULT 'payment' CHECK (mode IN ('payment','subscription','recurring'));

-- Subscription contracts: Archway's record of a Stripe subscription. `lines` is the snapshot taken at checkout (the recurring items at their plan price).
CREATE TABLE base.cm__subscription_contracts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  customer_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('active','paused','cancelled','expired','failed')),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  stripe_subscription_id text NOT NULL,
  stripe_customer_id text,
  checkout_id uuid NOT NULL,
  origin_order_id uuid NOT NULL,
  billing_interval text NOT NULL CHECK (billing_interval IN ('DAY','WEEK','MONTH','YEAR')),
  billing_interval_count integer NOT NULL CHECK (billing_interval_count >= 1),
  delivery_interval text NOT NULL CHECK (delivery_interval IN ('DAY','WEEK','MONTH','YEAR')),
  delivery_interval_count integer NOT NULL CHECK (delivery_interval_count >= 1),
  lines jsonb NOT NULL,
  delivery_price_minor bigint NOT NULL DEFAULT 0 CHECK (delivery_price_minor >= 0),
  note text,
  next_billing_at timestamptz,
  -- Billing dates a customer skipped; the contract's next billing date is the first one after them.
  skipped_dates timestamptz[] NOT NULL DEFAULT '{}',
  paused_at timestamptz,
  cancelled_at timestamptz,
  last_payment_status text CHECK (last_payment_status IN ('succeeded','failed')),
  last_billing_error text,
  cycles_billed integer NOT NULL DEFAULT 0 CHECK (cycles_billed >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, stripe_subscription_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id),
  FOREIGN KEY (org_id, checkout_id) REFERENCES base.cm__checkouts (org_id, id),
  FOREIGN KEY (org_id, origin_order_id) REFERENCES base.cm__orders (org_id, id)
);
CREATE INDEX cm__subscription_contracts_customer_ix ON base.cm__subscription_contracts (org_id, customer_id, legacy_id DESC);

ALTER TABLE base.cm__orders ADD COLUMN subscription_contract_id uuid;
ALTER TABLE base.cm__orders ADD COLUMN stripe_invoice_id text;
ALTER TABLE base.cm__orders ADD FOREIGN KEY (org_id, subscription_contract_id) REFERENCES base.cm__subscription_contracts (org_id, id);
-- One order per invoice: a renewal's invoice.paid delivered twice (or under two event ids) finds its order here.
CREATE UNIQUE INDEX cm__orders_invoice_ux ON base.cm__orders (org_id, stripe_invoice_id) WHERE stripe_invoice_id IS NOT NULL;
CREATE INDEX cm__orders_contract_ix ON base.cm__orders (org_id, subscription_contract_id) WHERE subscription_contract_id IS NOT NULL;

-- Each try to bill a contract: the invoice that was paid (and the order it made) or the payment that failed.
CREATE TABLE base.cm__subscription_billing_attempts (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  contract_id uuid NOT NULL,
  event_id text NOT NULL,
  stripe_invoice_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('success','failure')),
  order_id uuid,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  error_code text,
  error_message text,
  attempted_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, event_id),
  CHECK ((status = 'success') = (order_id IS NOT NULL)),
  FOREIGN KEY (org_id, contract_id) REFERENCES base.cm__subscription_contracts (org_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id)
);
CREATE INDEX cm__subscription_billing_attempts_contract_ix ON base.cm__subscription_billing_attempts (org_id, contract_id, attempted_at DESC);
END
$migration$;
COMMIT;
