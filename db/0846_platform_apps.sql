-- migrate: no-transaction
-- 0846 (GR-19): first-party apps registered once by the platform and installed on many shops.
--
--   * cm__platform_apps         the platform's catalogue of reusable app definitions. It has no org_id: it belongs to no shop and holds no secret
--                               and no shop's data. Its client secret is derived, never stored (src/apps/secrets.ts clientSecretOf over the
--                               platform org, the app's id and `secret_version`), so rotating it is one counter. Only the platform credential
--                               (cmplat_*) writes it (src/apps/platform.ts, cm.platform_app.*), in a transaction bound to the platform org.
--   * cm__apps.platform_app_id  the shop's own app row that installs a platform app. The row stays a tenant row of that shop (forced row-level
--                               security, as before), so its installation, tokens and webhook subscriptions are isolated per shop exactly as a
--                               custom app's are. Null: an ordinary app the shop made itself.
--
-- Additive: code that does not know these neither reads nor writes them. Deploy order and the rolling-deploy activation gate: docs/migrations.md.
-- Run a statement at a time: each ALTER commits and releases its short ACCESS EXCLUSIVE lock before VALIDATE scans cm__apps.
-- Replay-safe: every statement is guarded, so running it again (in whole or from any statement) on a migrated database changes nothing.
SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__platform_apps (
  id uuid PRIMARY KEY,
  handle text NOT NULL UNIQUE CHECK (handle ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length(handle) <= 100),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  client_id text NOT NULL UNIQUE,
  secret_version integer NOT NULL DEFAULT 1 CHECK (secret_version >= 1),
  requested_scopes text[] NOT NULL DEFAULT '{}',
  redirect_urls text[] NOT NULL DEFAULT '{}',
  app_url text,
  developer_name text,
  compliance_urls jsonb NOT NULL DEFAULT '{}'::jsonb,
  disabled_at timestamptz,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE base.cm__apps ADD COLUMN IF NOT EXISTS platform_app_id uuid;

DO $fk$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__apps'::regclass AND conname = 'cm__apps_platform_app_id_fkey') THEN
    ALTER TABLE base.cm__apps ADD CONSTRAINT cm__apps_platform_app_id_fkey FOREIGN KEY (platform_app_id) REFERENCES base.cm__platform_apps (id) NOT VALID;
  END IF;
END
$fk$;

DO $validate$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__apps'::regclass AND conname = 'cm__apps_platform_app_id_fkey' AND NOT convalidated) THEN
    ALTER TABLE base.cm__apps VALIDATE CONSTRAINT cm__apps_platform_app_id_fkey;
  END IF;
END
$validate$;

-- Every login that serves traffic reads the catalogue (a shop's token request, a webhook's signature, an install's FOR SHARE lock); only a
-- transaction bound to the platform org writes it, and nothing deletes it (a platform app is disabled, never deleted). The same writers as the shop
-- tables (0808), without DELETE. Once the tenant tables force row-level security, this table forces it too, with these policies:
--   platform_apps_read    SELECT  every row, for every session (the catalogue is public and holds no secret)
--   platform_apps_write   INSERT  only when the session is bound to the platform org
--   platform_apps_update  UPDATE  only when the session is bound to the platform org. Its USING is true and its WITH CHECK names the platform
--                                 org: PostgreSQL applies an UPDATE policy's USING to SELECT ... FOR SHARE as well, so a shop-bound install still
--                                 locks the row it reads, and an UPDATE from any other session is refused (42501) instead of matching no row.
--   (no DELETE policy)            DELETE matches no row for every login under forced row-level security.
-- Before activation, db/activation/tenant_rls.sql sets the same (and db/activation/rollback_tenant_rls.sql removes it with the tenant policies).
DO $rls$
DECLARE
  writer_role name;
BEGIN
  IF (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'base.cm__products'::regclass) THEN
    ALTER TABLE ONLY base.cm__platform_apps ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__platform_apps FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__platform_apps'::regclass AND polname = 'platform_apps_read') THEN
      CREATE POLICY platform_apps_read ON base.cm__platform_apps FOR SELECT USING (true);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__platform_apps'::regclass AND polname = 'platform_apps_write') THEN
      CREATE POLICY platform_apps_write ON base.cm__platform_apps FOR INSERT
        WITH CHECK ((SELECT nullif(current_setting('app.org_id', true), '')::uuid) = '00000000-0000-8000-8000-000000000001'::uuid);
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__platform_apps'::regclass AND polname = 'platform_apps_update') THEN
      CREATE POLICY platform_apps_update ON base.cm__platform_apps FOR UPDATE USING (true)
        WITH CHECK ((SELECT nullif(current_setting('app.org_id', true), '')::uuid) = '00000000-0000-8000-8000-000000000001'::uuid);
    END IF;
  END IF;
  FOR writer_role IN
    SELECT DISTINCT grantee FROM information_schema.role_table_grants
      WHERE table_schema = 'base' AND table_name = 'cm__products' AND privilege_type = 'UPDATE'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON base.cm__platform_apps TO %I', writer_role);
  END LOOP;
END
$rls$;

RESET lock_timeout;
