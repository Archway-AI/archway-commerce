-- migrate: no-transaction
-- migrate: deploy=expand
-- 0889: saved custom reports (declarative dataset/dimension/metric/filter specs, executed by src/reports/custom.ts).
-- Additive table with forced tenant RLS; nothing on an existing hot path changes.
SET lock_timeout = '5s';

DO $custom_reports$
DECLARE
  is_new boolean := to_regclass('base.cm__custom_reports') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__custom_reports (
    org_id uuid NOT NULL REFERENCES base.orgs (id),
    id uuid NOT NULL,
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    description text CHECK (description IS NULL OR length(description) <= 2000),
    dataset text NOT NULL CHECK (dataset IN ('sales', 'orders', 'products', 'customers', 'inventory')),
    spec jsonb NOT NULL CHECK (jsonb_typeof(spec) = 'object'),
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id)
  );
  CREATE INDEX IF NOT EXISTS cm__custom_reports_org_name_ix ON base.cm__custom_reports (org_id, lower(name), id);

  ALTER TABLE ONLY base.cm__custom_reports ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__custom_reports FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__custom_reports'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__custom_reports
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__custom_reports FROM PUBLIC;
  IF is_new THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__custom_reports'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__custom_reports FROM %I', grantee);
    END LOOP;
  END IF;

  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__custom_reports TO %I', grantee);
  END LOOP;
END
$custom_reports$;

RESET lock_timeout;
