-- migrate: deploy=expand
SET LOCAL lock_timeout = '5s';

-- Category-specific labels can differ from the shared choice list's name.
ALTER TABLE base.cm__taxonomy_categories
  ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS attributes jsonb NOT NULL DEFAULT '[]';

CREATE TABLE IF NOT EXISTS base.cm__taxonomy_attributes (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id text NOT NULL,
  name text NOT NULL,
  "values" jsonb NOT NULL CHECK (jsonb_typeof("values") = 'array'),
  PRIMARY KEY (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__taxonomy_attributes_values_ix
  ON base.cm__taxonomy_attributes USING gin ("values" jsonb_path_ops);

ALTER TABLE ONLY base.cm__taxonomy_attributes ENABLE ROW LEVEL SECURITY;
ALTER TABLE ONLY base.cm__taxonomy_attributes FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE base.cm__taxonomy_attributes FROM PUBLIC;
DO $taxonomy$
DECLARE privilege record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'base.cm__taxonomy_attributes'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__taxonomy_attributes
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;
  FOR privilege IN
    SELECT DISTINCT r.rolname, a.privilege_type FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
    WHERE c.oid = 'base.cm__taxonomy_categories'::regclass AND a.grantee <> c.relowner
      AND a.privilege_type IN ('SELECT', 'INSERT', 'UPDATE')
  LOOP
    EXECUTE format('GRANT %s ON TABLE base.cm__taxonomy_attributes TO %I', privilege.privilege_type, privilege.rolname);
  END LOOP;
END
$taxonomy$;
