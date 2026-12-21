BEGIN;
SET LOCAL lock_timeout = '5s';

-- Sites activated at 0721 predate the money ledger and tax settlement tables.
DO $rls$
DECLARE
  tables constant text[] := ARRAY[
    'cm__edit_tax_transfers',
    'cm__money_commands',
    'cm__money_flags',
    'cm__order_edit_tax_payments',
    'cm__order_money_entries'
  ];
  name text;
BEGIN
  IF (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'base.cm__products'::regclass) THEN
    -- Match activation's lock order and fail immediately if a writer holds any table.
    FOREACH name IN ARRAY tables LOOP
      EXECUTE format('LOCK TABLE ONLY base.%I IN ACCESS EXCLUSIVE MODE NOWAIT', name);
    END LOOP;

    FOREACH name IN ARRAY tables LOOP
      EXECUTE format('ALTER TABLE ONLY base.%I ENABLE ROW LEVEL SECURITY', name);
      EXECUTE format('ALTER TABLE ONLY base.%I FORCE ROW LEVEL SECURITY', name);
      IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policy
        WHERE polrelid = format('base.%I', name)::regclass AND polname = 'tenant_org'
      ) THEN
        EXECUTE format($policy$
          CREATE POLICY tenant_org ON base.%I
            USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
            WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        $policy$, name);
      END IF;
    END LOOP;
  END IF;
END
$rls$;

COMMIT;
