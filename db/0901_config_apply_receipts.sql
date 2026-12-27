-- Durable idempotency receipts for transactional declarative shop configuration applies.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__config_apply_receipts (
  org_id uuid NOT NULL REFERENCES base.orgs(id),
  idempotency_key_sha256 text NOT NULL,
  request_fingerprint_sha256 text NOT NULL,
  actor_id text NOT NULL,
  actor_kind text NOT NULL CHECK (actor_kind IN ('person', 'agent')),
  plan_hash text NOT NULL,
  before_revision text NOT NULL,
  after_revision text NOT NULL,
  after_content_sha256 text NOT NULL,
  destructive_count integer NOT NULL DEFAULT 0 CHECK (destructive_count >= 0),
  applied boolean NOT NULL,
  receipt_json jsonb NOT NULL,
  effective_config jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, idempotency_key_sha256)
);

-- On an existing tenant deployment, enforce the policy in the same transaction.
-- On a fresh installation, db/activation/tenant_rls.sql activates all tenant tables together.
DO $rls$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'base' AND c.relname = 'cm__orders' AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ONLY base.cm__config_apply_receipts ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__config_apply_receipts FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy
      WHERE polrelid = 'base.cm__config_apply_receipts'::regclass AND polname = 'tenant_org'
    ) THEN
      CREATE POLICY tenant_org ON base.cm__config_apply_receipts
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
    END IF;
  END IF;
END;
$rls$;

COMMIT;
