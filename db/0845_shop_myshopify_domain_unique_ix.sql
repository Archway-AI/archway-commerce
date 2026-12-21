-- migrate: no-transaction
-- 0845 (GR-21): no two shops share a permanent app-facing domain (0844). Built CONCURRENTLY, so readers and writers of cm__shops go on.
-- Each statement is safe to repeat. On replay:
--   * an index of this name on cm__shops left invalid by an interrupted build is renamed and dropped CONCURRENTLY, then built again;
--   * a valid one is kept (a replay never opens a window without the uniqueness guarantee), but only if its definition is the expected one:
--     an index of this name on another table, or over other columns or another predicate, stops the file instead of passing IF NOT EXISTS.
-- The bounded lock_timeout stays in force through the build, so neither the drop nor the build waits unbounded behind a long transaction.
SET lock_timeout = '10s';
DO $$
DECLARE
  ix regclass := to_regclass('base.cm__shops_myshopify_domain_ux');
  stale regclass := to_regclass('base.cm__shops_myshopify_domain_ux_invalid');
BEGIN
  IF stale IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = stale AND indrelid = 'base.cm__shops'::regclass AND NOT (indisvalid AND indisready)
  ) THEN
    RAISE EXCEPTION 'base.cm__shops_myshopify_domain_ux_invalid exists and is not an invalid index on base.cm__shops: inspect it before rerunning 0845';
  END IF;
  IF ix IS NULL THEN
    RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = ix AND indrelid = 'base.cm__shops'::regclass) THEN
    RAISE EXCEPTION 'base.cm__shops_myshopify_domain_ux is not an index on base.cm__shops: inspect it before rerunning 0845';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = ix AND NOT (indisvalid AND indisready)) THEN
    IF stale IS NOT NULL THEN
      RAISE EXCEPTION 'both base.cm__shops_myshopify_domain_ux and its _invalid copy are invalid: drop the _invalid copy CONCURRENTLY first';
    END IF;
    ALTER INDEX base.cm__shops_myshopify_domain_ux RENAME TO cm__shops_myshopify_domain_ux_invalid;
  ELSIF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid JOIN pg_catalog.pg_am am ON am.oid = c.relam
    WHERE i.indexrelid = ix AND i.indisunique AND am.amname = 'btree' AND i.indnatts = 1
      AND pg_catalog.pg_get_indexdef(ix, 1, true) = 'myshopify_domain'
      AND pg_catalog.pg_get_expr(i.indpred, i.indrelid) = '(myshopify_domain IS NOT NULL)'
  ) THEN
    RAISE EXCEPTION 'base.cm__shops_myshopify_domain_ux has an unexpected definition: %', pg_catalog.pg_get_indexdef(ix);
  END IF;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__shops_myshopify_domain_ux_invalid;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__shops_myshopify_domain_ux ON base.cm__shops (myshopify_domain) WHERE myshopify_domain IS NOT NULL;
RESET lock_timeout;
