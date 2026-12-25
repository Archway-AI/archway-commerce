-- migrate: no-transaction
-- migrate: deploy=expand
-- 0872: Per-market catalog exclusions, tax overrides (collection and shipping), and CUSTOMER metafield owner type.
-- Additive tables carry forced tenant RLS; owner_type constraint expansion uses NOT VALID + VALIDATE before dropping v2.
SET lock_timeout = '5s';

DO $markets_taxes_metafields$
DECLARE
  new_market_exclusions boolean := to_regclass('base.cm__market_catalog_exclusions') IS NULL;
  new_tax_overrides boolean := to_regclass('base.cm__tax_overrides') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__market_catalog_exclusions (
    org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
    market_id uuid NOT NULL,
    product_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, market_id, product_id),
    FOREIGN KEY (org_id, market_id) REFERENCES base.cm__markets (org_id, id) ON DELETE CASCADE,
    FOREIGN KEY (org_id, product_id) REFERENCES base.cm__products (org_id, id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS base.cm__tax_overrides (
    org_id uuid NOT NULL REFERENCES base.cm__shops (org_id),
    id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('collection', 'shipping')),
    country_code text NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
    region_code text CHECK (region_code IS NULL OR length(region_code) <= 64),
    collection_id uuid,
    rate_bp integer NOT NULL CHECK (rate_bp BETWEEN 0 AND 10000),
    label text NOT NULL DEFAULT '' CHECK (length(label) <= 120),
    active boolean NOT NULL DEFAULT true,
    version integer NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, collection_id) REFERENCES base.cm__collections (org_id, id) ON DELETE CASCADE,
    CHECK ((kind = 'collection' AND collection_id IS NOT NULL) OR (kind = 'shipping' AND collection_id IS NULL))
  );
  CREATE INDEX IF NOT EXISTS cm__tax_overrides_country_ix
    ON base.cm__tax_overrides (org_id, country_code, kind);

  ALTER TABLE ONLY base.cm__market_catalog_exclusions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__market_catalog_exclusions FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__market_catalog_exclusions'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__market_catalog_exclusions
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  ALTER TABLE ONLY base.cm__tax_overrides ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__tax_overrides FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__tax_overrides'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__tax_overrides
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__market_catalog_exclusions, base.cm__tax_overrides FROM PUBLIC;
  IF new_market_exclusions THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__market_catalog_exclusions'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__market_catalog_exclusions FROM %I', grantee);
    END LOOP;
  END IF;
  IF new_tax_overrides THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__tax_overrides'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__tax_overrides FROM %I', grantee);
    END LOOP;
  END IF;

  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, DELETE ON TABLE base.cm__market_catalog_exclusions TO %I', grantee);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__tax_overrides TO %I', grantee);
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__metafield_definitions'::regclass AND conname = 'cm__metafield_definitions_owner_v3') THEN
    ALTER TABLE base.cm__metafield_definitions ADD CONSTRAINT cm__metafield_definitions_owner_v3
      CHECK (owner_type IN ('PRODUCT','PRODUCTVARIANT','COLLECTION','PAGE','ARTICLE','BLOG','SHOP','LOCATION','ORDER','CUSTOMER')) NOT VALID;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__metafield_definitions'::regclass AND conname = 'cm__metafield_definitions_owner_v3' AND NOT convalidated) THEN
    ALTER TABLE base.cm__metafield_definitions VALIDATE CONSTRAINT cm__metafield_definitions_owner_v3;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__metafields'::regclass AND conname = 'cm__metafields_owner_v3') THEN
    ALTER TABLE base.cm__metafields ADD CONSTRAINT cm__metafields_owner_v3
      CHECK (owner_type IN ('PRODUCT','PRODUCTVARIANT','COLLECTION','PAGE','ARTICLE','BLOG','SHOP','LOCATION','ORDER','CUSTOMER')) NOT VALID;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__metafields'::regclass AND conname = 'cm__metafields_owner_v3' AND NOT convalidated) THEN
    ALTER TABLE base.cm__metafields VALIDATE CONSTRAINT cm__metafields_owner_v3;
  END IF;
END
$markets_taxes_metafields$;

ALTER TABLE base.cm__metafield_definitions DROP CONSTRAINT IF EXISTS cm__metafield_definitions_owner_v2;
ALTER TABLE base.cm__metafields DROP CONSTRAINT IF EXISTS cm__metafields_owner_v2;

RESET lock_timeout;
