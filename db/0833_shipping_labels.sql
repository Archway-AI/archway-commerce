-- migrate: no-transaction
-- 0833: shipping labels bought through the shop's own label provider (ShipEngine or EasyPost, src/fulfillment/label-port.ts).
--   * base.cm__shipping_labels: one row per purchase attempt, outbound (a fulfilment's, or the whole order's) or a prepaid return label. `reference`
--     is the provider's idempotency key (`out:<fulfillmentId|orderId>:<n>`, `ret:<returnId>:<n>`): a reference buys at most one label, so a
--     replacement after a void or a failure is bought under the next n. The row is written `pending` before the provider is called and moved to its
--     outcome after (src/fulfillment/labels.ts holds the state machine).
--   * The partial unique index on the label's target (the return, else the fulfilment, else the order) lets at most one pending or purchased label
--     exist per target and direction: the database itself refuses a second purchase while one is live.
--   * A label belongs to an order and names at most one of a fulfilment or a return. The composite foreign keys on (org_id, id) make the order, the
--     fulfilment and the return exist in the label's own shop; that the fulfilment or the return is the same order's is checked by
--     src/fulfillment/labels.ts under the order's (or the return's) lock, as is the rule that an order's outbound postage is bought for the whole
--     order or per fulfilment, never both. The order key gives the table its strict path to base.orgs (src/db/orgs-fk-scale.test.ts).
--   * label_url and tracking_url are https, or http on a loopback host (a local mock provider in tests). No column holds an API key.
--
-- Locks, for a database that is live while this runs. No statement shares a transaction with another, so each lock ends with its statement.
--   * CREATE TABLE and its foreign keys take SHARE ROW EXCLUSIVE on base.cm__shops, base.cm__orders, base.cm__fulfillments and base.cm__returns
--     for that statement only: reads go on, writes to those tables wait for the moment it takes.
--   * Every index is built on the new, empty table.
SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__shipping_labels (
  org_id uuid NOT NULL,
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  fulfillment_id uuid,
  return_id uuid,
  direction text NOT NULL CHECK (direction IN ('outbound', 'return')),
  reference text NOT NULL CHECK (length(reference) BETWEEN 1 AND 100),
  provider text NOT NULL CHECK (length(provider) BETWEEN 1 AND 100),
  provider_label_id text CHECK (provider_label_id IS NULL OR length(provider_label_id) BETWEEN 1 AND 200),
  provider_shipment_id text CHECK (provider_shipment_id IS NULL OR length(provider_shipment_id) BETWEEN 1 AND 200),
  provider_rate_id text CHECK (provider_rate_id IS NULL OR length(provider_rate_id) BETWEEN 1 AND 200),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'purchased', 'purchased_unreadable', 'voided', 'failed')),
  format text NOT NULL DEFAULT 'pdf' CHECK (format IN ('pdf', 'zpl', 'png')),
  carrier_code text CHECK (carrier_code IS NULL OR length(carrier_code) <= 100),
  service_code text CHECK (service_code IS NULL OR length(service_code) <= 100),
  service_name text CHECK (service_name IS NULL OR length(service_name) <= 200),
  tracking_company text CHECK (tracking_company IS NULL OR length(tracking_company) <= 255),
  tracking_number text CHECK (tracking_number IS NULL OR length(tracking_number) <= 255),
  tracking_url text CHECK (tracking_url IS NULL OR (length(tracking_url) <= 2048
    AND (tracking_url ~ '^https://' OR tracking_url ~ '^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?/'))),
  label_url text CHECK (label_url IS NULL OR (length(label_url) <= 2048
    AND (label_url ~ '^https://' OR label_url ~ '^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?/'))),
  cost_minor bigint CHECK (cost_minor IS NULL OR cost_minor >= 0),
  currency char(3) CHECK (currency IS NULL OR currency ~ '^[A-Z]{3}$'),
  last_error text CHECK (last_error IS NULL OR length(last_error) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, reference),
  CONSTRAINT cm__shipping_labels_return_direction CHECK ((direction = 'return') = (return_id IS NOT NULL)),
  CONSTRAINT cm__shipping_labels_voided_at CHECK ((status = 'voided') = (voided_at IS NOT NULL)),
  CONSTRAINT cm__shipping_labels_exclusive_target CHECK (NOT (fulfillment_id IS NOT NULL AND return_id IS NOT NULL)),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id),
  FOREIGN KEY (org_id, fulfillment_id) REFERENCES base.cm__fulfillments (org_id, id),
  FOREIGN KEY (org_id, return_id) REFERENCES base.cm__returns (org_id, id)
);
-- The table is new and empty, so plain builds hold no lock on live rows.
CREATE INDEX IF NOT EXISTS cm__shipping_labels_order_idx ON base.cm__shipping_labels (org_id, order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS cm__shipping_labels_fulfillment_idx ON base.cm__shipping_labels (org_id, fulfillment_id) WHERE fulfillment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS cm__shipping_labels_return_idx ON base.cm__shipping_labels (org_id, return_id) WHERE return_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS cm__shipping_labels_one_active ON base.cm__shipping_labels (org_id, direction, coalesce(return_id, fulfillment_id, order_id))
  WHERE status IN ('pending', 'purchased', 'purchased_unreadable');

-- On an existing tenant deployment, enforce the policy at once. On a fresh installation, db/activation/tenant_rls.sql activates all tenant tables
-- together. The policy is tenant_org, the one name activation and rollback (db/activation/rollback_tenant_rls.sql) manage on every tenant table.
DO $rls$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'base' AND c.relname = 'cm__orders' AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ONLY base.cm__shipping_labels ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__shipping_labels FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__shipping_labels'::regclass AND polname = 'tenant_org') THEN
      CREATE POLICY tenant_org ON base.cm__shipping_labels
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
    END IF;
  END IF;
END;
$rls$;

RESET lock_timeout;
