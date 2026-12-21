-- migrate: deploy=expand
-- 0850 (C2.4C): per-shop data encryption keys, so the shop secrets sealed under them (cm__shop_secrets rows
-- with a dek: key_id) can be destroyed by destroying the keys (crypto-shredding). Ciphertexts sealed directly under the deployment key, in
-- cm__shop_secrets or elsewhere, are outside this scope.
--
--   * cm__shop_keys  one shop's data encryption keys (DEKs). Each is 32 random bytes, kept only wrapped (AES-256-GCM) under the deployment key
--                    ARCHWAY_SECRETS_KEY (kek_id names which of its keys), and opens the cm__shop_secrets rows whose key_id is its key_id
--                    ('dek:<uuid>'). At most one is active (cm__shop_keys_active_org_uq): new secrets are sealed under it. Rotating keeps the old
--                    keys, inactive, so what they sealed still opens. Destroying (cm.shop.keys_destroy, src/shop/shop-keys.ts) blanks wrapped_dek
--                    and stamps destroyed_at on every key of the shop, and the row stays as a tombstone: no serving login deletes it.
--
-- Additive and dark: nothing seals under a DEK until the platform provisions one (cm.shop.key_rotate) or ARCHWAY_SHOP_DEK_ENABLED is "true".
-- Secrets sealed directly under ARCHWAY_SECRETS_KEY are unchanged. Deploy order and the rolling-deploy activation gate: docs/migrations.md.
-- The table is installed with its protection in one statement: it never exists without row-level security (once activated) and its grants. The
-- serving roles are the roles granted UPDATE on cm__shop_secrets (the logins that seal and store shop secrets); a role granted only catalogue or
-- other tables gets nothing here, and no role may DELETE or TRUNCATE a key, so a destroyed key stays as a tombstone.
-- Replay-safe: every statement is guarded, so running it again on a migrated database changes nothing.
SET LOCAL lock_timeout = '5s';

DO $shop_keys$
DECLARE
  created boolean := to_regclass('base.cm__shop_keys') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__shop_keys (
    org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
    key_id text NOT NULL CHECK (key_id ~ '^dek:[A-Za-z0-9._-]{1,56}$'),
    kek_id text NOT NULL CHECK (kek_id ~ '^[\w.-]{1,64}$'),
    wrapped_dek text NOT NULL,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    destroyed_at timestamptz,
    PRIMARY KEY (org_id, key_id),
    CONSTRAINT cm__shop_keys_destroyed_ck CHECK (
      (destroyed_at IS NULL AND length(wrapped_dek) > 0) OR (destroyed_at IS NOT NULL AND wrapped_dek = '' AND active = false)
    )
  );
  CREATE UNIQUE INDEX IF NOT EXISTS cm__shop_keys_active_org_uq ON base.cm__shop_keys (org_id) WHERE active AND destroyed_at IS NULL;

  -- Before activation, db/activation/tenant_rls.sql gives this table the tenant_org policy with every other org_id table. After it, this does.
  IF (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'base.cm__products'::regclass) THEN
    ALTER TABLE ONLY base.cm__shop_keys ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__shop_keys FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__shop_keys'::regclass AND polname = 'tenant_org') THEN
      CREATE POLICY tenant_org ON base.cm__shop_keys
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
    END IF;
  END IF;

  REVOKE ALL ON TABLE base.cm__shop_keys FROM PUBLIC;
  -- A table this statement made holds only what default privileges gave it: take that from every role but its owner. The serving roles get
  -- theirs back below. On a replay the table is left as an operator may have since granted it.
  IF created THEN
    FOR grantee IN
      SELECT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__shop_keys'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__shop_keys FROM %I', grantee);
    END LOOP;
  END IF;
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__shop_secrets'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE base.cm__shop_keys FROM %I', grantee);  -- DELETE and TRUNCATE included, whatever granted them
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE base.cm__shop_keys TO %I', grantee);
  END LOOP;
END
$shop_keys$;
