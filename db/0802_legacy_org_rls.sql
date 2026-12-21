BEGIN;
SET LOCAL lock_timeout = '5s';

-- These tables could arrive after the tenant activation sweep in older installations.
DO $rls$
DECLARE
  name text;
BEGIN
  IF (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'base.cm__products'::regclass) THEN
    FOREACH name IN ARRAY ARRAY[
      'cm__customer_payment_methods',
      'cm__discount_redeem_code_bulk_creations',
      'cm__discount_redeem_codes',
      'cm__subscription_cycle_charge_attempts',
      'cm__subscription_cycle_charges',
      'cm__subscription_discounts',
      'cm__subscription_drafts'
    ] LOOP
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
