-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

-- Ordinary functions keep their shop-wide handles. Two app deployments can use the
-- same transform handle. A registration must reference the same app on both sides.
DO $repair$
DECLARE idx text;
BEGIN
  FOREACH idx IN ARRAY ARRAY['cm__functions_shop_handle_ux', 'cm__functions_app_handle_ux',
      'cm__functions_owner_ux', 'cm__app_installations_owner_ux'] LOOP
    IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.' || idx) AND NOT (indisvalid AND indisready)) THEN
      EXECUTE format('ALTER INDEX base.%I RENAME TO %I', idx, idx || '_invalid');
    END IF;
  END LOOP;
END
$repair$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__functions_shop_handle_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__functions_app_handle_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__functions_owner_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__app_installations_owner_ux_invalid;

CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__functions_shop_handle_ux
  ON base.cm__functions (org_id, handle) WHERE target <> 'cart.transform.run';
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__functions_app_handle_ux
  ON base.cm__functions (org_id, app_id, handle) WHERE app_id IS NOT NULL;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__functions_owner_ux
  ON base.cm__functions (org_id, app_id, id);
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__app_installations_owner_ux
  ON base.cm__app_installations (org_id, app_id, id);

DO $target$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__functions'::regclass
    AND conname = 'cm__functions_target_ck' AND pg_get_constraintdef(oid) LIKE '%cart.transform.run%') THEN
    ALTER TABLE base.cm__functions DROP CONSTRAINT IF EXISTS cm__functions_target_ck,
      ADD CONSTRAINT cm__functions_target_ck CHECK (
        (target = 'cart.lines.discounts.generate.run' AND api_type = 'discounts'
          AND cardinality(discount_classes) > 0 AND discount_classes <@ ARRAY['PRODUCT', 'ORDER']::text[])
        OR (target = 'cart.delivery-options.discounts.generate.run' AND api_type = 'discounts'
          AND discount_classes = ARRAY['SHIPPING']::text[])
        OR (target = 'purchase.delivery-customization.run' AND api_type = 'delivery_customization'
          AND cardinality(discount_classes) = 0)
        OR (target = 'purchase.payment-customization.run' AND api_type = 'payment_customization'
          AND cardinality(discount_classes) = 0)
        OR (target = 'cart.transform.run' AND api_type = 'cart_transform'
          AND cardinality(discount_classes) = 0 AND app_id IS NOT NULL)
      ) NOT VALID;
  END IF;
END
$target$;
ALTER TABLE base.cm__functions VALIDATE CONSTRAINT cm__functions_target_ck;
ALTER TABLE base.cm__functions DROP CONSTRAINT IF EXISTS cm__functions_org_id_handle_key;

DO $registrations$
DECLARE grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__cart_transforms (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    app_id uuid NOT NULL,
    installation_id uuid NOT NULL,
    function_id uuid NOT NULL,
    block_on_failure boolean NOT NULL DEFAULT false,
    metafields jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(metafields) = 'array'),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, installation_id),
    UNIQUE (org_id, function_id),
    CHECK (id <> function_id),
    FOREIGN KEY (org_id, app_id, installation_id)
      REFERENCES base.cm__app_installations (org_id, app_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, app_id, function_id)
      REFERENCES base.cm__functions (org_id, app_id, id) ON DELETE CASCADE
  );
  ALTER TABLE ONLY base.cm__cart_transforms ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__cart_transforms FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'base.cm__cart_transforms'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__cart_transforms
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;
  REVOKE ALL ON TABLE base.cm__cart_transforms FROM PUBLIC;
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__functions'::regclass AND a.privilege_type = 'SELECT' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT ON TABLE base.cm__cart_transforms TO %I', grantee);
    IF has_table_privilege(grantee, 'base.cm__functions', 'INSERT') THEN
      EXECUTE format('GRANT INSERT, DELETE ON TABLE base.cm__cart_transforms TO %I', grantee);
    END IF;
  END LOOP;
END
$registrations$;
RESET lock_timeout;
