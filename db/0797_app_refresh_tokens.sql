-- migrate: no-transaction
-- An access token and its optional refresh credential share installation ownership, revocation and tenant policies.
DO $$
BEGIN
  SET LOCAL lock_timeout = '5s';
  ALTER TABLE base.cm__app_tokens
    ADD COLUMN IF NOT EXISTS refresh_token_sha256 text,
    ADD COLUMN IF NOT EXISTS refresh_expires_at timestamptz;
END $$;

-- Release the column lock before building the index. Repair only an interrupted build on retry.
SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY IF EXISTS base.cm__app_tokens_refresh_ux_invalid;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('base.cm__app_tokens_refresh_ux') AND NOT (indisvalid AND indisready)) THEN
    ALTER INDEX base.cm__app_tokens_refresh_ux RENAME TO cm__app_tokens_refresh_ux_invalid;
  END IF;
END $$;
DROP INDEX CONCURRENTLY IF EXISTS base.cm__app_tokens_refresh_ux_invalid;
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS cm__app_tokens_refresh_ux
  ON base.cm__app_tokens (org_id, installation_id) WHERE refresh_token_sha256 IS NOT NULL AND revoked_at IS NULL;
RESET lock_timeout;
