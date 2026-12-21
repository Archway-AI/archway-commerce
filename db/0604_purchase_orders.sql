-- 0521: purchase orders (lane INV, worker E-B). Applied once, after 0520; never edit it after it is applied.
-- Additive. Stock ordered from a supplier is counted as the destination's `incoming` (the same column transfers use); receiving moves it to on hand.
--
--   * cm__purchase_orders: one order to one supplier for one destination location. `status` is draft, ordered, partially_received, received or closed
--     (DRAFT ... CLOSED in the API). The supplier is three columns of the order, not a table of its own. Money is in `currency`, in minor units;
--   * cm__purchase_order_lines: one row per inventory item (variant) with the quantity ordered, the unit cost, and what has been received and rejected;
--   * cm__variants.cost_minor: cost per item in minor units (Shopify InventoryItem.unitCost). Receiving stock at a cost in the shop's currency sets it
--     to the weighted average. Lane AUX3 adds the same column in its own migration, hence IF NOT EXISTS.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__variants ADD COLUMN IF NOT EXISTS cost_minor bigint CHECK (cost_minor IS NULL OR cost_minor >= 0);

CREATE TABLE IF NOT EXISTS base.cm__purchase_orders (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  number integer NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','ordered','partially_received','received','closed')),
  supplier_name text NOT NULL CHECK (btrim(supplier_name) <> ''),
  supplier_email text,
  supplier_phone text,
  destination_location_id uuid NOT NULL,
  currency char(3) NOT NULL,
  reference_number text,
  payment_terms text,
  expected_date date,
  note text,
  tags text[] NOT NULL DEFAULT '{}',
  ordered_at timestamptz,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, number),
  FOREIGN KEY (org_id, destination_location_id) REFERENCES base.cm__locations (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__purchase_orders_destination_ix ON base.cm__purchase_orders (org_id, destination_location_id);

CREATE TABLE IF NOT EXISTS base.cm__purchase_order_lines (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  purchase_order_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  unit_cost_minor bigint NOT NULL CHECK (unit_cost_minor >= 0),
  received_quantity integer NOT NULL DEFAULT 0 CHECK (received_quantity >= 0),
  rejected_quantity integer NOT NULL DEFAULT 0 CHECK (rejected_quantity >= 0),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, purchase_order_id, variant_id),
  CHECK (received_quantity + rejected_quantity <= quantity),
  FOREIGN KEY (org_id, purchase_order_id) REFERENCES base.cm__purchase_orders (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, variant_id) REFERENCES base.cm__variants (org_id, id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS cm__purchase_order_lines_order_ix ON base.cm__purchase_order_lines (org_id, purchase_order_id);
CREATE INDEX IF NOT EXISTS cm__purchase_order_lines_variant_ix ON base.cm__purchase_order_lines (org_id, variant_id);

COMMIT;
