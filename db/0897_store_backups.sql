-- migrate: no-transaction
-- migrate: deploy=expand
-- 0897: store backups. A snapshot is one tenant export (src/ops/tenant-export.ts) bundled and kept in private storage (or, where the storage cannot keep a
-- private file, as text in the row), with the digest of its manifest and the digest of the signed download token. One schedule row per shop.
-- Additive: two new tenant tables with forced RLS.
SET lock_timeout = '5s';

DO $backups$
DECLARE
  new_snapshots boolean := to_regclass('base.cm__backup_snapshots') IS NULL;
  new_schedules boolean := to_regclass('base.cm__backup_schedules') IS NULL;
  t text;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__backup_snapshots (
    org_id uuid NOT NULL REFERENCES base.orgs (id),
    id uuid NOT NULL,
    trigger text NOT NULL CHECK (trigger IN ('manual', 'scheduled')),
    status text NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
    format text NOT NULL DEFAULT 'archway.commerce.tenant_export.v1',
    table_count integer NOT NULL DEFAULT 0,
    row_count bigint NOT NULL DEFAULT 0,
    byte_size bigint NOT NULL DEFAULT 0,
    manifest_sha256 text,
    storage_key text,
    content_fallback text,
    download_token_sha256 text,
    error_code text,
    created_by text,
    created_at timestamptz NOT NULL DEFAULT now(),
    completed_at timestamptz,
    expires_at timestamptz,
    PRIMARY KEY (org_id, id)
  );
  CREATE INDEX IF NOT EXISTS cm__backup_snapshots_created_ix ON base.cm__backup_snapshots (org_id, created_at DESC, id);

  CREATE TABLE IF NOT EXISTS base.cm__backup_schedules (
    org_id uuid PRIMARY KEY REFERENCES base.orgs (id),
    enabled boolean NOT NULL DEFAULT false,
    cadence text NOT NULL DEFAULT 'weekly' CHECK (cadence IN ('daily', 'weekly')),
    retention_days integer NOT NULL DEFAULT 30 CHECK (retention_days BETWEEN 7 AND 365),
    last_run_at timestamptz,
    next_run_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  FOREACH t IN ARRAY ARRAY['cm__backup_snapshots', 'cm__backup_schedules'] LOOP
    EXECUTE format('ALTER TABLE ONLY base.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE ONLY base.%I FORCE ROW LEVEL SECURITY', t);
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = format('base.%I', t)::regclass AND polname = 'tenant_org') THEN
      EXECUTE format($p$CREATE POLICY tenant_org ON base.%I
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$p$, t);
    END IF;
    EXECUTE format('REVOKE ALL ON TABLE base.%I FROM PUBLIC', t);
    IF (t = 'cm__backup_snapshots' AND new_snapshots) OR (t = 'cm__backup_schedules' AND new_schedules) THEN
      FOR grantee IN
        SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
          WHERE c.oid = format('base.%I', t)::regclass AND a.grantee <> c.relowner
      LOOP
        EXECUTE format('REVOKE ALL ON TABLE base.%I FROM %I', t, grantee);
      END LOOP;
    END IF;
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__products'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.%I TO %I', t, grantee);
    END LOOP;
  END LOOP;
END
$backups$;
RESET lock_timeout;
