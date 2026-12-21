-- migrate: no-transaction
-- 0831: shipping profiles, packages, and the measurements and customs facts live carrier rates need.
--   * base.cm__shipping_profiles: Shopify's DeliveryProfile. A product in no profile ships with the shop's general profile; a profile row marked
--     is_default names that general profile (at most one per shop), and zones or products pointing at it are the general profile's.
--   * base.cm__shipping_profile_products: which custom profile a product ships with. A product is in at most one (the primary key).
--   * base.cm__shipping_zones.profile_id: the profile a zone prices. Null is the general profile, so every zone that exists today keeps pricing
--     every product as before.
--   * base.cm__packages: the shop's boxes, envelopes and soft packages. The default one is what checkout packs a live-rate parcel in.
--   * Each new table is anchored to base.orgs by a plain (NO ACTION) key, as every tenant table is (db/0812, src/db/orgs-fk-scale.test.ts proves a
--     strict path to orgs). A profile's product assignments go with the profile or the product (ON DELETE CASCADE); a zone goes with its profile.
--   * base.cm__variants length_mm / width_mm / height_mm / hs_code / country_of_origin: a variant's own measurements, and its customs facts for a
--     declaration when origin and destination are in different countries (src/fulfillment/live-rates.ts).
--
-- Locks, for a database that is live while this runs. No statement shares a transaction with another, so each lock ends with its statement.
--   * CREATE TABLE and its foreign keys take SHARE ROW EXCLUSIVE on base.orgs and base.cm__products for that statement only. The indexes on the
--     new tables are built while they are empty.
--   * ADD COLUMN with no default rewrites nothing (base.cm__shipping_zones, base.cm__variants).
--   * Every CHECK and FOREIGN KEY on an existing table is added NOT VALID (no scan) and validated separately under SHARE UPDATE EXCLUSIVE, so reads
--     and writes of zones and variants go on while it scans.
--   * The zone profile index is built CONCURRENTLY.
SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__shipping_profiles (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, name)
);
CREATE UNIQUE INDEX IF NOT EXISTS cm__shipping_profiles_one_default ON base.cm__shipping_profiles (org_id) WHERE is_default = true;

CREATE TABLE IF NOT EXISTS base.cm__shipping_profile_products (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  profile_id uuid NOT NULL,
  product_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  CONSTRAINT cm__shipping_profile_products_profile_fk FOREIGN KEY (org_id, profile_id) REFERENCES base.cm__shipping_profiles (org_id, id) ON DELETE CASCADE,
  CONSTRAINT cm__shipping_profile_products_product_fk FOREIGN KEY (org_id, product_id) REFERENCES base.cm__products (org_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cm__shipping_profile_products_profile_idx ON base.cm__shipping_profile_products (org_id, profile_id);

CREATE TABLE IF NOT EXISTS base.cm__packages (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 120),
  kind text NOT NULL DEFAULT 'box' CHECK (kind IN ('box', 'envelope', 'soft_package')),
  length_mm integer NOT NULL CHECK (length_mm BETWEEN 1 AND 5000),
  width_mm integer NOT NULL CHECK (width_mm BETWEEN 1 AND 5000),
  height_mm integer NOT NULL CHECK (height_mm BETWEEN 1 AND 5000),
  empty_weight_grams integer NOT NULL DEFAULT 0 CHECK (empty_weight_grams BETWEEN 0 AND 100000),
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, name)
);
CREATE UNIQUE INDEX IF NOT EXISTS cm__packages_one_default ON base.cm__packages (org_id) WHERE is_default = true;

ALTER TABLE base.cm__shipping_zones ADD COLUMN IF NOT EXISTS profile_id uuid;
DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__shipping_zones'::regclass AND conname = 'cm__shipping_zones_profile_fk') THEN
    ALTER TABLE base.cm__shipping_zones ADD CONSTRAINT cm__shipping_zones_profile_fk
      FOREIGN KEY (org_id, profile_id) REFERENCES base.cm__shipping_profiles (org_id, id) ON DELETE CASCADE NOT VALID;
  END IF;
END
$do$;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__shipping_zones'::regclass AND conname = 'cm__shipping_zones_profile_fk' AND NOT convalidated) THEN
    ALTER TABLE base.cm__shipping_zones VALIDATE CONSTRAINT cm__shipping_zones_profile_fk;
  END IF;
END
$do$;
-- A replay after an interrupted concurrent build finds an invalid index: drop it so the build runs again.
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indexrelid = to_regclass('base.cm__shipping_zones_profile_idx') AND NOT i.indisvalid) THEN
    DROP INDEX base.cm__shipping_zones_profile_idx;
  END IF;
