-- 0016: bundles, inventory operations and reports (sprint A9, lane B). Applied once, after 0015; never edit it after it is applied.
-- Additive: code that does not know these columns or tables neither reads nor writes them (the two CHECKs it widens only admit more).
-- Deploy order: run this file, then deploy.
--
--   * cm__bundle_components: a bundle variant is made of component variants with quantities (Shopify's ProductVariant.components). A bundle
--     never holds stock of its own; base.cm__variant_sellable() answers its availability as the minimum over its components;
--   * cm__inventory_levels.incoming and .low_stock_threshold: stock on its way, and the level at or under which `inventory_levels/low_stock` fires
--     (a trigger, so every path that moves stock is covered, the checkout's reservations included);
--   * cm__inventory_adjustments: the ledger learns `incoming_delta` and a free `note`, and Shopify's inventoryAdjustQuantities reasons;
--   * cm__inventory_transfers and cm__inventory_transfer_lines: stock moved between two locations (draft, in transit, received).
BEGIN;
SET LOCAL lock_timeout = '5s';
DO $migration$
BEGIN
  IF to_regclass('base.cm__bundle_components') IS NOT NULL THEN
    RETURN;
  END IF;

-- Bundles --------------------------------------------------------------------------------
CREATE TABLE base.cm__bundle_components (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  bundle_variant_id uuid NOT NULL,
  component_variant_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  position integer NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, bundle_variant_id, component_variant_id),
  CHECK (bundle_variant_id <> component_variant_id),
  FOREIGN KEY (org_id, bundle_variant_id) REFERENCES base.cm__variants (org_id, id) ON DELETE CASCADE,
  -- A component cannot be deleted while a bundle uses it.
  FOREIGN KEY (org_id, component_variant_id) REFERENCES base.cm__variants (org_id, id) ON DELETE RESTRICT
);
CREATE INDEX cm__bundle_components_component_ix ON base.cm__bundle_components (org_id, component_variant_id);

-- Inventory levels and the ledger ---------------------------------------------------------
ALTER TABLE base.cm__inventory_levels
  ADD COLUMN incoming integer NOT NULL DEFAULT 0 CHECK (incoming >= 0),
  ADD COLUMN low_stock_threshold integer CHECK (low_stock_threshold >= 0);

ALTER TABLE base.cm__inventory_adjustments
  ADD COLUMN incoming_delta integer NOT NULL DEFAULT 0,
  ADD COLUMN note text;

-- Widen the two CHECKs (looked up by what they say, since they were never named).
DO $$
DECLARE c text;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint
    WHERE conrelid = 'base.cm__inventory_adjustments'::regclass AND contype = 'c'
      AND (pg_get_constraintdef(oid) LIKE '%on_hand_delta <> 0%' OR pg_get_constraintdef(oid) LIKE '%reason%')
  LOOP
    EXECUTE format('ALTER TABLE base.cm__inventory_adjustments DROP CONSTRAINT %I', c);
  END LOOP;
END $$;
ALTER TABLE base.cm__inventory_adjustments
  ADD CONSTRAINT cm__inventory_adjustments_moves_something CHECK (on_hand_delta <> 0 OR committed_delta <> 0 OR incoming_delta <> 0),
  -- The first seven are Archway's own; the rest are the reasons of Shopify's inventoryAdjustQuantities.
  ADD CONSTRAINT cm__inventory_adjustments_reason_known CHECK (reason IN (
    'seed','received','correction','order_placed','order_cancelled','order_fulfilled','restock',
    'cycle_count_available','damaged','movement_created','movement_updated','movement_received','movement_canceled','other',
    'promotion','quality_control','reservation_created','reservation_deleted','reservation_updated','safety_stock','shrinkage'));

DROP TRIGGER cm__inventory_adjustments_immutable ON base.cm__inventory_adjustments;
CREATE TRIGGER cm__inventory_adjustments_immutable BEFORE UPDATE ON base.cm__inventory_adjustments
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','variant_id','location_id','on_hand_delta','committed_delta','incoming_delta','reason','ref_type','ref_id','note','created_at');

-- Low stock: the sellable quantity (on hand less committed and reserved) crossed to or under the level's threshold. One event per crossing:
-- it fires again only after the quantity has gone back above the threshold. Setting a threshold that the quantity is already under is a crossing.
CREATE FUNCTION base.cm__inventory_low_stock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  was bigint := OLD.on_hand::bigint - OLD.committed - OLD.reserved;
  now_ bigint := NEW.on_hand::bigint - NEW.committed - NEW.reserved;
  v record;
BEGIN
  IF NEW.low_stock_threshold IS NULL OR now_ > NEW.low_stock_threshold THEN RETURN NEW; END IF;
  IF OLD.low_stock_threshold IS NOT NULL AND was <= OLD.low_stock_threshold THEN RETURN NEW; END IF;
  SELECT legacy_id, sku INTO v FROM base.cm__variants WHERE org_id = NEW.org_id AND id = NEW.variant_id;
  INSERT INTO base.cm__outbox (org_id, id, topic, payload) VALUES (NEW.org_id, gen_random_uuid(), 'inventory_levels/low_stock', jsonb_build_object(
    'inventory_item_id', NEW.variant_id, 'variant_id', v.legacy_id, 'admin_graphql_api_id', 'gid://shopify/ProductVariant/' || v.legacy_id,
    'sku', v.sku, 'location_id', NEW.location_id, 'available', now_, 'threshold', NEW.low_stock_threshold));
  RETURN NEW;
END $$;
CREATE TRIGGER cm__inventory_levels_low_stock AFTER UPDATE ON base.cm__inventory_levels
  FOR EACH ROW EXECUTE FUNCTION base.cm__inventory_low_stock();

-- Availability ----------------------------------------------------------------------------
-- What can be sold of a variant: for an ordinary variant, on hand less committed and reserved at the active locations (what checkout reserves
-- from); for a bundle variant, the whole bundles its components can make: the minimum over components of floor(sellable / quantity). A component
-- that is not tracked or that oversells never limits it; a bundle of such components has no limit (2147483647). `p_cart` adds back what that
-- cart's own open checkout holds, so editing a cart on the way back from checkout does not delete the lines the checkout holds.
CREATE FUNCTION base.cm__variant_sellable(p_org uuid, p_variant uuid, p_cart uuid DEFAULT NULL) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM base.cm__bundle_components b WHERE b.org_id = p_org AND b.bundle_variant_id = p_variant) THEN (
      SELECT coalesce(min(floor(greatest(0, s.sellable)::numeric / b.quantity)), 2147483647)::bigint
      FROM base.cm__bundle_components b
      JOIN base.cm__variants cv ON cv.org_id = b.org_id AND cv.id = b.component_variant_id AND cv.inventory_tracked AND cv.inventory_policy = 'deny'
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(i.on_hand::bigint - i.committed - i.reserved), 0) + coalesce((
          SELECT sum(r.quantity) FROM base.cm__inventory_reservations r
            JOIN base.cm__checkouts co ON co.org_id = r.org_id AND co.id = r.checkout_id
            JOIN base.cm__locations rl ON rl.org_id = r.org_id AND rl.id = r.location_id AND rl.active
          WHERE p_cart IS NOT NULL AND r.org_id = b.org_id AND r.variant_id = b.component_variant_id AND r.status = 'active'
            AND co.cart_id = p_cart AND co.status = 'open'), 0) AS sellable
        FROM base.cm__inventory_levels i
        JOIN base.cm__locations loc ON loc.org_id = i.org_id AND loc.id = i.location_id AND loc.active
        WHERE i.org_id = b.org_id AND i.variant_id = b.component_variant_id
      ) s
      WHERE b.org_id = p_org AND b.bundle_variant_id = p_variant)
    ELSE (
      SELECT coalesce(sum(i.on_hand::bigint - i.committed - i.reserved), 0)
      FROM base.cm__inventory_levels i
      JOIN base.cm__locations loc ON loc.org_id = i.org_id AND loc.id = i.location_id AND loc.active
      WHERE i.org_id = p_org AND i.variant_id = p_variant)
  END
