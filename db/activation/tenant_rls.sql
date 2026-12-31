-- Run after the core and loyalty migrations.
BEGIN;
DO $activation$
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
        'cm__schema_migrations', -- Global migration ledger.
        'cm__reconcile_schedule', -- Cross-shop cron rotation: the dispatcher reads and writes it with no org bound.
        'cm__shop_cron_schedule'  -- Cross-shop cron rotation: the dispatcher reads and writes it with no org bound.
      )
    ORDER BY c.relname
  );

  FOREACH name IN ARRAY ARRAY['cm__mod_loyalty_balances', 'cm__mod_loyalty_earned_orders'] LOOP
    IF NOT (name = ANY(tenant_tables)) THEN
      RAISE EXCEPTION 'Required loyalty table base.% is missing or has no org_id uuid column', name;
    END IF;
  END LOOP;

  -- Ensure the PostgreSQL 18 InitPlan RLS helper exists even when activating a pre-0944 fixture.
  IF to_regprocedure('base.archway_org_id()') IS NULL THEN
    CREATE FUNCTION base.archway_org_id()
    RETURNS uuid
    LANGUAGE sql
    STABLE
    SECURITY INVOKER
    PARALLEL RESTRICTED
    SET search_path = pg_catalog
    AS $fn$
      SELECT nullif(pg_catalog.current_setting('app.org_id', true), '')::uuid;
    $fn$;
    GRANT EXECUTE ON FUNCTION base.archway_org_id() TO PUBLIC;
  END IF;

  FOREACH name IN ARRAY tenant_tables LOOP
    EXECUTE format('LOCK TABLE ONLY base.%I IN ACCESS EXCLUSIVE MODE NOWAIT', name);
  END LOOP;

  FOREACH name IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE ONLY base.%I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('ALTER TABLE ONLY base.%I FORCE ROW LEVEL SECURITY', name);
    EXECUTE format('DROP POLICY IF EXISTS tenant_org ON base.%I', name);
    EXECUTE format($policy$
      CREATE POLICY tenant_org ON base.%I
        USING (org_id = (SELECT base.archway_org_id()))
        WITH CHECK (org_id = (SELECT base.archway_org_id()))
    $policy$, name);
  END LOOP;

  -- The platform app catalogue (db/0846) has no org_id, so the loop above never selects it: every session reads it, only a session bound to the
  -- platform org inserts or updates it, and nothing deletes it.
  IF to_regclass('base.cm__platform_apps') IS NOT NULL THEN
    LOCK TABLE ONLY base.cm__platform_apps IN ACCESS EXCLUSIVE MODE NOWAIT;
    ALTER TABLE ONLY base.cm__platform_apps ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__platform_apps FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS platform_apps_read ON base.cm__platform_apps;
    DROP POLICY IF EXISTS platform_apps_write ON base.cm__platform_apps;
    DROP POLICY IF EXISTS platform_apps_update ON base.cm__platform_apps;
    CREATE POLICY platform_apps_read ON base.cm__platform_apps FOR SELECT USING (true);
    CREATE POLICY platform_apps_write ON base.cm__platform_apps FOR INSERT
      WITH CHECK ((SELECT base.archway_org_id()) = '00000000-0000-8000-8000-000000000001'::uuid);
    -- USING (true) is deliberate (db/0846): PostgreSQL applies UPDATE USING quals to SELECT ... FOR SHARE,
    -- which shop-scoped platform app installs (cm.app.install) require to lock the row while WITH CHECK still
    -- refuses any UPDATE outside the platform org with SQLSTATE 42501.
    CREATE POLICY platform_apps_update ON base.cm__platform_apps FOR UPDATE USING (true)
      WITH CHECK ((SELECT base.archway_org_id()) = '00000000-0000-8000-8000-000000000001'::uuid);
  END IF;
END;
$activation$;
COMMIT;
