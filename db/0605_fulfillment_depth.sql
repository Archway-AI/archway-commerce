-- Lane FUL (fulfilment depth): fulfilment orders with lines per location, holds, moves, carrier events, local delivery, packing slip templates.
-- Additive. A database made from db/*.sql is rebuilt, never upgraded here; the one back-fill below is for databases that already hold orders.
--
-- Locks, for a database that is live while this runs. The runner (scripts/lib/migrate.ts) wraps a file in one transaction with lock_timeout 30s, and
-- CREATE INDEX / REINDEX CONCURRENTLY cannot run inside a transaction, so this file uses none and builds no index on an existing large table.
--   * ALTER TABLE on cm__fulfillment_orders and cm__locations takes ACCESS EXCLUSIVE until COMMIT, but only for catalog changes: ADD COLUMN with a
--     constant default needs no rewrite, and the CHECK constraints are added NOT VALID, so no table is scanned here. 0523 validates them in a
--     transaction of its own, under SHARE UPDATE EXCLUSIVE (reads and writes go on).
--   * The new tables' foreign keys take SHARE ROW EXCLUSIVE on cm__fulfillment_orders, cm__order_lines, cm__fulfillments and cm__locations until
--     COMMIT, so this file copies no data: the back-fill of the new cm__fulfillment_order_lines is 0524, in a transaction of its own that holds no
--     lock stronger than its INSERT needs (MQ7B4).
--   * cm__outbox is not touched: the timeline index is not rebuilt (see the note by cm_timeline_order_id).
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Where a shop prefers to ship from: lower numbers are served first, the default location first on a tie (src/fulfillment/allocation.ts).
ALTER TABLE base.cm__locations ADD COLUMN IF NOT EXISTS fulfillment_priority integer NOT NULL DEFAULT 100 CHECK (fulfillment_priority >= 0);

-- Shopify's FulfillmentOrderStatus: CANCELLED, CLOSED, INCOMPLETE, IN_PROGRESS, ON_HOLD, OPEN, SCHEDULED (lower case here).
-- The new list only adds values, so every existing row passes it; NOT VALID skips the scan, 0523 validates.
DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__fulfillment_orders'::regclass AND conname = 'cm__fulfillment_orders_status_check'
                   AND pg_get_constraintdef(oid) LIKE '%incomplete%') THEN
    ALTER TABLE base.cm__fulfillment_orders DROP CONSTRAINT IF EXISTS cm__fulfillment_orders_status_check;
    ALTER TABLE base.cm__fulfillment_orders
      ADD CONSTRAINT cm__fulfillment_orders_status_check CHECK (status IN ('open','in_progress','closed','cancelled','on_hold','scheduled','incomplete')) NOT VALID;
  END IF;
END $do$;
ALTER TABLE base.cm__fulfillment_orders
  ADD COLUMN IF NOT EXISTS fulfill_at timestamptz,
  -- Shopify's DeliveryMethod.methodType, as far as Archway has them: the order's chosen rate decides.
  ADD COLUMN IF NOT EXISTS delivery_method text NOT NULL DEFAULT 'SHIPPING';
DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__fulfillment_orders'::regclass AND conname = 'cm__fulfillment_orders_delivery_method_check') THEN
    ALTER TABLE base.cm__fulfillment_orders
      ADD CONSTRAINT cm__fulfillment_orders_delivery_method_check CHECK (delivery_method IN ('SHIPPING','LOCAL','PICK_UP','NONE')) NOT VALID;
  END IF;
END $do$;
-- Work that waits (on hold, scheduled, incomplete) still needs an active location, as open work does. This list is the one the location
-- deactivation check uses (src/locations/executors.ts).
DROP TRIGGER IF EXISTS cm__work_at_active_location ON base.cm__fulfillment_orders;
CREATE TRIGGER cm__work_at_active_location BEFORE INSERT OR UPDATE OF status, location_id
  ON base.cm__fulfillment_orders FOR EACH ROW WHEN (NEW.status IN ('open','in_progress','on_hold','scheduled','incomplete'))
  EXECUTE FUNCTION base.cm__require_active_location();

-- What each fulfilment order has to ship: the quantity of an order line assigned to it. Shipped units stay counted here; what is left is this
-- quantity less the active fulfilments of the fulfilment order (src/fulfillment/orders.ts).
CREATE TABLE IF NOT EXISTS base.cm__fulfillment_order_lines (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  fulfillment_order_id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, fulfillment_order_id, order_line_id),
  FOREIGN KEY (org_id, order_id, fulfillment_order_id) REFERENCES base.cm__fulfillment_orders (org_id, order_id, id),
  FOREIGN KEY (org_id, order_id, order_line_id) REFERENCES base.cm__order_lines (org_id, order_id, id)
);
CREATE INDEX IF NOT EXISTS cm__fulfillment_order_lines_line_ix ON base.cm__fulfillment_order_lines (org_id, order_id, order_line_id);

-- Fulfilment holds (Shopify's FulfillmentHold). A fulfilment order is on hold while any of its holds is unreleased. The payment-mismatch hold
-- on an order (cm__orders.hold_reason, src/orders/holds.ts) is a different thing and stays where it is.
CREATE TABLE IF NOT EXISTS base.cm__fulfillment_holds (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  order_id uuid NOT NULL,
  fulfillment_order_id uuid NOT NULL,
  handle text NOT NULL DEFAULT '',
  reason text NOT NULL CHECK (reason IN ('awaiting_payment','awaiting_return_items','high_risk_of_fraud','incorrect_address','inventory_out_of_stock','online_store_post_purchase_cross_sell','other','unknown_delivery_date')),
  reason_notes text,
  external_id text,
  held_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  released_by text,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  FOREIGN KEY (org_id, order_id, fulfillment_order_id) REFERENCES base.cm__fulfillment_orders (org_id, order_id, id)
);
-- One live hold per handle on a fulfilment order (Shopify: DUPLICATE_FULFILLMENT_HOLD_HANDLE).
CREATE UNIQUE INDEX IF NOT EXISTS cm__fulfillment_holds_live_handle_ux ON base.cm__fulfillment_holds (org_id, fulfillment_order_id, handle) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS cm__fulfillment_holds_fo_ix ON base.cm__fulfillment_holds (org_id, fulfillment_order_id, created_at);

-- A move of fulfilment order lines to another location: the audit row, and the reference of the stock ledger entries the move writes.
CREATE TABLE IF NOT EXISTS base.cm__fulfillment_order_moves (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  from_fulfillment_order_id uuid NOT NULL,
  to_fulfillment_order_id uuid NOT NULL,
  from_location_id uuid NOT NULL,
  to_location_id uuid NOT NULL,
  lines jsonb NOT NULL,
  forced boolean NOT NULL DEFAULT false,
  moved_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, order_id, from_fulfillment_order_id) REFERENCES base.cm__fulfillment_orders (org_id, order_id, id),
  FOREIGN KEY (org_id, order_id, to_fulfillment_order_id) REFERENCES base.cm__fulfillment_orders (org_id, order_id, id),
  FOREIGN KEY (org_id, from_location_id) REFERENCES base.cm__locations (org_id, id),
  FOREIGN KEY (org_id, to_location_id) REFERENCES base.cm__locations (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__fulfillment_order_moves_order_ix ON base.cm__fulfillment_order_moves (org_id, order_id, created_at);

-- Shipment status: Shopify's FulfillmentEventStatus also has CARRIER_PICKED_UP and DELAYED.
-- The new list only adds values; NOT VALID skips the scan under this file's ACCESS EXCLUSIVE lock, 0523 validates.
DO $do$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__fulfillments'::regclass AND conname = 'cm__fulfillments_shipment_status_check'
                   AND pg_get_constraintdef(oid) LIKE '%carrier_picked_up%') THEN
    ALTER TABLE base.cm__fulfillments DROP CONSTRAINT IF EXISTS cm__fulfillments_shipment_status_check;
    ALTER TABLE base.cm__fulfillments ADD CONSTRAINT cm__fulfillments_shipment_status_check CHECK (shipment_status IN (
      'label_printed','label_purchased','attempted_delivery','ready_for_pickup','confirmed','in_transit','out_for_delivery','delivered','failure','carrier_picked_up','delayed')) NOT VALID;
  END IF;
END $do$;

-- Fulfilment events (Shopify's FulfillmentEvent). The fulfilment's shipment_status follows the event with the latest happened_at.
CREATE TABLE IF NOT EXISTS base.cm__fulfillment_events (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  order_id uuid NOT NULL,
  fulfillment_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('label_printed','label_purchased','attempted_delivery','ready_for_pickup','confirmed','in_transit','out_for_delivery','delivered','failure','carrier_picked_up','delayed')),
  message text,
  happened_at timestamptz NOT NULL,
  estimated_delivery_at timestamptz,
  address1 text,
  city text,
  province text,
  country text,
  zip text,
  latitude double precision,
  longitude double precision,
  -- Who reported it: `manual` (a person in the admin), or a carrier's name. `external_id` is that carrier's id for the event: one row per (source, id).
  source text NOT NULL DEFAULT 'manual',
  external_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  FOREIGN KEY (org_id, order_id, fulfillment_id) REFERENCES base.cm__fulfillments (org_id, order_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS cm__fulfillment_events_external_ux ON base.cm__fulfillment_events (org_id, fulfillment_id, source, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS cm__fulfillment_events_fulfillment_ix ON base.cm__fulfillment_events (org_id, fulfillment_id, happened_at, id);

-- Local delivery: per location, switched on with delivery instructions and the location's coordinates (for radius zones).
CREATE TABLE IF NOT EXISTS base.cm__local_delivery_settings (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  location_id uuid NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  instructions text NOT NULL DEFAULT '',
  latitude double precision CHECK (latitude IS NULL OR latitude BETWEEN -90 AND 90),
  longitude double precision CHECK (longitude IS NULL OR longitude BETWEEN -180 AND 180),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, location_id),
  FOREIGN KEY (org_id, location_id) REFERENCES base.cm__locations (org_id, id)
);

-- A delivery zone of a location: a list of postcodes (an entry may end in * for a prefix) or a radius around the location.
CREATE TABLE IF NOT EXISTS base.cm__local_delivery_zones (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  location_id uuid NOT NULL,
  name text NOT NULL CHECK (name <> ''),
  kind text NOT NULL CHECK (kind IN ('postcodes','radius')),
  country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  postcodes text[] NOT NULL DEFAULT '{}',
  radius_km numeric(8,2),
  price_minor bigint NOT NULL CHECK (price_minor >= 0),
  min_order_minor bigint CHECK (min_order_minor IS NULL OR min_order_minor >= 0),
  position integer NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, location_id) REFERENCES base.cm__locations (org_id, id),
  CHECK ((kind = 'postcodes' AND cardinality(postcodes) > 0 AND radius_km IS NULL) OR (kind = 'radius' AND radius_km > 0 AND cardinality(postcodes) = 0))
);
CREATE INDEX IF NOT EXISTS cm__local_delivery_zones_location_ix ON base.cm__local_delivery_zones (org_id, location_id, position, id);

-- The packing slip's Liquid template, one per shop. No row: the built-in template.
CREATE TABLE IF NOT EXISTS base.cm__packing_slip_templates (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  body text NOT NULL CHECK (length(body) <= 100000),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

-- The order timeline lists outbox events by the order they belong to (0092): the new fulfilment-order and fulfilment-event topics carry order_id.
DO $migration$
BEGIN
  -- Replaces 0092's body only. A replay, or a database where a later file changed the function, keeps the function it has.
  IF (SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure('base.cm_timeline_order_id(text, jsonb)')) IS DISTINCT FROM $previous$
  SELECT CASE
    WHEN topic = 'orders/edited' THEN payload #>> '{order,id}'
    WHEN topic = 'orders/comment_added' THEN NULL
    WHEN topic LIKE 'orders/%' OR topic = 'refunds/create' THEN payload ->> 'id'
    WHEN topic LIKE 'fulfillments/%' AND payload -> 'imported' = 'true'::jsonb THEN payload ->> 'id'
    WHEN topic LIKE 'fulfillments/%' OR topic LIKE 'returns/%' THEN payload ->> 'order_id'
  END
$previous$ THEN
    RETURN;
  END IF;

CREATE OR REPLACE FUNCTION base.cm_timeline_order_id(topic text, payload jsonb)
RETURNS text LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE
    WHEN topic = 'orders/edited' THEN payload #>> '{order,id}'
    WHEN topic = 'orders/comment_added' THEN NULL
    WHEN topic LIKE 'orders/%' OR topic = 'refunds/create' THEN payload ->> 'id'
    WHEN topic LIKE 'fulfillments/%' AND payload -> 'imported' = 'true'::jsonb THEN payload ->> 'id'
    WHEN topic LIKE 'fulfillments/%' OR topic LIKE 'returns/%' THEN payload ->> 'order_id'
    WHEN topic = 'fulfillment_orders/order_routing_complete' THEN NULL
    WHEN topic LIKE 'fulfillment_orders/%' THEN payload #>> '{fulfillment_order,order_id}'
    WHEN topic LIKE 'fulfillment_events/%' THEN payload ->> 'order_id'
  END
$$;
END
$migration$;
-- No REINDEX of cm__outbox_order_timeline_ix (it would hold a SHARE lock on cm__outbox, which every governed write inserts into, until COMMIT). The
-- function's result changes only for the topics fulfillment_orders/* and fulfillment_events/*, which the schema before this lane never queued, so no
-- existing outbox row has an index entry that differs. A database that did queue them (a build of this lane that was later rebuilt in place) needs
-- `REINDEX INDEX CONCURRENTLY base.cm__outbox_order_timeline_ix;` run by hand, outside the runner.

COMMIT;
