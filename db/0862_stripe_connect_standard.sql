-- migrate: deploy=expand
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__payment_accounts
  ADD COLUMN IF NOT EXISTS auth_mode text NOT NULL DEFAULT 'byok',
  ADD COLUMN IF NOT EXISTS charges_enabled boolean,
  ADD COLUMN IF NOT EXISTS payouts_enabled boolean,
  ADD COLUMN IF NOT EXISTS details_submitted boolean,
  ADD COLUMN IF NOT EXISTS capabilities_synced_at timestamptz,
  ADD COLUMN IF NOT EXISTS last_disconnected_at timestamptz;

DO $ck$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
      WHERE conrelid = 'base.cm__payment_accounts'::regclass AND conname = 'cm__payment_accounts_auth_mode_ck') THEN
    ALTER TABLE base.cm__payment_accounts ADD CONSTRAINT cm__payment_accounts_auth_mode_ck
      CHECK (auth_mode IN ('byok', 'connect_standard') AND (auth_mode <> 'connect_standard' OR payment_provider = 'stripe')) NOT VALID;
  END IF;
END
$ck$;
ALTER TABLE base.cm__payment_accounts VALIDATE CONSTRAINT cm__payment_accounts_auth_mode_ck;

CREATE OR REPLACE TRIGGER cm__payment_accounts_immutable
  BEFORE UPDATE ON base.cm__payment_accounts FOR EACH ROW
  EXECUTE FUNCTION base.refuse_column_change('org_id', 'id', 'payment_provider', 'merchant_ref', 'live', 'auth_mode');

DO $connect$
DECLARE
  new_states boolean := to_regclass('base.cm__stripe_connect_states') IS NULL;
  new_lookup boolean := to_regprocedure('base.cm_preorg_stripe_connect_account(text, boolean)') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__stripe_connect_states (
    org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
    id uuid NOT NULL,
    state_sha256 text NOT NULL,
    nonce_sha256 text NOT NULL,
    actor_key_id uuid NOT NULL,
    live boolean NOT NULL,
    return_origin text NOT NULL,
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, state_sha256)
  );

  ALTER TABLE ONLY base.cm__stripe_connect_states ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__stripe_connect_states FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__stripe_connect_states'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__stripe_connect_states
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__stripe_connect_states FROM PUBLIC;
  IF new_states THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__stripe_connect_states'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__stripe_connect_states FROM %I', grantee);
    END LOOP;
  END IF;

  CREATE OR REPLACE FUNCTION base.cm_preorg_stripe_connect_account(p_merchant_ref text, p_live boolean)
  RETURNS TABLE (org_id uuid, account_id uuid, merchant_account_id uuid, auth_mode text, retired_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, base, pg_temp AS $fn$
  BEGIN
    PERFORM base.cm_require_all_rows('base.cm__payment_accounts');
    PERFORM base.cm_require_all_rows('base.cm__payment_merchant_accounts');
    RETURN QUERY
      SELECT a.org_id, a.id, m.id, a.auth_mode, a.retired_at
      FROM base.cm__payment_accounts a
      JOIN base.cm__payment_merchant_accounts m
        ON m.org_id = a.org_id AND m.payment_provider = 'stripe'
       AND m.provider_account_id = a.id AND m.external_ref = p_merchant_ref
      WHERE a.payment_provider = 'stripe' AND a.live = p_live AND a.merchant_ref = p_merchant_ref;
  END
  $fn$;

  REVOKE ALL ON FUNCTION base.cm_preorg_stripe_connect_account(text, boolean) FROM PUBLIC;
  IF new_lookup THEN
    FOR grantee IN
      SELECT r.rolname FROM pg_catalog.pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE p.oid = 'base.cm_preorg_stripe_connect_account(text, boolean)'::regprocedure AND a.grantee <> p.proowner
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION base.cm_preorg_stripe_connect_account(text, boolean) FROM %I', grantee);
    END LOOP;
  END IF;
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__stripe_connect_states TO %I', grantee);
    EXECUTE format('GRANT EXECUTE ON FUNCTION base.cm_preorg_stripe_connect_account(text, boolean) TO %I', grantee);
  END LOOP;
END
$connect$;
