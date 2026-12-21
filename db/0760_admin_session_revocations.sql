-- 0760: an Admin session ends on the server at sign-out (lane AUTHREVOKE1).
-- The Admin's sealed cookie holds the person's key and a random session id, which the Admin sends to the engine as x-archway-admin-session.
-- cm__admin_session_revocations: one row per signed-out session, keyed by (shop, session id). While a row exists the engine refuses that session
--   id with a 401 (src/governance/auth.ts), so a copy of the cookie stops working everywhere. principal_id is the person; actor_id is the
--   credential that signed out (the key or the shared token), which the per-actor cap counts.
-- Bounded (src/admin/admin-sessions.ts): expires_at is when the cookie would have expired anyway, at most the Admin session lifetime plus
--   5 minutes ahead (12 h 5 min). One actor holds at most 200 live rows; past that a sign-out is refused with 429. After each sign-out commits,
--   a separate short transaction deletes up to 100 of the shop's expired rows, oldest first, so every sign-out adds at most one row and
--   removes up to 100.
-- Shop-scoped: tenant row-level security as every cm__ table (db/activation/tenant_rls.sql picks it up). Where tenant RLS is already active, the
--   DO block below applies the same policy now, so the table is never readable across shops.
-- Additive: a new table; code deployed before it never reads it.
-- Deploy order: run this file, then deploy the engine, then the Admin. An Admin without an engine that has the /session routes refuses every
--   request, so roll back the Admin first, then the engine. Replay-safe.
BEGIN;
SET LOCAL lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS base.cm__admin_session_revocations (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  session_id text NOT NULL CHECK (session_id ~ '^[A-Za-z0-9_-]{16,100}$'),
  principal_id text NOT NULL,
  actor_id text NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (org_id, session_id)
);
CREATE INDEX IF NOT EXISTS cm__admin_session_revocations_expires_ix ON base.cm__admin_session_revocations (org_id, expires_at);
CREATE INDEX IF NOT EXISTS cm__admin_session_revocations_actor_ix ON base.cm__admin_session_revocations (org_id, actor_id, expires_at);
DO $rls$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'base' AND c.relname = 'cm__orders' AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ONLY base.cm__admin_session_revocations ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__admin_session_revocations FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_org ON base.cm__admin_session_revocations;
    CREATE POLICY tenant_org ON base.cm__admin_session_revocations
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;
END;
$rls$;
COMMIT;
