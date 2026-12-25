-- migrate: no-transaction
-- migrate: deploy=expand
-- 0900: GitHub/URL source tracking on cm__apps (`archway.app.v1`) and org-scoped app_id ownership
-- on cm__functions, cm__custom_pixels, and cm__metafield_definitions for atomic upgrades and cascade uninstall.
DO $$
BEGIN
  SET LOCAL lock_timeout = '5s';
  ALTER TABLE base.cm__apps ADD COLUMN IF NOT EXISTS source_kind text;
  ALTER TABLE base.cm__apps ADD COLUMN IF NOT EXISTS source_spec text;
  ALTER TABLE base.cm__apps ADD COLUMN IF NOT EXISTS source_repo text;
  ALTER TABLE base.cm__apps ADD COLUMN IF NOT EXISTS source_ref text;
  ALTER TABLE base.cm__apps ADD COLUMN IF NOT EXISTS source_pinned_sha text;
  ALTER TABLE base.cm__apps ADD COLUMN IF NOT EXISTS source_manifest_sha256 text;
  ALTER TABLE base.cm__apps ADD COLUMN IF NOT EXISTS source_version text;
  ALTER TABLE base.cm__apps ADD COLUMN IF NOT EXISTS source_manifest jsonb;
  ALTER TABLE base.cm__apps ADD COLUMN IF NOT EXISTS source_synced_at timestamptz;

  ALTER TABLE base.cm__functions ADD COLUMN IF NOT EXISTS app_id uuid;
  ALTER TABLE base.cm__custom_pixels ADD COLUMN IF NOT EXISTS app_id uuid;
  ALTER TABLE base.cm__metafield_definitions ADD COLUMN IF NOT EXISTS app_id uuid;
END $$;

SET lock_timeout = '5s';
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__apps'::regclass AND conname = 'cm__apps_source_kind_ck') THEN
    ALTER TABLE base.cm__apps ADD CONSTRAINT cm__apps_source_kind_ck
      CHECK (source_kind IS NULL OR source_kind IN ('github', 'url')) NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__apps'::regclass AND conname = 'cm__apps_source_pinned_sha_ck') THEN
    ALTER TABLE base.cm__apps ADD CONSTRAINT cm__apps_source_pinned_sha_ck
      CHECK (source_pinned_sha IS NULL OR source_pinned_sha ~ '^[0-9a-f]{40}$') NOT VALID;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__apps'::regclass AND conname = 'cm__apps_source_manifest_sha256_ck') THEN
    ALTER TABLE base.cm__apps ADD CONSTRAINT cm__apps_source_manifest_sha256_ck
      CHECK (source_manifest_sha256 IS NULL OR source_manifest_sha256 ~ '^[0-9a-f]{64}$') NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__apps'::regclass AND conname = 'cm__apps_source_kind_ck' AND NOT convalidated) THEN
    ALTER TABLE base.cm__apps VALIDATE CONSTRAINT cm__apps_source_kind_ck;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__apps'::regclass AND conname = 'cm__apps_source_pinned_sha_ck' AND NOT convalidated) THEN
    ALTER TABLE base.cm__apps VALIDATE CONSTRAINT cm__apps_source_pinned_sha_ck;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__apps'::regclass AND conname = 'cm__apps_source_manifest_sha256_ck' AND NOT convalidated) THEN
    ALTER TABLE base.cm__apps VALIDATE CONSTRAINT cm__apps_source_manifest_sha256_ck;
  END IF;
END $$;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['cm__functions', 'cm__custom_pixels', 'cm__metafield_definitions'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = ('base.' || tbl)::regclass AND conname = tbl || '_app_fk') THEN
      EXECUTE format('ALTER TABLE base.%I ADD CONSTRAINT %I FOREIGN KEY (org_id, app_id) REFERENCES base.cm__apps (org_id, id) ON DELETE SET NULL (app_id) NOT VALID',
        tbl, tbl || '_app_fk');
    END IF;
  END LOOP;
END $$;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['cm__functions', 'cm__custom_pixels', 'cm__metafield_definitions'] LOOP
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = ('base.' || tbl)::regclass AND conname = tbl || '_app_fk' AND NOT convalidated) THEN
      EXECUTE format('ALTER TABLE base.%I VALIDATE CONSTRAINT %I', tbl, tbl || '_app_fk');
    END IF;
  END LOOP;
END $$;

-- Repair any interrupted concurrent index build on retry.
DO $$
DECLARE
  idx text;
BEGIN
  FOREACH idx IN ARRAY ARRAY[
    'cm__apps_org_source_kind_idx',
    'cm__functions_org_app_idx',
    'cm__custom_pixels_org_app_idx',
    'cm__metafield_definitions_org_app_idx'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.' || idx) AND NOT (indisvalid AND indisready)) THEN
      EXECUTE format('ALTER INDEX base.%I RENAME TO %I', idx, idx || '_invalid');
    END IF;
  END LOOP;
END $$;

DROP INDEX CONCURRENTLY IF EXISTS base.cm__apps_org_source_kind_idx_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__functions_org_app_idx_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__custom_pixels_org_app_idx_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__metafield_definitions_org_app_idx_invalid;

CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__apps_org_source_kind_idx
  ON base.cm__apps (org_id, source_kind) WHERE source_kind IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__functions_org_app_idx
  ON base.cm__functions (org_id, app_id) WHERE app_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__custom_pixels_org_app_idx
  ON base.cm__custom_pixels (org_id, app_id) WHERE app_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__metafield_definitions_org_app_idx
  ON base.cm__metafield_definitions (org_id, app_id) WHERE app_id IS NOT NULL;

RESET lock_timeout;
