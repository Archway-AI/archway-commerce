-- migrate: no-transaction
-- migrate: deploy=expand
SET lock_timeout = '5s';

-- An app delivery module can only run through separately activated registrations.
ALTER TABLE base.cm__functions ADD COLUMN IF NOT EXISTS delivery_installation_id uuid;
ALTER TABLE base.cm__function_runs ADD COLUMN IF NOT EXISTS delivery_customization_id uuid;

DO $repair$
DECLARE idx text;
BEGIN
  -- Keep the original name on the replacement index so replaying 0933, 0934 and 0936 is a no-op.
  -- Retain the stricter unique index until the replacement is valid.
  IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.cm__functions_shop_handle_ux')
      AND pg_get_expr(indpred, indrelid) NOT LIKE '%delivery_installation_id%') THEN
    ALTER INDEX base.cm__functions_shop_handle_ux RENAME TO cm__functions_pre_delivery_handle_ux;
  END IF;
  FOREACH idx IN ARRAY ARRAY['cm__functions_shop_handle_ux', 'cm__functions_delivery_owner_ux', 'cm__delivery_error_history_ix',
      'cm__delivery_customizations_active_ix', 'cm__delivery_customizations_owner_ix'] LOOP
    IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.' || idx) AND NOT (indisvalid AND indisready)) THEN
      EXECUTE format('ALTER INDEX base.%I RENAME TO %I', idx, idx || '_invalid');
    END IF;
  END LOOP;
END
$repair$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__functions_shop_handle_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__functions_delivery_owner_ux_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__delivery_error_history_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__delivery_customizations_active_ix_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__delivery_customizations_owner_ix_invalid;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__functions_shop_handle_ux
  ON base.cm__functions (org_id, handle) WHERE target <> 'cart.transform.run' AND payment_installation_id IS NULL AND validation_installation_id IS NULL AND delivery_installation_id IS NULL;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__functions_delivery_owner_ux
  ON base.cm__functions (org_id, app_id, delivery_installation_id, id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__delivery_error_history_ix
  ON base.cm__function_runs (org_id, delivery_customization_id, created_at DESC, id DESC)
  WHERE delivery_customization_id IS NOT NULL AND status = 'failure';
DROP INDEX CONCURRENTLY IF EXISTS base.cm__functions_pre_delivery_handle_ux;

DO $deployment$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__functions'::regclass
      AND conname = 'cm__functions_delivery_installation_fk') THEN
    ALTER TABLE base.cm__functions ADD CONSTRAINT cm__functions_delivery_installation_fk
      FOREIGN KEY (org_id, app_id, delivery_installation_id)
      REFERENCES base.cm__app_installations (org_id, app_id, id) ON DELETE CASCADE NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__functions'::regclass
      AND conname = 'cm__functions_target_ck' AND pg_get_constraintdef(oid) LIKE '%cart.delivery-options.transform.run%') THEN
    ALTER TABLE base.cm__functions DROP CONSTRAINT IF EXISTS cm__functions_target_ck,
      ADD CONSTRAINT cm__functions_target_ck CHECK (
        (payment_installation_id IS NULL AND validation_installation_id IS NULL AND delivery_installation_id IS NULL AND (
          (target = 'cart.lines.discounts.generate.run' AND api_type = 'discounts'
            AND cardinality(discount_classes) > 0 AND discount_classes <@ ARRAY['PRODUCT', 'ORDER']::text[])
          OR (target = 'cart.delivery-options.discounts.generate.run' AND api_type = 'discounts'
            AND discount_classes = ARRAY['SHIPPING']::text[])
          OR (target = 'purchase.delivery-customization.run' AND api_type = 'delivery_customization'
            AND cardinality(discount_classes) = 0)
          OR (target = 'purchase.payment-customization.run' AND api_type = 'payment_customization'
            AND cardinality(discount_classes) = 0)
          OR (target = 'cart.transform.run' AND api_type = 'cart_transform'
            AND cardinality(discount_classes) = 0 AND app_id IS NOT NULL)))
        OR (target = 'cart.payment-methods.transform.run' AND api_type = 'payment_customization'
          AND cardinality(discount_classes) = 0 AND app_id IS NOT NULL
          AND payment_installation_id IS NOT NULL AND validation_installation_id IS NULL AND delivery_installation_id IS NULL AND NOT enabled)
        OR (target = 'cart.validations.generate.run' AND api_type = 'validation'
          AND cardinality(discount_classes) = 0 AND app_id IS NOT NULL
          AND payment_installation_id IS NULL AND validation_installation_id IS NOT NULL AND delivery_installation_id IS NULL AND NOT enabled)
        OR (target = 'cart.delivery-options.transform.run' AND api_type = 'delivery_customization'
          AND cardinality(discount_classes) = 0 AND app_id IS NOT NULL
          AND payment_installation_id IS NULL AND validation_installation_id IS NULL
          AND delivery_installation_id IS NOT NULL AND NOT enabled)
      ) NOT VALID;
  END IF;
