-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

-- Only the account check enumerates gateways. Routed tables use composite
-- foreign keys to accounts and the provider-independent checks from 0851.
CREATE OR REPLACE FUNCTION pg_temp.cm_needs_constraint(target regclass, constraint_name text, previous text, expected text)
RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  actual text;
BEGIN
  SELECT regexp_replace(pg_get_constraintdef(oid, true), ' NOT VALID$', '')
    INTO actual FROM pg_constraint WHERE conrelid = target AND conname = constraint_name;
  IF NOT FOUND OR actual = previous THEN
    RETURN true;
  END IF;
  IF actual <> expected THEN
    RAISE EXCEPTION 'Unexpected definition for %.%: %', target, constraint_name, actual;
  END IF;
  RETURN false;
END $$;

DO $ck$
BEGIN
  IF pg_temp.cm_needs_constraint('base.cm__payment_accounts', 'cm_payment_account_provider_domain',
      $def$CHECK (payment_provider = ANY (ARRAY['stripe'::text, 'braintree'::text, 'adyen'::text, 'nmi'::text, 'authorizenet'::text]))$def$,
      $def$CHECK (payment_provider = ANY (ARRAY['stripe'::text, 'braintree'::text, 'adyen'::text, 'nmi'::text, 'authorizenet'::text, 'paypal'::text]))$def$) THEN
    ALTER TABLE base.cm__payment_accounts
      DROP CONSTRAINT IF EXISTS cm_payment_account_provider_domain,
      ADD CONSTRAINT cm_payment_account_provider_domain
        CHECK (payment_provider IN ('stripe', 'braintree', 'adyen', 'nmi', 'authorizenet', 'paypal')) NOT VALID;
  END IF;
  IF pg_temp.cm_needs_constraint('base.cm__payment_accounts', 'cm__payment_accounts_auth_mode_ck',
      $def$CHECK ((auth_mode = ANY (ARRAY['byok'::text, 'connect_standard'::text])) AND (auth_mode <> 'connect_standard'::text OR payment_provider = 'stripe'::text))$def$,
      $def$CHECK (auth_mode = 'byok'::text OR auth_mode = 'connect_standard'::text AND payment_provider = 'stripe'::text OR auth_mode = 'oauth_partner'::text AND payment_provider = 'paypal'::text)$def$) THEN
    ALTER TABLE base.cm__payment_accounts
      DROP CONSTRAINT IF EXISTS cm__payment_accounts_auth_mode_ck,
      ADD CONSTRAINT cm__payment_accounts_auth_mode_ck
        CHECK (auth_mode = 'byok'
          OR (auth_mode = 'connect_standard' AND payment_provider = 'stripe')
          OR (auth_mode = 'oauth_partner' AND payment_provider = 'paypal')) NOT VALID;
  END IF;
END
$ck$;
ALTER TABLE base.cm__payment_accounts VALIDATE CONSTRAINT cm_payment_account_provider_domain;
ALTER TABLE base.cm__payment_accounts VALIDATE CONSTRAINT cm__payment_accounts_auth_mode_ck;

DO $connect$
DECLARE
  new_states boolean := to_regclass('base.cm__paypal_connect_states') IS NULL;
  new_lookup boolean := to_regprocedure('base.cm_preorg_paypal_merchant(text, boolean)') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__paypal_connect_states (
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

  ALTER TABLE ONLY base.cm__paypal_connect_states ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__paypal_connect_states FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__paypal_connect_states'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__paypal_connect_states
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__paypal_connect_states FROM PUBLIC;
  IF new_states THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__paypal_connect_states'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__paypal_connect_states FROM %I', grantee);
    END LOOP;
  END IF;

  CREATE OR REPLACE FUNCTION base.cm_preorg_paypal_merchant(p_merchant_ref text, p_live boolean)
  RETURNS TABLE (org_id uuid, account_id uuid, merchant_account_id uuid, auth_mode text, retired_at timestamptz)
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, base, pg_temp AS $fn$
  BEGIN
    PERFORM base.cm_require_all_rows('base.cm__payment_accounts');
    PERFORM base.cm_require_all_rows('base.cm__payment_merchant_accounts');
    RETURN QUERY
      SELECT a.org_id, a.id, m.id, a.auth_mode, a.retired_at
      FROM base.cm__payment_accounts a
      JOIN base.cm__payment_merchant_accounts m
        ON m.org_id = a.org_id AND m.payment_provider = 'paypal'
       AND m.provider_account_id = a.id AND m.external_ref = p_merchant_ref
      WHERE a.payment_provider = 'paypal' AND a.live = p_live AND a.merchant_ref = p_merchant_ref;
  END
  $fn$;

  REVOKE ALL ON FUNCTION base.cm_preorg_paypal_merchant(text, boolean) FROM PUBLIC;
  IF new_lookup THEN
    FOR grantee IN
      SELECT r.rolname FROM pg_catalog.pg_proc p CROSS JOIN LATERAL aclexplode(p.proacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE p.oid = 'base.cm_preorg_paypal_merchant(text, boolean)'::regprocedure AND a.grantee <> p.proowner
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION base.cm_preorg_paypal_merchant(text, boolean) FROM %I', grantee);
    END LOOP;
  END IF;
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__paypal_connect_states TO %I', grantee);
    EXECUTE format('GRANT EXECUTE ON FUNCTION base.cm_preorg_paypal_merchant(text, boolean) TO %I', grantee);
  END LOOP;
END
$connect$;

RESET lock_timeout;
