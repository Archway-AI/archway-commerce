-- One version per shop for the complete ordered checkout block configuration.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__checkout_blocks (
  org_id uuid PRIMARY KEY REFERENCES base.cm__shops(org_id),
  blocks jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(blocks) = 'array' AND jsonb_array_length(blocks) <= 10),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- On an existing tenant deployment, enforce the policy in the same transaction.
-- On a fresh installation, db/activation/tenant_rls.sql activates all tenant tables together.
DO $rls$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'base' AND c.relname = 'cm__orders' AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ONLY base.cm__checkout_blocks ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__checkout_blocks FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__checkout_blocks'::regclass AND polname = 'tenant_org') THEN
      CREATE POLICY tenant_org ON base.cm__checkout_blocks
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
    END IF;
  END IF;
END;
$rls$;

COMMIT;
