-- migrate: deploy=expand
-- An immutable selection. Only the individual governed billing requests can claim a cycle.
SET LOCAL lock_timeout = '5s';

DO $billing$
DECLARE
  created boolean := to_regclass('base.cm__subscription_cycle_batches') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__subscription_cycle_batches (
    org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    requester_id text NOT NULL,
    key_digest text NOT NULL,
    intent_digest text NOT NULL,
    items jsonb NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) <= 100),
    -- Only terminal refusals before governance creates a request go here.
    refused_keys text[] NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (org_id, requester_id, key_digest)
  );

  ALTER TABLE ONLY base.cm__subscription_cycle_batches ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__subscription_cycle_batches FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__subscription_cycle_batches'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__subscription_cycle_batches
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__subscription_cycle_batches FROM PUBLIC;
  -- Clear broad defaults on creation. Preserve any subsequent operator grants on replay.
  IF created THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__subscription_cycle_batches'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__subscription_cycle_batches FROM %I', grantee);
    END LOOP;
  END IF;
  -- Only billing writers may record a refusal. The selection is immutable.
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__subscription_cycle_charges'::regclass AND a.privilege_type = 'INSERT' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE (refused_keys) ON TABLE base.cm__subscription_cycle_batches TO %I', grantee);
  END LOOP;
END
$billing$;
