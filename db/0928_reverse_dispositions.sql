-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

-- A physical disposition can precede financial processing. Each counter is
-- bounded by the approved quantity. The staff restock route still requires receipt.
ALTER TABLE base.cm__return_lines
  DROP CONSTRAINT IF EXISTS cm__return_lines_check1,
  DROP CONSTRAINT IF EXISTS cm__return_lines_restock_limit,
  ADD CONSTRAINT cm__return_lines_restock_limit CHECK (restocked_quantity <= quantity) NOT VALID;
ALTER TABLE base.cm__return_lines VALIDATE CONSTRAINT cm__return_lines_restock_limit;

DO $dispositions$
DECLARE
  created boolean := to_regclass('base.cm__return_dispositions') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__return_dispositions (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    return_line_item_id uuid NOT NULL,
    request_id uuid NOT NULL,
    position integer NOT NULL CHECK (position >= 0),
    quantity integer NOT NULL CHECK (quantity > 0),
    disposition_type text NOT NULL CHECK (disposition_type IN ('RESTOCKED', 'NOT_RESTOCKED', 'MISSING', 'PROCESSING_REQUIRED')),
    location_id uuid,
    created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    CHECK (disposition_type <> 'RESTOCKED' OR location_id IS NOT NULL),
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, request_id, position),
    FOREIGN KEY (org_id, return_line_item_id) REFERENCES base.cm__return_lines (org_id, id),
    FOREIGN KEY (org_id, request_id) REFERENCES base.cm__gov_requests (org_id, id),
    FOREIGN KEY (org_id, location_id) REFERENCES base.cm__locations (org_id, id)
  );
  ALTER TABLE ONLY base.cm__return_dispositions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__return_dispositions FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__return_dispositions'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__return_dispositions
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;
  REVOKE ALL ON TABLE base.cm__return_dispositions FROM PUBLIC;
  IF created THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__return_dispositions'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__return_dispositions FROM %I', grantee);
    END LOOP;
  END IF;
  -- Append-only for the same tenant roles that can record returned stock.
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__return_lines'::regclass AND a.privilege_type = 'SELECT' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT ON TABLE base.cm__return_dispositions TO %I', grantee);
    IF has_table_privilege(grantee, 'base.cm__return_lines', 'UPDATE') THEN
      EXECUTE format('GRANT INSERT ON TABLE base.cm__return_dispositions TO %I', grantee);
    END IF;
  END LOOP;
END
$dispositions$;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__return_dispositions_line_ix
  ON base.cm__return_dispositions (org_id, return_line_item_id);
RESET lock_timeout;
