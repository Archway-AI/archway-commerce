-- migrate: no-transaction
-- 0847 (GR-19): a shop installs a platform app through at most one of its own app rows (0846), so a retried or concurrent install cannot make two.
-- Each statement is safe to repeat. On replay:
--   * an index of this name on cm__apps left invalid by an interrupted build is renamed and dropped CONCURRENTLY, then built again;
--   * a valid one is kept, but only if its definition is the expected one: an index of this name on another table, or over other columns or
--     another predicate, stops the file instead of passing IF NOT EXISTS.
-- The bounded lock_timeout stays in force through the build, so neither the drop nor the build waits unbounded behind a long transaction.
SET lock_timeout = '10s';
DO $$
DECLARE
  ix regclass := to_regclass('base.cm__apps_org_platform_app_ux');
  stale regclass := to_regclass('base.cm__apps_org_platform_app_ux_invalid');
BEGIN
  IF stale IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = stale AND indrelid = 'base.cm__apps'::regclass AND NOT (indisvalid AND indisready)
  ) THEN
    RAISE EXCEPTION 'base.cm__apps_org_platform_app_ux_invalid exists and is not an invalid index on base.cm__apps: inspect it before rerunning 0847';
  END IF;
  IF ix IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = ix AND indrelid = 'base.cm__apps'::regclass) THEN
    RAISE EXCEPTION 'base.cm__apps_org_platform_app_ux is not an index on base.cm__apps: inspect it before rerunning 0847';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = ix AND NOT (indisvalid AND indisready)) THEN
    IF stale IS NOT NULL THEN
      RAISE EXCEPTION 'both base.cm__apps_org_platform_app_ux and its _invalid copy are invalid: drop the _invalid copy CONCURRENTLY first';
    END IF;
    ALTER INDEX base.cm__apps_org_platform_app_ux RENAME TO cm__apps_org_platform_app_ux_invalid;
  ELSIF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid JOIN pg_catalog.pg_am am ON am.oid = c.relam
    WHERE i.indexrelid = ix AND i.indisunique AND am.amname = 'btree' AND i.indnatts = 2
      AND pg_catalog.pg_get_indexdef(ix, 1, true) = 'org_id' AND pg_catalog.pg_get_indexdef(ix, 2, true) = 'platform_app_id'
      AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) = '(platform_app_id IS NOT NULL)'
  ) THEN
    RAISE EXCEPTION 'base.cm__apps_org_platform_app_ux has an unexpected definition: %', pg_catalog.pg_get_indexdef(ix);
  END IF;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__apps_org_platform_app_ux_invalid;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__apps_org_platform_app_ux ON base.cm__apps (org_id, platform_app_id) WHERE platform_app_id IS NOT NULL;
RESET lock_timeout;