END
$deployment$;
ALTER TABLE base.cm__functions VALIDATE CONSTRAINT cm__functions_delivery_installation_fk;
ALTER TABLE base.cm__functions VALIDATE CONSTRAINT cm__functions_target_ck;

DO $deliveries$
DECLARE grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__delivery_customizations (
    org_id uuid NOT NULL,
    id uuid NOT NULL,
    app_id uuid NOT NULL,
    installation_id uuid NOT NULL,
    function_id uuid NOT NULL,
    title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 255),
    enabled boolean NOT NULL DEFAULT false,
    metafields jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(metafields) = 'array'),
    version integer NOT NULL DEFAULT 1 CHECK (version > 0),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    PRIMARY KEY (org_id, id),
    UNIQUE (org_id, function_id, id),
    CHECK (id <> function_id AND (deleted_at IS NULL OR NOT enabled)),
    FOREIGN KEY (org_id, app_id, installation_id, function_id)
      REFERENCES base.cm__functions (org_id, app_id, delivery_installation_id, id) ON DELETE CASCADE
  );
  ALTER TABLE ONLY base.cm__delivery_customizations ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__delivery_customizations FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'base.cm__delivery_customizations'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__delivery_customizations
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;
  REVOKE ALL ON TABLE base.cm__delivery_customizations FROM PUBLIC;
  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__functions'::regclass AND a.privilege_type = 'SELECT' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT ON TABLE base.cm__delivery_customizations TO %I', grantee);
    IF has_table_privilege(grantee, 'base.cm__functions', 'INSERT') THEN
      EXECUTE format('GRANT INSERT, UPDATE ON TABLE base.cm__delivery_customizations TO %I', grantee);
    END IF;
  END LOOP;
END
$deliveries$;

-- Cart pricing reads at most 25 active rows, regardless of inactive rules and retained history.
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__delivery_customizations_active_ix
  ON base.cm__delivery_customizations (org_id, created_at, id) WHERE enabled AND deleted_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__delivery_customizations_owner_ix
  ON base.cm__delivery_customizations (org_id, installation_id, created_at, id) WHERE deleted_at IS NULL;

-- A deleted delivery customization keeps its ID for the existing run log retention period.
DO $history$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__function_runs'::regclass
      AND conname = 'cm__function_runs_delivery_customization_fk') THEN
    ALTER TABLE base.cm__function_runs ADD CONSTRAINT cm__function_runs_delivery_customization_fk
      FOREIGN KEY (org_id, function_id, delivery_customization_id)
      REFERENCES base.cm__delivery_customizations (org_id, function_id, id) ON DELETE CASCADE NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__function_runs'::regclass
      AND conname = 'cm__function_runs_delivery_target_ck') THEN
    ALTER TABLE base.cm__function_runs ADD CONSTRAINT cm__function_runs_delivery_target_ck CHECK (
      (target = 'cart.delivery-options.transform.run' AND delivery_customization_id IS NOT NULL AND payment_customization_id IS NULL AND validation_id IS NULL)
      OR (target <> 'cart.delivery-options.transform.run' AND delivery_customization_id IS NULL)
    ) NOT VALID;
  END IF;
END
$history$;
ALTER TABLE base.cm__function_runs VALIDATE CONSTRAINT cm__function_runs_delivery_target_ck;
ALTER TABLE base.cm__function_runs VALIDATE CONSTRAINT cm__function_runs_delivery_customization_fk;
RESET lock_timeout;
