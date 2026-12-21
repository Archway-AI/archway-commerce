-- migrate: no-transaction
-- 0830: Shopify's FulfillmentService (2026-10) and the fulfilment request a merchant submits to it.
--   * base.cm__fulfillment_services: one service per dedicated fulfilment location (Shopify's 1:1 service-to-location model). A 3PL app registers
--     itself; Commerce makes the location, and the service's callback_url is where its requests go.
--   * base.cm__fulfillment_services.app_id: the app that registered the service (db/0807's convention). Null is the shop's own. Only the owning app
--     accepts or rejects the service's requests (src/fulfillment/services.ts requireServiceApp). The org-scoped key clears only app_id when the app
--     is deleted, so the service falls back to the shop's.
--   * cm__fulfillment_orders.request_status / request_message: Shopify's FulfillmentOrderRequestStatus (lower case here) and the merchant's
--     message. Submitting, accepting and rejecting a request move request_status (src/fulfillment/services.ts).
--
-- Locks, for a database that is live while this runs. No statement shares a transaction with another, so each lock ends with its statement.
--   * CREATE TABLE and its foreign keys take SHARE ROW EXCLUSIVE on base.orgs, base.cm__locations and base.cm__apps for that statement only.
--   * The app index is built on the new, empty table.
--   * ADD COLUMN with a constant default rewrites nothing. The CHECK is added NOT VALID (no scan) and validated separately under SHARE UPDATE
--     EXCLUSIVE, so reads and writes of fulfilment orders go on while it scans.
SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__fulfillment_services (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  location_id uuid NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) > 0 AND length(name) <= 255),
  handle text NOT NULL CHECK (handle ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(handle) <= 255),
  callback_url text CHECK (callback_url IS NULL OR (length(callback_url) <= 2048 AND callback_url ~ '^https?://')),
  app_id uuid,
  tracking_support boolean NOT NULL DEFAULT true,
  inventory_management boolean NOT NULL DEFAULT false,
  fulfillment_orders_opt_in boolean NOT NULL DEFAULT true,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, handle),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, location_id),
  FOREIGN KEY (org_id, location_id) REFERENCES base.cm__locations (org_id, id),
  CONSTRAINT cm__fulfillment_services_app_fk FOREIGN KEY (org_id, app_id) REFERENCES base.cm__apps (org_id, id) ON DELETE SET NULL (app_id)
);
-- The app's services, for the key's ON DELETE SET NULL. The table is new and empty, so a plain build holds no lock on live rows.
CREATE INDEX IF NOT EXISTS cm__fulfillment_services_org_app_idx ON base.cm__fulfillment_services (org_id, app_id) WHERE app_id IS NOT NULL;

ALTER TABLE base.cm__fulfillment_orders ADD COLUMN IF NOT EXISTS request_status text NOT NULL DEFAULT 'unsubmitted';
ALTER TABLE base.cm__fulfillment_orders ADD COLUMN IF NOT EXISTS request_message text;

-- A replay leaves a validated check alone.
DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__fulfillment_orders'::regclass AND conname = 'cm__fulfillment_orders_request_status_check') THEN
    ALTER TABLE base.cm__fulfillment_orders ADD CONSTRAINT cm__fulfillment_orders_request_status_check
      CHECK (request_status IN ('unsubmitted', 'submitted', 'accepted', 'rejected', 'cancellation_requested', 'cancellation_accepted', 'cancellation_rejected', 'closed')) NOT VALID;
  END IF;
END
$do$;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__fulfillment_orders'::regclass AND conname = 'cm__fulfillment_orders_request_status_check' AND NOT convalidated) THEN
    ALTER TABLE base.cm__fulfillment_orders VALIDATE CONSTRAINT cm__fulfillment_orders_request_status_check;
  END IF;
END
$do$;
DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__fulfillment_orders'::regclass AND conname = 'cm__fulfillment_orders_request_message_check') THEN
    ALTER TABLE base.cm__fulfillment_orders ADD CONSTRAINT cm__fulfillment_orders_request_message_check
      CHECK (request_message IS NULL OR length(request_message) <= 5000) NOT VALID;
  END IF;
END
$do$;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__fulfillment_orders'::regclass AND conname = 'cm__fulfillment_orders_request_message_check' AND NOT convalidated) THEN
    ALTER TABLE base.cm__fulfillment_orders VALIDATE CONSTRAINT cm__fulfillment_orders_request_message_check;
  END IF;
END
$do$;

-- On an existing tenant deployment, enforce the policy at once. On a fresh installation, db/activation/tenant_rls.sql activates all tenant tables
-- together. The policy is tenant_org, the one name activation and rollback (db/activation/rollback_tenant_rls.sql) manage on every tenant table.
DO $rls$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'base' AND c.relname = 'cm__orders' AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ONLY base.cm__fulfillment_services ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__fulfillment_services FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__fulfillment_services'::regclass AND polname = 'tenant_org') THEN
      CREATE POLICY tenant_org ON base.cm__fulfillment_services
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
    END IF;
  END IF;
END;
$rls$;

RESET lock_timeout;
