-- migrate: no-transaction
-- migrate: deploy=expand
-- 0893: split shipping. A cart whose shipped lines sit in two or more shipping profiles has one delivery group per profile, and the shopper
-- picks a rate for each (src/fulfillment/multi-profile.ts resolveDeliveryGroups).
--   cm__carts.selected_delivery_options   the rate the shopper picked per delivery group: {"<group key>": "<rate id>"} (cartSelectedDeliveryOptionsUpdate)
--   cm__order_shipping_lines              one row per shipment of a placed order; orders.shipping_minor is the sum of their price_minor
--   cm__order_lines.shipment_group_key    the shipment an order line ships in (null: the order is one shipment)
--   cm__fulfillment_orders                shipping_line_id and shipment_group_key bind a fulfilment order to its own shipment
-- The fulfilment orders' (order, location) unique index gains the shipment group, keeping its name: two shipments can leave from the same location.
-- Additive: code that does not know the columns neither reads nor writes them; an order with no shipping line rows reads as before.
-- Replay-safe: every statement is guarded.
SET lock_timeout = '5s';
ALTER TABLE base.cm__carts ADD COLUMN IF NOT EXISTS selected_delivery_options jsonb;
ALTER TABLE base.cm__order_lines ADD COLUMN IF NOT EXISTS shipment_group_key text;
ALTER TABLE base.cm__fulfillment_orders ADD COLUMN IF NOT EXISTS shipping_line_id uuid;
ALTER TABLE base.cm__fulfillment_orders ADD COLUMN IF NOT EXISTS shipment_group_key text;

DO $lines$
DECLARE
  new_table boolean := to_regclass('base.cm__order_shipping_lines') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__order_shipping_lines (
    org_id uuid NOT NULL REFERENCES base.orgs (id),
    id uuid NOT NULL,
    order_id uuid NOT NULL,
    group_key text NOT NULL,
    title text NOT NULL,
    rate_id text,
    kind text NOT NULL DEFAULT 'shipping' CHECK (kind IN ('shipping', 'local_delivery', 'pickup')),
    price_minor bigint NOT NULL CHECK (price_minor >= 0),
    tax_minor bigint NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
    currency char(3) NOT NULL,
    location_id uuid,
    profile_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id)
  );
  -- An order's shipments, one row per group: placement writes them once, and a retried placement finds them.
  CREATE UNIQUE INDEX IF NOT EXISTS cm__order_shipping_lines_order_ux ON base.cm__order_shipping_lines (org_id, order_id, group_key);

  ALTER TABLE ONLY base.cm__order_shipping_lines ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__order_shipping_lines FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__order_shipping_lines'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__order_shipping_lines
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__order_shipping_lines FROM PUBLIC;
  IF new_table THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__order_shipping_lines'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__order_shipping_lines FROM %I', grantee);
    END LOOP;
  END IF;

  -- A placed order's shipments are a record: the order's writers insert and read them, never change them.
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__orders'::regclass AND a.privilege_type = 'INSERT' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT ON TABLE base.cm__order_shipping_lines TO %I', grantee);
  END LOOP;
END
$lines$;

DO $fk$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__fulfillment_orders'::regclass AND conname = 'cm__fulfillment_orders_shipping_line_fk') THEN
    ALTER TABLE base.cm__fulfillment_orders ADD CONSTRAINT cm__fulfillment_orders_shipping_line_fk
      FOREIGN KEY (org_id, shipping_line_id) REFERENCES base.cm__order_shipping_lines (org_id, id) NOT VALID;
  END IF;
END
$fk$;
DO $validate$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__fulfillment_orders'::regclass AND conname = 'cm__fulfillment_orders_shipping_line_fk' AND NOT convalidated) THEN
    ALTER TABLE base.cm__fulfillment_orders VALIDATE CONSTRAINT cm__fulfillment_orders_shipping_line_fk;
  END IF;
END
$validate$;
RESET lock_timeout;

-- One fulfilment order per (order, location, shipment) for the order's own lines. The new index is built under a name of its own, then takes the
-- old index's name in one transaction that drops the old one, so the table is never without its uniqueness and 0702/0703 still find the name they
-- check. An interrupted build is dropped and built again; on a replay the old name already has the shipment group, and the copy is dropped.
DO $invalid$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.cm__fulfillment_orders_order_group_loc_ux') AND NOT indisvalid) THEN
    SET LOCAL lock_timeout = '5s';
    DROP INDEX base.cm__fulfillment_orders_order_group_loc_ux;
  END IF;
END
$invalid$;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__fulfillment_orders_order_group_loc_ux
  ON base.cm__fulfillment_orders (org_id, order_id, location_id, (coalesce(shipment_group_key, ''))) WHERE return_id IS NULL;
DO $swap$
BEGIN
  SET LOCAL lock_timeout = '5s';
  IF position('shipment_group_key' IN coalesce(pg_get_indexdef(to_regclass('base.cm__fulfillment_orders_order_loc_ux')), '')) = 0 THEN
    DROP INDEX IF EXISTS base.cm__fulfillment_orders_order_loc_ux;
    ALTER INDEX base.cm__fulfillment_orders_order_group_loc_ux RENAME TO cm__fulfillment_orders_order_loc_ux;
  ELSE
    DROP INDEX base.cm__fulfillment_orders_order_group_loc_ux;
  END IF;
END
$swap$;
