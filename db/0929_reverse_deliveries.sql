-- migrate: no-transaction
-- migrate: deploy=expand
-- An inbound package covers a fixed subset of one shipment's return lines.
-- Its external shipping details can change without moving inventory.
SET lock_timeout = '5s';

DO $deliveries$
DECLARE
  new_headers boolean := to_regclass('base.cm__reverse_deliveries') IS NULL;
  new_lines boolean := to_regclass('base.cm__reverse_delivery_lines') IS NULL;
  target regclass;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__reverse_deliveries (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    return_id uuid NOT NULL,
    reverse_fulfillment_order_id uuid NOT NULL,
    request_id uuid NOT NULL,
    tracking_number text,
    tracking_url text,
    tracking_company text,
    label_url text,
    label_created_at timestamptz,
    label_updated_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    CHECK ((label_url IS NULL) = (label_created_at IS NULL) AND (label_url IS NULL) = (label_updated_at IS NULL)),
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, request_id),
    FOREIGN KEY (org_id, return_id) REFERENCES base.cm__returns (org_id, id),
    FOREIGN KEY (org_id, reverse_fulfillment_order_id) REFERENCES base.cm__return_lines (org_id, id),
    FOREIGN KEY (org_id, request_id) REFERENCES base.cm__gov_requests (org_id, id)
  );
  CREATE INDEX IF NOT EXISTS cm__reverse_deliveries_return_ix
    ON base.cm__reverse_deliveries (org_id, return_id, created_at, id);

  CREATE TABLE IF NOT EXISTS base.cm__reverse_delivery_lines (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    delivery_id uuid NOT NULL,
    return_line_item_id uuid NOT NULL,
    position integer NOT NULL CHECK (position >= 0),
    quantity integer NOT NULL CHECK (quantity > 0),
    unit_offset integer NOT NULL CHECK (unit_offset >= 0),
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, id, return_line_item_id),
    UNIQUE (org_id, delivery_id, position),
    UNIQUE (org_id, delivery_id, return_line_item_id),
    FOREIGN KEY (org_id, delivery_id) REFERENCES base.cm__reverse_deliveries (org_id, id),
    FOREIGN KEY (org_id, return_line_item_id) REFERENCES base.cm__return_lines (org_id, id)
  );

  -- Link each new disposition to the exact package unit it accounts for.
  -- Historical dispositions and inspections without a package stay unbound.
  ALTER TABLE base.cm__return_dispositions ADD COLUMN IF NOT EXISTS delivery_line_id uuid;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__return_dispositions'::regclass
      AND conname = 'cm__return_dispositions_delivery_line_fk') THEN
    ALTER TABLE base.cm__return_dispositions ADD CONSTRAINT cm__return_dispositions_delivery_line_fk
      FOREIGN KEY (org_id, delivery_line_id, return_line_item_id)
      REFERENCES base.cm__reverse_delivery_lines (org_id, id, return_line_item_id) NOT VALID;
  END IF;

  FOREACH target IN ARRAY ARRAY['base.cm__reverse_deliveries'::regclass, 'base.cm__reverse_delivery_lines'::regclass]
  LOOP
    EXECUTE format('ALTER TABLE ONLY %s ENABLE ROW LEVEL SECURITY', target);
    EXECUTE format('ALTER TABLE ONLY %s FORCE ROW LEVEL SECURITY', target);
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = target AND polname = 'tenant_org') THEN
      EXECUTE format($policy$CREATE POLICY tenant_org ON %s
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$policy$, target);
    END IF;
    EXECUTE format('REVOKE ALL ON TABLE %s FROM PUBLIC', target);
    IF (target = 'base.cm__reverse_deliveries'::regclass AND new_headers)
      OR (target = 'base.cm__reverse_delivery_lines'::regclass AND new_lines) THEN
      FOR grantee IN
        SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
          WHERE c.oid = target AND a.grantee <> c.relowner
      LOOP
        EXECUTE format('REVOKE ALL ON TABLE %s FROM %I', target, grantee);
      END LOOP;
    END IF;
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__return_lines'::regclass AND a.privilege_type = 'SELECT' AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('GRANT SELECT ON TABLE %s TO %I', target, grantee);
      IF has_table_privilege(grantee, 'base.cm__return_lines', 'UPDATE') THEN
        EXECUTE format('GRANT INSERT ON TABLE %s TO %I', target, grantee);
        IF target = 'base.cm__reverse_deliveries'::regclass THEN
          EXECUTE format('GRANT UPDATE (tracking_number, tracking_url, tracking_company, label_url, label_created_at, label_updated_at, updated_at, version) ON TABLE %s TO %I', target, grantee);
        END IF;
      END IF;
    END LOOP;
  END LOOP;
END
$deliveries$;

-- Release the expansion lock before checking rows already on disk.
ALTER TABLE base.cm__return_dispositions VALIDATE CONSTRAINT cm__return_dispositions_delivery_line_fk;
RESET lock_timeout;
