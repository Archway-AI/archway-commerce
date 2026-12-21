BEGIN;
DO $rollback$
DECLARE
  tenant_tables text[];
  name text;
BEGIN
  tenant_tables := ARRAY(
    SELECT c.relname::text
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
    WHERE n.nspname = 'base'
      AND c.relkind IN ('r', 'p')
      AND starts_with(c.relname, 'cm__')
      AND a.attname = 'org_id' AND a.atttypid = 'pg_catalog.uuid'::regtype
      AND a.attnum > 0 AND NOT a.attisdropped
      AND c.relname NOT IN (
        'cm__shops',             -- Shop directory for authentication, platform listing, and cron enumeration.
        'cm__schema_migrations'  -- Global migration ledger.
      )
      -- Activation leaves the cron rotation tables alone, so rollback takes no lock on them (a running cron would abort rollback with 55P03),
      -- unless an earlier activation text (e8c0c0c4) put row-level security or its policy on them: then rollback releases them too.
      AND (c.relname NOT IN ('cm__reconcile_schedule', 'cm__shop_cron_schedule')
        OR c.relrowsecurity OR c.relforcerowsecurity
        OR EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_org'))
    ORDER BY c.relname
  );

  FOREACH name IN ARRAY tenant_tables LOOP
    EXECUTE format('LOCK TABLE ONLY base.%I IN ACCESS EXCLUSIVE MODE NOWAIT', name);
  END LOOP;

  FOREACH name IN ARRAY tenant_tables LOOP
    EXECUTE format('DROP POLICY IF EXISTS tenant_org ON base.%I', name);
    EXECUTE format('ALTER TABLE ONLY base.%I NO FORCE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE ONLY base.%I DISABLE ROW LEVEL SECURITY', name);
  END LOOP;

  -- The platform app catalogue's policies (tenant_rls.sql, db/0846) go with the tenant policies.
  IF to_regclass('base.cm__platform_apps') IS NOT NULL THEN
    LOCK TABLE ONLY base.cm__platform_apps IN ACCESS EXCLUSIVE MODE NOWAIT;
    DROP POLICY IF EXISTS platform_apps_read ON base.cm__platform_apps;
    DROP POLICY IF EXISTS platform_apps_write ON base.cm__platform_apps;
    DROP POLICY IF EXISTS platform_apps_update ON base.cm__platform_apps;
    ALTER TABLE ONLY base.cm__platform_apps NO FORCE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__platform_apps DISABLE ROW LEVEL SECURITY;
  END IF;
END;
$rollback$;

GRANT EXECUTE ON FUNCTION
  base.cm_preorg_domain(text),
  base.cm_preorg_storefront_token(text, text),
  base.cm_preorg_storefront_token_catalog(text, text),
  base.cm_preorg_gov_key_org(text),
  base.cm_preorg_app_client_org(text),
  base.cm_preorg_app_token_org(text),
  base.cm_preorg_customer_client_org(text),
  base.cm_preorg_customer_token_org(text),
  base.cm_preorg_cart_orgs(text, text, uuid),
  base.cm_preorg_checkout_session_orgs(text, uuid),
  base.cm_preorg_checkout_handle_orgs(text, uuid),
  base.cm_reconcile_shop_order(),
  base.cm_gov_outcome_claim(uuid, timestamptz, timestamptz, bigint, uuid),
  base.cm_ops_health(uuid, timestamptz, integer, integer, integer)
TO PUBLIC;
-- The Console binding lookup (db/0849) and the domain owner lookup (from db/0856) are not PUBLIC before activation: rollback keeps them refused
-- to PUBLIC and leaves the serving roles' own EXECUTE grants alone.
DO $console$
BEGIN
  IF to_regprocedure('base.cm_preorg_console_binding(text, text)') IS NOT NULL THEN
    REVOKE EXECUTE ON FUNCTION base.cm_preorg_console_binding(text, text) FROM PUBLIC;
  END IF;
  REVOKE EXECUTE ON FUNCTION base.cm_preorg_domain_owner(text) FROM PUBLIC;
END;
$console$;
COMMIT;
