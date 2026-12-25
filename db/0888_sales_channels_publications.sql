-- 0888: sales channels and catalog publications.
-- base.cm__channels names where the catalog is sold or syndicated (online_store, google, meta, tiktok, pinterest, acp, headless, custom).
-- base.cm__channel_publications holds per-channel, per-product/collection publication state.
--
-- Zero-regression semantics: with no row here, every active product is published on every channel. A product leaves a channel only when a
-- publication row says published = false, or when the channel has auto_publish = false and the product has no published = true row.
-- Additive and rolling-upgrade safe: old binaries ignore both tables.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $channels$
DECLARE
  new_channels boolean := to_regclass('base.cm__channels') IS NULL;
  new_publications boolean := to_regclass('base.cm__channel_publications') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__channels (
    org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
    id uuid NOT NULL,
    handle text NOT NULL CHECK (handle ~ '^[a-z0-9][a-z0-9_-]{0,62}$'),
    name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
    kind text NOT NULL CHECK (kind IN ('online_store', 'google', 'meta', 'tiktok', 'pinterest', 'acp', 'headless', 'custom')),
    enabled boolean NOT NULL DEFAULT true,
    auto_publish boolean NOT NULL DEFAULT true,
    settings jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, handle)
  );

  CREATE TABLE IF NOT EXISTS base.cm__channel_publications (
    org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
    channel_id uuid NOT NULL,
    resource_type text NOT NULL CHECK (resource_type IN ('product', 'collection')),
    resource_id uuid NOT NULL,
    published boolean NOT NULL DEFAULT true,
    published_at timestamptz,
    PRIMARY KEY (org_id, channel_id, resource_type, resource_id),
    FOREIGN KEY (org_id, channel_id) REFERENCES base.cm__channels (org_id, id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS cm__channel_publications_resource_ix
    ON base.cm__channel_publications (org_id, resource_type, resource_id);
  CREATE INDEX IF NOT EXISTS cm__channel_publications_channel_ix
    ON base.cm__channel_publications (org_id, channel_id, resource_type, published);

  ALTER TABLE ONLY base.cm__channels ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__channels FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__channels'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__channels
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;
  ALTER TABLE ONLY base.cm__channel_publications ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__channel_publications FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__channel_publications'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__channel_publications
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__channels, base.cm__channel_publications FROM PUBLIC;
  IF new_channels THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__channels'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__channels FROM %I', grantee);
    END LOOP;
  END IF;
  IF new_publications THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__channel_publications'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__channel_publications FROM %I', grantee);
    END LOOP;
  END IF;

  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__channels TO %I', grantee);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__channel_publications TO %I', grantee);
  END LOOP;
END
$channels$;
COMMIT;
