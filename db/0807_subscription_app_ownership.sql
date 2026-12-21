-- migrate: no-transaction
-- 0807: the app that owns a selling plan group, a subscription contract or a draft. Null is the shop's: no app may change it.
-- Each foreign key is org-scoped and clears only app_id when the app is deleted, so a row falls back to the shop's.
DO $$
BEGIN
  SET LOCAL lock_timeout = '5s';
  ALTER TABLE base.cm__selling_plan_groups ADD COLUMN IF NOT EXISTS app_id uuid;
  ALTER TABLE base.cm__subscription_contracts ADD COLUMN IF NOT EXISTS app_id uuid;
  ALTER TABLE base.cm__subscription_drafts ADD COLUMN IF NOT EXISTS app_id uuid;
END $$;

SET lock_timeout = '5s';
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['cm__selling_plan_groups', 'cm__subscription_contracts', 'cm__subscription_drafts'] LOOP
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
  FOREACH tbl IN ARRAY ARRAY['cm__selling_plan_groups', 'cm__subscription_contracts', 'cm__subscription_drafts'] LOOP
    IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = ('base.' || tbl)::regclass AND conname = tbl || '_app_fk' AND NOT convalidated) THEN
      EXECUTE format('ALTER TABLE base.%I VALIDATE CONSTRAINT %I', tbl, tbl || '_app_fk');
    END IF;
  END LOOP;
END $$;

-- Repair only an interrupted build on retry.
DO $$
DECLARE
  idx text;
BEGIN
  FOREACH idx IN ARRAY ARRAY['cm__selling_plan_groups_org_app_idx', 'cm__subscription_contracts_org_app_idx', 'cm__subscription_drafts_org_app_idx'] LOOP
    IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.' || idx) AND NOT (indisvalid AND indisready)) THEN
      EXECUTE format('ALTER INDEX base.%I RENAME TO %I', idx, idx || '_invalid');
    END IF;
  END LOOP;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__selling_plan_groups_org_app_idx_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__subscription_contracts_org_app_idx_invalid;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__subscription_drafts_org_app_idx_invalid;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__selling_plan_groups_org_app_idx ON base.cm__selling_plan_groups (org_id, app_id) WHERE app_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__subscription_contracts_org_app_idx ON base.cm__subscription_contracts (org_id, app_id) WHERE app_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__subscription_drafts_org_app_idx ON base.cm__subscription_drafts (org_id, app_id) WHERE app_id IS NOT NULL;
RESET lock_timeout;
