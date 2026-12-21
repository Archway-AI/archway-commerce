-- migrate: no-transaction
-- REDIRECTS3: the redirect loop check (src/content/redirects.ts, checkStoredChain) reads a shop's redirects whose stored path is not spelled the way
-- the check compares it: a % escape, a dot segment, a backslash, a non-ASCII or control byte, surrounding whitespace, or a trailing ?. It ran as a
-- sequential scan of every redirect in the shop, under the shop row lock, on each create or edit with a local target. This partial index holds only
-- those rows, so the read costs what the shop has of them. Its predicate must stay identical to the query's, or the planner cannot use it.
-- CREATE INDEX CONCURRENTLY cannot run in a transaction, so the runner applies this file a statement at a time (src/db/migration-sql.ts). A build that
-- stopped part way leaves an INVALID index that IF NOT EXISTS would keep for good, so it is dropped first, as 0620 does.
SET lock_timeout = '5s';
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_index i JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'base' AND c.relname = 'cm__url_redirects_spelling_ix' AND (NOT i.indisvalid OR NOT i.indisready)) THEN
    DROP INDEX base.cm__url_redirects_spelling_ix;
  END IF;
END $$;
RESET lock_timeout;
CREATE INDEX CONCURRENTLY IF NOT EXISTS cm__url_redirects_spelling_ix ON base.cm__url_redirects (org_id)
  WHERE (position('%' in path) > 0 or position('/.' in path) > 0 or position('\' in path) > 0 or path ~ '[^ -~]' or path <> btrim(path) or right(path, 1) = '?');
