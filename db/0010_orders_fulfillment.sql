-- 0010: orders and fulfilment (lane O, sprints A6 and the rest of A1). Applied once, after 0009; never edit it after it is applied. Additive: code that
-- does not know these columns and tables neither reads nor writes them. Deploy order: run this file, then deploy.
--
--   * fulfilment orders (what has to be shipped, per location) and the fulfilment records that exist since 0001 gain Shopify's fields;
--   * order tags, the cancellation record, and order edits (the order's lines are immutable history, so an edit is a record beside them:
--     a changed quantity is `edited_quantity`, an added line is a new row marked with the edit that added it);
--   * draft orders, which complete into an order whose payment is a Stripe Checkout link (so that order has no checkout of ours).
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $migration$
BEGIN
  IF to_regclass('base.cm__fulfillment_orders') IS NOT NULL THEN
    RETURN;
  END IF;

-- Draft orders ---------------------------------------------------------------------------
CREATE TABLE base.cm__draft_orders (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  -- D1, D2 ... per org; the draft's name is "#D<number>".
  number integer NOT NULL CHECK (number > 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed')),
  email text CHECK (email IS NULL OR email = lower(email)),
  customer_id uuid,
  currency char(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- [{variantId|null, productId|null, title, variantTitle, sku, quantity, unitPriceMinor, discountMinor, requiresShipping}] with money as strings.
  lines jsonb NOT NULL DEFAULT '[]',
  subtotal_minor bigint NOT NULL DEFAULT 0 CHECK (subtotal_minor >= 0),
  discount_minor bigint NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
  shipping_minor bigint NOT NULL DEFAULT 0 CHECK (shipping_minor >= 0),
  tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  total_minor bigint NOT NULL DEFAULT 0 CHECK (total_minor >= 0),
  shipping_address jsonb,
  billing_address jsonb,
  shipping_title text,
  note text,
  tags text[] NOT NULL DEFAULT '{}',
  -- Set by completion: the order, and the Stripe Checkout link its payment is made at.
  completed_order_id uuid,
  completed_at timestamptz,
  payment_url text,
  stripe_checkout_session_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, number),
  CHECK (discount_minor <= subtotal_minor),
  CHECK (total_minor = subtotal_minor - discount_minor + shipping_minor + tax_minor),
  CHECK ((status = 'completed') = (completed_order_id IS NOT NULL)),
  FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id)
);
CREATE INDEX cm__draft_orders_created_ix ON base.cm__draft_orders (org_id, created_at DESC);

-- Orders ---------------------------------------------------------------------------------
ALTER TABLE base.cm__orders
  -- An order made by completing a draft was never a cart's checkout.
  ALTER COLUMN checkout_id DROP NOT NULL,
  ADD COLUMN tags text[] NOT NULL DEFAULT '{}',
  ADD COLUMN cancelled_at timestamptz,
  ADD COLUMN cancel_reason text,
  -- Whether the cancellation put the stock back on sale (true) or wrote it off (false). Null on an order that is not cancelled by a person.
  ADD COLUMN cancel_restock boolean,
  -- The draft this order was made from. Not a foreign key: the draft points at its order (completed_order_id), and the draft is never deleted once completed.
  ADD COLUMN draft_order_id uuid,
  ADD COLUMN edited_at timestamptz,
  ADD CONSTRAINT cm__orders_tags_len CHECK (cardinality(tags) <= 250);
CREATE INDEX cm__orders_tags_ix ON base.cm__orders USING gin (tags);
ALTER TABLE base.cm__draft_orders
  ADD CONSTRAINT cm__draft_orders_order_fk FOREIGN KEY (org_id, completed_order_id) REFERENCES base.cm__orders (org_id, id);

-- Order lines: the snapshot columns stay immutable. A changed quantity is edited_quantity (0 removes the line); a line an edit added has
-- added_by_edit_id and is not part of the order as placed (the placed subtotal is the sum of the lines without one).
ALTER TABLE base.cm__order_lines
  ADD COLUMN edited_quantity integer CHECK (edited_quantity >= 0),
  ADD COLUMN added_by_edit_id uuid;

-- Order edits: append-only history of what was changed and what it did to the price. No money moves; the difference is for a person to settle
-- (an invoice, or a refund through cm.payment.refund).
CREATE TABLE base.cm__order_edits (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  actor text NOT NULL,
  note text,
  -- [{op: 'add'|'set_quantity'|'remove', lineId, variantId, title, fromQuantity, toQuantity, unitPriceMinor}]
  changes jsonb NOT NULL,
  -- New net of the touched lines minus the old, signed, in minor units. Positive: the customer owes more.
  price_difference_minor bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id)
);
CREATE INDEX cm__order_edits_order_ix ON base.cm__order_edits (org_id, order_id, created_at);
CREATE TRIGGER cm__order_edits_immutable BEFORE UPDATE ON base.cm__order_edits
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','order_id','actor','note','changes','price_difference_minor','created_at');
CREATE TRIGGER cm__order_edits_append_only BEFORE DELETE OR TRUNCATE ON base.cm__order_edits
  FOR EACH STATEMENT EXECUTE FUNCTION base.cm__refuse_delete();

-- Fulfilment orders: what an order still has to ship from one location. The lines are worked out from the order's lines and its fulfilments.
CREATE TABLE base.cm__fulfillment_orders (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  order_id uuid NOT NULL,
  location_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','closed','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, order_id, id),
  UNIQUE (org_id, order_id, location_id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id),
  FOREIGN KEY (org_id, location_id) REFERENCES base.cm__locations (org_id, id)
);

-- Fulfilments (0001 made the tables) gain Shopify's fields and a provider. `provider` names who ships it: 'manual' is the shop's own hands.
ALTER TABLE base.cm__fulfillments
  ADD COLUMN legacy_id bigint,
  ADD COLUMN fulfillment_order_id uuid,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN notify_customer boolean NOT NULL DEFAULT false,
  ADD COLUMN shipment_status text CHECK (shipment_status IN ('label_printed','label_purchased','attempted_delivery','ready_for_pickup','confirmed','in_transit','out_for_delivery','delivered','failure')),
  ADD COLUMN provider text NOT NULL DEFAULT 'manual',
  ADD COLUMN provider_ref text,
  ADD COLUMN cancelled_at timestamptz,
  ADD CONSTRAINT cm__fulfillments_fo_fk FOREIGN KEY (org_id, order_id, fulfillment_order_id) REFERENCES base.cm__fulfillment_orders (org_id, order_id, id);
CREATE UNIQUE INDEX cm__fulfillments_legacy_ux ON base.cm__fulfillments (org_id, legacy_id) WHERE legacy_id IS NOT NULL;
CREATE INDEX cm__fulfillments_order_ix ON base.cm__fulfillments (org_id, order_id, created_at);
END
$migration$;
COMMIT;
