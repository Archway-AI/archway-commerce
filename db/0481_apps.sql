-- 0481 (lane APPS; the branch named it 0460, MQ7A renumbered it): Shopify-compatible apps. An app is made in the shop (cm__apps), installed once at a time (cm__app_installations), and calls the
-- Admin GraphQL API with an access token (cm__app_tokens, only the sha256 is stored). OAuth's one-time authorization codes are cm__app_auth_codes.
-- Applied once, after 0173; never edit it after it is applied. Additive: code that does not know these tables or columns neither reads nor writes
-- them. Deploy order: run this file, then deploy.
--
--   * cm__apps                a custom app (made by an owner in the admin, installed straight away) or an oauth app (a developer's app that a merchant
--                             installs through /admin/oauth/authorize). Its client secret is not stored: it is derived from the server's webhook key,
--                             the app's id and `secret_version`, as webhook signing secrets are (src/apps/secrets.ts); rotating bumps the version.
--   * cm__app_installations   one live row per app (`uninstalled_at` is null); the scopes the merchant granted; who installed it.
--   * cm__app_tokens          offline tokens (no user, no expiry) and online tokens (one signed-in user, they expire).
--   * cm__app_auth_codes      an authorization code, single use, ten minutes.
--   * cm__webhook_subscriptions.installation_id   the installation that made a subscription; an uninstall ends its subscriptions.
--   * cm__webhook_subscriptions.retire_after_delivery   an uninstalled app's app/uninstalled subscription, kept until that one delivery has ended.
--   * cm__outbox.audience_installation_id   when set, only the subscriptions of that installation receive the row (app/uninstalled).
-- Replay-safe: every statement below is guarded, so running the file again on a migrated database changes nothing (src/db/schema.test.ts replays every file). The
-- content hash therefore differs from the one first applied; both are pinned in scripts/lib/migration-replay-revisions.ts.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__apps (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('custom', 'oauth')),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  handle text NOT NULL,
  client_id text NOT NULL UNIQUE,
  secret_version integer NOT NULL DEFAULT 1,
  -- The scopes the app asks for (Admin API and Storefront API handles), and the addresses OAuth may send the merchant back to.
  requested_scopes text[] NOT NULL DEFAULT '{}',
  redirect_urls text[] NOT NULL DEFAULT '{}',
  app_url text,
  developer_name text,
  created_by text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  UNIQUE (org_id, handle),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

CREATE TABLE IF NOT EXISTS base.cm__app_installations (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  app_id uuid NOT NULL,
  granted_scopes text[] NOT NULL DEFAULT '{}',
  installed_by text NOT NULL,
  installed_by_key uuid,
  installed_at timestamptz NOT NULL DEFAULT now(),
  uninstalled_at timestamptz,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  FOREIGN KEY (org_id, app_id) REFERENCES base.cm__apps (org_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS cm__app_installations_live_ux ON base.cm__app_installations (org_id, app_id) WHERE uninstalled_at IS NULL;

CREATE TABLE IF NOT EXISTS base.cm__app_tokens (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  installation_id uuid NOT NULL,
  token_sha256 text NOT NULL UNIQUE,
  kind text NOT NULL CHECK (kind IN ('offline', 'online')),
  label text,
  -- An online token carries the person who signed in (their key's id) and what Shopify calls associated_user.
  user_key_id uuid,
  associated_user jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, installation_id) REFERENCES base.cm__app_installations (org_id, id),
  CHECK ((kind = 'online') = (user_key_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS cm__app_tokens_installation_ix ON base.cm__app_tokens (org_id, installation_id);

CREATE TABLE IF NOT EXISTS base.cm__app_auth_codes (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  code_sha256 text NOT NULL,
  app_id uuid NOT NULL,
  scopes text[] NOT NULL,
  redirect_uri text NOT NULL,
  per_user boolean NOT NULL DEFAULT false,
  user_key_id uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, code_sha256),
  FOREIGN KEY (org_id, app_id) REFERENCES base.cm__apps (org_id, id)
);

ALTER TABLE base.cm__webhook_subscriptions
  ADD COLUMN IF NOT EXISTS installation_id uuid,
  ADD COLUMN IF NOT EXISTS retire_after_delivery boolean NOT NULL DEFAULT false;
-- The foreign key was unnamed, so Postgres named it <table>_<columns>_fkey; the name is spelled out so a replay can find it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'base.cm__webhook_subscriptions'::regclass AND conname = 'cm__webhook_subscriptions_org_id_installation_id_fkey') THEN
    ALTER TABLE base.cm__webhook_subscriptions
      ADD CONSTRAINT cm__webhook_subscriptions_org_id_installation_id_fkey FOREIGN KEY (org_id, installation_id) REFERENCES base.cm__app_installations (org_id, id);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS cm__webhook_subscriptions_installation_ix ON base.cm__webhook_subscriptions (org_id, installation_id) WHERE installation_id IS NOT NULL;

ALTER TABLE base.cm__outbox ADD COLUMN IF NOT EXISTS audience_installation_id uuid;

COMMIT;
