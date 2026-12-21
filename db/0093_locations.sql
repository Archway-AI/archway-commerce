BEGIN;
DO $migration$
BEGIN
  IF to_regprocedure('base.cm__require_active_location()') IS NOT NULL THEN
    RETURN;
  END IF;

ALTER TABLE base.cm__locations
  ADD COLUMN address jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN fulfills_online_orders boolean NOT NULL DEFAULT true;

ALTER TABLE base.cm__metafield_definitions DROP CONSTRAINT cm__metafield_definitions_owner_type_check,
  ADD CHECK (owner_type IN ('PRODUCT','PRODUCTVARIANT','COLLECTION','PAGE','ARTICLE','BLOG','SHOP','LOCATION'));
ALTER TABLE base.cm__metafields DROP CONSTRAINT cm__metafields_owner_type_check,
  ADD CHECK (owner_type IN ('PRODUCT','PRODUCTVARIANT','COLLECTION','PAGE','ARTICLE','BLOG','SHOP','LOCATION'));

-- Hold a shared lock until the writer commits. A location cannot gain stock or open work
-- between a deactivation's occupancy check and its commit.
CREATE FUNCTION base.cm__require_active_location() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM id FROM base.cm__locations WHERE org_id = NEW.org_id AND id = NEW.location_id AND active FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Location is inactive' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER cm__stock_at_active_location BEFORE INSERT OR UPDATE OF on_hand, reserved, committed, incoming, location_id
  ON base.cm__inventory_levels FOR EACH ROW
  WHEN (NEW.on_hand <> 0 OR NEW.reserved <> 0 OR NEW.committed <> 0 OR NEW.incoming <> 0)
  EXECUTE FUNCTION base.cm__require_active_location();
CREATE TRIGGER cm__work_at_active_location BEFORE INSERT OR UPDATE OF status, location_id
  ON base.cm__fulfillment_orders FOR EACH ROW WHEN (NEW.status IN ('open','in_progress'))
  EXECUTE FUNCTION base.cm__require_active_location();
CREATE TRIGGER cm__shipment_at_active_location BEFORE INSERT OR UPDATE OF status, location_id
  ON base.cm__fulfillments FOR EACH ROW WHEN (NEW.status IN ('pending','open'))
  EXECUTE FUNCTION base.cm__require_active_location();

CREATE OR REPLACE FUNCTION base.cm__variant_sellable(p_org uuid, p_variant uuid, p_cart uuid DEFAULT NULL) RETURNS bigint LANGUAGE sql STABLE AS $$
  SELECT CASE
    WHEN EXISTS (SELECT 1 FROM base.cm__bundle_components b WHERE b.org_id = p_org AND b.bundle_variant_id = p_variant) THEN (
      SELECT coalesce(min(floor(greatest(0, s.sellable)::numeric / b.quantity)), 2147483647)::bigint
      FROM base.cm__bundle_components b
      JOIN base.cm__variants cv ON cv.org_id = b.org_id AND cv.id = b.component_variant_id AND cv.inventory_tracked AND cv.inventory_policy = 'deny'
      CROSS JOIN LATERAL (
        SELECT coalesce(sum(i.on_hand::bigint - i.committed - i.reserved), 0) + coalesce((
          SELECT sum(r.quantity) FROM base.cm__inventory_reservations r
            JOIN base.cm__checkouts co ON co.org_id = r.org_id AND co.id = r.checkout_id
            JOIN base.cm__locations rl ON rl.org_id = r.org_id AND rl.id = r.location_id AND rl.active AND rl.fulfills_online_orders
          WHERE p_cart IS NOT NULL AND r.org_id = b.org_id AND r.variant_id = b.component_variant_id AND r.status = 'active'
            AND co.cart_id = p_cart AND co.status = 'open'), 0) AS sellable
        FROM base.cm__inventory_levels i
        JOIN base.cm__locations loc ON loc.org_id = i.org_id AND loc.id = i.location_id AND loc.active AND loc.fulfills_online_orders
        WHERE i.org_id = b.org_id AND i.variant_id = b.component_variant_id
      ) s
      WHERE b.org_id = p_org AND b.bundle_variant_id = p_variant)
    ELSE (
      SELECT coalesce(sum(i.on_hand::bigint - i.committed - i.reserved), 0)
      FROM base.cm__inventory_levels i
      JOIN base.cm__locations loc ON loc.org_id = i.org_id AND loc.id = i.location_id AND loc.active AND loc.fulfills_online_orders
      WHERE i.org_id = p_org AND i.variant_id = p_variant)
  END
$$;
END
$migration$;
COMMIT;
