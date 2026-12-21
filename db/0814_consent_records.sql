SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__consent_records (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  request_id uuid NOT NULL,
  schema text NOT NULL CHECK (schema = 'archway.consent_record.v1'),
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  shop text CHECK (length(shop) <= 255),
  tenant text CHECK (length(tenant) <= 255),
  client_id text CHECK (length(client_id) <= 128),
  customer_id text CHECK (length(customer_id) <= 128),
  action text NOT NULL CHECK (action IN ('accept_all', 'reject_all', 'custom', 'withdraw', 'load', 'gpc')),
  source text NOT NULL CHECK (source IN ('banner', 'api', 'cookie', 'default')),
  categories jsonb NOT NULL CHECK (jsonb_typeof(categories) = 'object'),
  choice jsonb CHECK (choice IS NULL OR jsonb_typeof(choice) = 'object'),
  consent_scope text NOT NULL CHECK (consent_scope IN ('marketing', 'analytics', 'unknown', 'denied')),
  region text CHECK (length(region) <= 16),
  region_rule text NOT NULL CHECK (length(region_rule) <= 64),
  consent_model text NOT NULL CHECK (consent_model IN ('opt-in', 'opt-out')),
  policy_revision text NOT NULL CHECK (length(policy_revision) <= 64),
  gpc boolean NOT NULL,
  library jsonb NOT NULL CHECK (jsonb_typeof(library) = 'object'),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, request_id)
);

CREATE INDEX IF NOT EXISTS cm__consent_records_org_client_idx ON base.cm__consent_records (org_id, client_id, received_at DESC) WHERE client_id IS NOT NULL;

CREATE OR REPLACE TRIGGER cm__consent_records_no_change BEFORE UPDATE OR DELETE OR TRUNCATE ON base.cm__consent_records
  FOR EACH STATEMENT EXECUTE FUNCTION base.cm__refuse_delete();

-- On an existing tenant deployment, enforce the policy in the same transaction.
-- On a fresh installation, db/activation/tenant_rls.sql activates all tenant tables together.
DO $rls$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'base' AND c.relname = 'cm__orders' AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ONLY base.cm__consent_records ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__consent_records FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__consent_records'::regclass AND polname = 'tenant_org') THEN
      CREATE POLICY tenant_org ON base.cm__consent_records
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
    END IF;
  END IF;
END;
$rls$;
