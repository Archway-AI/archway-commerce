-- migrate: no-transaction
-- migrate: deploy=expand
-- 0849 (C2.4C): durable Console store bindings, and the mark on a governance key that a Console exchange minted it.
--
--   * cm__console_bindings     which shop a Console (organization, store) pair signs in to. The platform credential binds and unbinds it
--                              (cm.shop.console_bind, cm.shop.console_unbind in src/auth/console-bindings.ts). A binding is revoked, never deleted:
--                              a revoked pair keeps naming its shop, so /admin/v1/session/console-exchange refuses it (403) instead of falling back
--                              to the deployment's static ARCHWAY_CONSOLE_OIDC_STORE_BINDINGS_JSON, and no other shop can take the pair.
--                              At most one active binding per shop (cm__console_bindings_active_org_uq).
--   * cm__gov_keys.auth_source 'console' on a key minted by the Console exchange, so unbinding a pair or disabling its shop revokes exactly those
--                              keys and leaves the shop's own staff keys alone. Null: every other key.
--   * cm_preorg_console_binding(console_org_id, console_store_id)
--                              the shop a pair names, before the request knows its shop, and whether the binding is usable: 'active', 'revoked'
--                              (the binding was revoked) or 'shop_disabled'. No row: the pair was never bound here.
--
-- Additive: code that does not know these neither reads nor writes them. This file runs a statement at a time, so each object is installed with its
-- protection in one statement (a DO block runs atomically): no commit ever leaves cm__console_bindings without row-level security and its grants,
-- or cm_preorg_console_binding executable by PUBLIC. The serving roles are the roles granted UPDATE on cm__gov_keys (the logins that mint and revoke
-- keys); a role granted only catalogue or other tables gets nothing here, and no role may DELETE or TRUNCATE a binding. The ALTERs of cm__gov_keys stay
-- separate statements, so each commits and releases its short ACCESS EXCLUSIVE lock before VALIDATE scans the table.
-- Replay-safe: every statement is guarded, so running it again (in whole or from any statement) on a migrated database changes nothing.
--
-- Rolling-deploy gate (docs/migrations.md, "Console store bindings and shop DEKs"): a binary older than this release mints Console keys with no
-- auth_source, which unbinding does not revoke. This file marks no existing key: a pre-0849 cm__gov_keys row records nothing that ties it to a
-- cm.session.console_exchange rather than to a staff key made with principalOf beside one, so every key minted before this release keeps
-- auth_source NULL and is never revoked by cm.shop.console_unbind or cm.shop.disable. Those Console keys expire on their own within 60 minutes
-- (the longest Console session). Rely on unbinding or disabling to end Console sessions only once every serving instance runs this release and a
-- further 60 minutes have passed.
SET lock_timeout = '5s';

DO $bindings$
DECLARE
  created boolean := to_regclass('base.cm__console_bindings') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__console_bindings (
    console_org_id text NOT NULL CHECK (console_org_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
    console_store_id text NOT NULL CHECK (console_store_id ~ '^[A-Za-z0-9._:-]{1,128}$'),
    org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    revoked_at timestamptz,
    PRIMARY KEY (console_org_id, console_store_id)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS cm__console_bindings_active_org_uq ON base.cm__console_bindings (org_id) WHERE revoked_at IS NULL;

  -- Before activation, db/activation/tenant_rls.sql gives this table the tenant_org policy with every other org_id table. After it, this does.
  IF (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'base.cm__products'::regclass) THEN
    ALTER TABLE ONLY base.cm__console_bindings ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__console_bindings FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__console_bindings'::regclass AND polname = 'tenant_org') THEN
      CREATE POLICY tenant_org ON base.cm__console_bindings
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
    END IF;
  END IF;

  REVOKE ALL ON TABLE base.cm__console_bindings FROM PUBLIC;
  -- A table this statement made holds only what default privileges gave it: take that from every role but its owner. The serving roles get
  -- theirs back below. On a replay the table is left as an operator may have since granted it.
  IF created THEN
    FOR grantee IN
      SELECT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__console_bindings'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__console_bindings FROM %I', grantee);
    END LOOP;
  END IF;
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('REVOKE ALL ON TABLE base.cm__console_bindings FROM %I', grantee);  -- DELETE and TRUNCATE included, whatever granted them
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE base.cm__console_bindings TO %I', grantee);
  END LOOP;
END
$bindings$;

ALTER TABLE base.cm__gov_keys ADD COLUMN IF NOT EXISTS auth_source text;

DO $ck$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__gov_keys'::regclass AND conname = 'cm__gov_keys_auth_source_ck') THEN
    ALTER TABLE base.cm__gov_keys ADD CONSTRAINT cm__gov_keys_auth_source_ck CHECK (auth_source IS NULL OR auth_source IN ('console')) NOT VALID;
  END IF;
END
$ck$;

DO $validate$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__gov_keys'::regclass AND conname = 'cm__gov_keys_auth_source_ck' AND NOT convalidated) THEN
    ALTER TABLE base.cm__gov_keys VALIDATE CONSTRAINT cm__gov_keys_auth_source_ck;
  END IF;
END
$validate$;

-- cm__console_bindings is a tenant table, and the exchange runs before it knows its shop, so the lookup runs as this function's owner (the pattern
-- of db/0749_rls_lookups.sql) and refuses (42501) rather than answer nothing when its owner does not see every row. cm.shop.console_bind calls it
-- too, inside a transaction bound to the target shop, to see whether another shop holds the pair. It answers with the owning org and the state
-- only, never another column. It is made with PUBLIC already refused and EXECUTE granted to the serving roles in the same statement;
-- db/activation/grant_app_role.sql grants it to each serving login and db/activation/revoke_public_lookups.sql lists it.
DO $lookup$
DECLARE
  created boolean := to_regprocedure('base.cm_preorg_console_binding(text, text)') IS NULL;
  grantee name;
BEGIN
  CREATE OR REPLACE FUNCTION base.cm_preorg_console_binding(p_console_org_id text, p_console_store_id text)
  RETURNS TABLE (org_id uuid, status text)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, base, pg_temp AS $fn$
  BEGIN
    PERFORM base.cm_require_all_rows('base.cm__console_bindings');
    RETURN QUERY
      SELECT b.org_id,
        CASE WHEN b.revoked_at IS NOT NULL THEN 'revoked' WHEN s.org_id IS NULL OR s.disabled_at IS NOT NULL THEN 'shop_disabled' ELSE 'active' END
      FROM base.cm__console_bindings b
      LEFT JOIN base.cm__shops s ON s.org_id = b.org_id
      WHERE b.console_org_id = p_console_org_id AND b.console_store_id = p_console_store_id;
  END
  $fn$;

  REVOKE EXECUTE ON FUNCTION base.cm_preorg_console_binding(text, text) FROM PUBLIC;
  IF created THEN
    FOR grantee IN
      SELECT r.rolname FROM pg_catalog.pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE p.oid = 'base.cm_preorg_console_binding(text, text)'::regprocedure AND a.grantee <> p.proowner
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION base.cm_preorg_console_binding(text, text) FROM %I', grantee);
    END LOOP;
  END IF;
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION base.cm_preorg_console_binding(text, text) TO %I', grantee);
  END LOOP;
END
$lookup$;

RESET lock_timeout;