END
$do$;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__shipping_zones_profile_idx ON base.cm__shipping_zones (org_id, profile_id) WHERE profile_id IS NOT NULL;

ALTER TABLE base.cm__variants ADD COLUMN IF NOT EXISTS length_mm integer;
ALTER TABLE base.cm__variants ADD COLUMN IF NOT EXISTS width_mm integer;
ALTER TABLE base.cm__variants ADD COLUMN IF NOT EXISTS height_mm integer;
ALTER TABLE base.cm__variants ADD COLUMN IF NOT EXISTS hs_code text;
ALTER TABLE base.cm__variants ADD COLUMN IF NOT EXISTS country_of_origin text;

DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__variants'::regclass AND conname = 'cm__variants_length_mm_check') THEN
    ALTER TABLE base.cm__variants ADD CONSTRAINT cm__variants_length_mm_check CHECK (length_mm IS NULL OR length_mm BETWEEN 1 AND 5000) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__variants'::regclass AND conname = 'cm__variants_width_mm_check') THEN
    ALTER TABLE base.cm__variants ADD CONSTRAINT cm__variants_width_mm_check CHECK (width_mm IS NULL OR width_mm BETWEEN 1 AND 5000) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__variants'::regclass AND conname = 'cm__variants_height_mm_check') THEN
    ALTER TABLE base.cm__variants ADD CONSTRAINT cm__variants_height_mm_check CHECK (height_mm IS NULL OR height_mm BETWEEN 1 AND 5000) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__variants'::regclass AND conname = 'cm__variants_hs_code_check') THEN
    ALTER TABLE base.cm__variants ADD CONSTRAINT cm__variants_hs_code_check CHECK (hs_code IS NULL OR hs_code ~ '^[0-9]{4,12}(\.[0-9]{1,4})*$') NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__variants'::regclass AND conname = 'cm__variants_country_of_origin_check') THEN
    ALTER TABLE base.cm__variants ADD CONSTRAINT cm__variants_country_of_origin_check CHECK (country_of_origin IS NULL OR country_of_origin ~ '^[A-Z]{2}$') NOT VALID;
  END IF;
END
$do$;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__variants'::regclass AND conname = 'cm__variants_length_mm_check' AND NOT convalidated) THEN
    ALTER TABLE base.cm__variants VALIDATE CONSTRAINT cm__variants_length_mm_check;
  END IF;
END
$do$;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__variants'::regclass AND conname = 'cm__variants_width_mm_check' AND NOT convalidated) THEN
    ALTER TABLE base.cm__variants VALIDATE CONSTRAINT cm__variants_width_mm_check;
  END IF;
END
$do$;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__variants'::regclass AND conname = 'cm__variants_height_mm_check' AND NOT convalidated) THEN
    ALTER TABLE base.cm__variants VALIDATE CONSTRAINT cm__variants_height_mm_check;
  END IF;
END
$do$;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__variants'::regclass AND conname = 'cm__variants_hs_code_check' AND NOT convalidated) THEN
    ALTER TABLE base.cm__variants VALIDATE CONSTRAINT cm__variants_hs_code_check;
  END IF;
END
$do$;
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__variants'::regclass AND conname = 'cm__variants_country_of_origin_check' AND NOT convalidated) THEN
    ALTER TABLE base.cm__variants VALIDATE CONSTRAINT cm__variants_country_of_origin_check;
  END IF;
END
$do$;

-- On an existing tenant deployment, enforce the policy at once. On a fresh installation, db/activation/tenant_rls.sql activates all tenant tables
-- together. The policy is tenant_org, the one name activation and rollback (db/activation/rollback_tenant_rls.sql) manage on every tenant table.
DO $rls$
DECLARE
  name text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'base' AND c.relname = 'cm__orders' AND c.relforcerowsecurity
  ) THEN
    FOREACH name IN ARRAY ARRAY['cm__shipping_profiles', 'cm__shipping_profile_products', 'cm__packages'] LOOP
      EXECUTE format('ALTER TABLE ONLY base.%I ENABLE ROW LEVEL SECURITY', name);
      EXECUTE format('ALTER TABLE ONLY base.%I FORCE ROW LEVEL SECURITY', name);
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = format('base.%I', name)::regclass AND polname = 'tenant_org') THEN
        EXECUTE format($p$CREATE POLICY tenant_org ON base.%I
          USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
          WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$p$, name);
      END IF;
    END LOOP;
  END IF;
END;
$rls$;

RESET lock_timeout;