$$;

-- Transfers -------------------------------------------------------------------------------
-- Shopify's InventoryTransfer: `status` is DRAFT, IN_TRANSIT, IN_PROGRESS (partly received), TRANSFERRED or CANCELED in the API (lowercase here).
-- Shipping takes the quantity off the origin's on hand and puts it in the destination's `incoming`; receiving moves it from incoming to on hand.
CREATE TABLE base.cm__inventory_transfers (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  number integer NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','in_transit','in_progress','transferred','canceled')),
  origin_location_id uuid NOT NULL,
  destination_location_id uuid NOT NULL,
  reference_name text,
  note text,
  tags text[] NOT NULL DEFAULT '{}',
  date_created timestamptz NOT NULL DEFAULT now(),
  shipped_at timestamptz,
  completed_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, number),
  CHECK (origin_location_id <> destination_location_id),
  FOREIGN KEY (org_id, origin_location_id) REFERENCES base.cm__locations (org_id, id),
  FOREIGN KEY (org_id, destination_location_id) REFERENCES base.cm__locations (org_id, id)
);
CREATE TABLE base.cm__inventory_transfer_lines (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  transfer_id uuid NOT NULL,
  variant_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  shipped_quantity integer NOT NULL DEFAULT 0 CHECK (shipped_quantity >= 0),
  received_quantity integer NOT NULL DEFAULT 0 CHECK (received_quantity >= 0),
  rejected_quantity integer NOT NULL DEFAULT 0 CHECK (rejected_quantity >= 0),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, transfer_id, variant_id),
  CHECK (received_quantity + rejected_quantity <= shipped_quantity),
  FOREIGN KEY (org_id, transfer_id) REFERENCES base.cm__inventory_transfers (org_id, id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, variant_id) REFERENCES base.cm__variants (org_id, id) ON DELETE RESTRICT
);
CREATE INDEX cm__inventory_transfer_lines_transfer_ix ON base.cm__inventory_transfer_lines (org_id, transfer_id);
END
$migration$;
COMMIT;
