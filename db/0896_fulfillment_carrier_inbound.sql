-- migrate: no-transaction
-- migrate: deploy=expand
-- 0896: carrier reweigh / postage adjustments and multi-shipment inbound inventory.
--   * base.cm__shipping_label_ledger (db/0870) already allows entry_type 'carrier_adjustment'; it gains the reason and the declared and actual weights, and a
--     partial unique index so one carrier adjustment (provider_reference) is recorded once per label however often the carrier's webhook repeats.
--   * base.cm__inventory_shipments and base.cm__inventory_shipment_lines: the shipments of one inventory transfer (Shopify's InventoryShipment), each
--     with its own tracking, and what each line of it was received as (accepted, rejected, damaged, quality control).
-- Additive: two new tenant tables with forced RLS, three nullable columns, one concurrently built index.
SET lock_timeout = '5s';

DO $inbound$
DECLARE
  new_shipments boolean := to_regclass('base.cm__inventory_shipments') IS NULL;
  new_lines boolean := to_regclass('base.cm__inventory_shipment_lines') IS NULL;
  grantee name;
  tbl text;
BEGIN
  ALTER TABLE base.cm__shipping_label_ledger ADD COLUMN IF NOT EXISTS adjustment_reason text;
  ALTER TABLE base.cm__shipping_label_ledger ADD COLUMN IF NOT EXISTS declared_weight_grams integer;
  ALTER TABLE base.cm__shipping_label_ledger ADD COLUMN IF NOT EXISTS actual_weight_grams integer;
  -- Added NOT VALID so no row is scanned under the lock; the three columns are new and null, so every existing row satisfies each check. A replay leaves one alone.
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__shipping_label_ledger'::regclass AND conname = 'cm__shipping_label_ledger_adjustment_reason_check') THEN
    ALTER TABLE base.cm__shipping_label_ledger ADD CONSTRAINT cm__shipping_label_ledger_adjustment_reason_check
      CHECK (adjustment_reason IS NULL OR length(adjustment_reason) BETWEEN 1 AND 500) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__shipping_label_ledger'::regclass AND conname = 'cm__shipping_label_ledger_declared_weight_check') THEN
    ALTER TABLE base.cm__shipping_label_ledger ADD CONSTRAINT cm__shipping_label_ledger_declared_weight_check
      CHECK (declared_weight_grams IS NULL OR declared_weight_grams >= 0) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__shipping_label_ledger'::regclass AND conname = 'cm__shipping_label_ledger_actual_weight_check') THEN
    ALTER TABLE base.cm__shipping_label_ledger ADD CONSTRAINT cm__shipping_label_ledger_actual_weight_check
      CHECK (actual_weight_grams IS NULL OR actual_weight_grams >= 0) NOT VALID;
  END IF;

  CREATE TABLE IF NOT EXISTS base.cm__inventory_shipments (
    org_id uuid NOT NULL REFERENCES base.orgs (id),
    id uuid NOT NULL,
    transfer_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'IN_TRANSIT', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CANCELED')),
    tracking_number text CHECK (tracking_number IS NULL OR length(tracking_number) BETWEEN 1 AND 200),
    tracking_company text CHECK (tracking_company IS NULL OR length(tracking_company) BETWEEN 1 AND 200),
    tracking_url text CHECK (tracking_url IS NULL OR length(tracking_url) BETWEEN 1 AND 2000),
    estimated_arrival_at timestamptz,
    shipped_at timestamptz,
    received_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, transfer_id) REFERENCES base.cm__inventory_transfers (org_id, id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS cm__inventory_shipments_transfer_ix ON base.cm__inventory_shipments (org_id, transfer_id, created_at);

  CREATE TABLE IF NOT EXISTS base.cm__inventory_shipment_lines (
    org_id uuid NOT NULL REFERENCES base.orgs (id),
    id uuid NOT NULL,
    shipment_id uuid NOT NULL,
    variant_id uuid NOT NULL,
    quantity integer NOT NULL CHECK (quantity > 0),
    accepted_quantity integer NOT NULL DEFAULT 0 CHECK (accepted_quantity >= 0),
    rejected_quantity integer NOT NULL DEFAULT 0 CHECK (rejected_quantity >= 0),
    damaged_quantity integer NOT NULL DEFAULT 0 CHECK (damaged_quantity >= 0),
    quality_control_quantity integer NOT NULL DEFAULT 0 CHECK (quality_control_quantity >= 0),
    PRIMARY KEY (org_id, id),
    CONSTRAINT cm__inventory_shipment_lines_received CHECK (accepted_quantity + rejected_quantity + damaged_quantity + quality_control_quantity <= quantity),
    FOREIGN KEY (org_id, shipment_id) REFERENCES base.cm__inventory_shipments (org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, variant_id) REFERENCES base.cm__variants (org_id, id) ON DELETE RESTRICT,
    UNIQUE (org_id, shipment_id, variant_id)
  );

  FOREACH tbl IN ARRAY ARRAY['cm__inventory_shipments', 'cm__inventory_shipment_lines'] LOOP
    EXECUTE format('ALTER TABLE ONLY base.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE ONLY base.%I FORCE ROW LEVEL SECURITY', tbl);
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = format('base.%I', tbl)::regclass AND polname = 'tenant_org') THEN
      EXECUTE format($p$CREATE POLICY tenant_org ON base.%I
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$p$, tbl);
    END IF;
    EXECUTE format('REVOKE ALL ON TABLE base.%I FROM PUBLIC', tbl);
  END LOOP;

  IF new_shipments THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__inventory_shipments'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__inventory_shipments FROM %I', grantee);
    END LOOP;
  END IF;
  IF new_lines THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__inventory_shipment_lines'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__inventory_shipment_lines FROM %I', grantee);
    END LOOP;
  END IF;

  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__products'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__inventory_shipments, base.cm__inventory_shipment_lines TO %I', grantee);
  END LOOP;
END
$inbound$;

-- Validated in statements of their own, as db/0799 does: the scan blocks no write (the columns are new and null, so each check passes), and a replay finds them valid.
ALTER TABLE base.cm__shipping_label_ledger VALIDATE CONSTRAINT cm__shipping_label_ledger_adjustment_reason_check;
ALTER TABLE base.cm__shipping_label_ledger VALIDATE CONSTRAINT cm__shipping_label_ledger_declared_weight_check;
ALTER TABLE base.cm__shipping_label_ledger VALIDATE CONSTRAINT cm__shipping_label_ledger_actual_weight_check;

-- One carrier adjustment per label and carrier reference: a repeated webhook, or the same adjustment typed twice, adds nothing.
RESET lock_timeout;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__shipping_label_ledger_adjustment_ux
  ON base.cm__shipping_label_ledger (org_id, shipping_label_id, provider_reference)
  WHERE entry_type = 'carrier_adjustment' AND provider_reference IS NOT NULL;
