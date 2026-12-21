-- 0008: customer accounts (sprint A3). Applied after 0007. Additive: code that does not know these
-- columns and tables neither reads nor writes them. Deploy order: run this file, then deploy. The application computes the hashes.
--
-- A guest is already a customer keyed by email (cm__customers, one row per org and email, and every order points at it). Signing in
-- with a code sent to that address proves the email, so `email_verified_at` is the only thing that "links" the guest's orders to the
-- account: there is never a second identity row.
BEGIN;
DO $migration$
BEGIN
  IF to_regclass('base.cm__customer_consents') IS NOT NULL THEN
    RETURN;
  END IF;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__customers
  ADD COLUMN IF NOT EXISTS email_verified_at timestamptz,
  -- The latest marketing consent decision, kept on the customer for reads; the full history is cm__customer_consents.
  ADD COLUMN IF NOT EXISTS marketing_consent_source text,
  ADD COLUMN IF NOT EXISTS marketing_consent_at timestamptz,
  -- Set by a privacy redaction: the row stays (orders point at it) but holds no personal data.
  ADD COLUMN IF NOT EXISTS redacted_at timestamptz;

-- Saved addresses ------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS base.cm__customer_addresses (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  legacy_id bigint NOT NULL,
  customer_id uuid NOT NULL,
  first_name text,
  last_name text,
  company text,
  address1 text NOT NULL,
  address2 text,
  city text,
  zone_code text,
  country_code char(2) NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
  zip text,
  phone text,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  version integer NOT NULL DEFAULT 1,
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, legacy_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__customer_addresses_customer_ix ON base.cm__customer_addresses (org_id, customer_id, created_at);
-- At most one default address per customer.
CREATE UNIQUE INDEX IF NOT EXISTS cm__customer_addresses_default_ux ON base.cm__customer_addresses (org_id, customer_id) WHERE is_default;

-- Marketing consent history. Append-only: a change of mind is a new row, never an edit.
CREATE TABLE IF NOT EXISTS base.cm__customer_consents (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  customer_id uuid NOT NULL,
  channel text NOT NULL CHECK (channel IN ('email')),
  state text NOT NULL CHECK (state IN ('subscribed', 'unsubscribed')),
  -- Where the decision was taken, for example `account`, `checkout`, `admin` or `import`.
  source text NOT NULL CHECK (source <> ''),
  consented_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__customer_consents_customer_ix ON base.cm__customer_consents (org_id, customer_id, consented_at);
CREATE TRIGGER cm__customer_consents_immutable BEFORE UPDATE ON base.cm__customer_consents
  FOR EACH ROW EXECUTE FUNCTION base.refuse_column_change('org_id','id','customer_id','channel','state','source','consented_at');

-- Sign-in --------------------------------------------------------------------------------
-- A registered OAuth client of the Customer Account API: one per storefront. The shop id in the URLs is cosmetic; the org
-- always comes from the client id, an authorization code or a token. `client_secret_sha256` is null for a public client.
CREATE TABLE IF NOT EXISTS base.cm__customer_account_clients (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  client_id text NOT NULL,
  client_secret_sha256 text,
  -- Exact redirect URIs, as a JSON array of strings. A logout may return only to the origin of one of them.
  redirect_uris jsonb NOT NULL CHECK (jsonb_typeof(redirect_uris) = 'array'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (client_id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id)
);

-- One-time sign-in codes sent by email. Only the hash is stored; a code works once, before `expires_at`, and after at most 5 wrong tries.
CREATE TABLE IF NOT EXISTS base.cm__login_codes (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  email text NOT NULL CHECK (email = lower(email)),
  code_sha256 text NOT NULL,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__login_codes_email_ix ON base.cm__login_codes (org_id, email, created_at DESC);

-- OAuth authorization codes: the step between a verified sign-in and the token exchange. Single use, short lived, hashed.
CREATE TABLE IF NOT EXISTS base.cm__auth_codes (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  code_sha256 text NOT NULL,
  client_id text NOT NULL,
  customer_id uuid NOT NULL,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  nonce text,
  scope text NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (code_sha256),
  FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id)
);

-- Access and refresh tokens, hashed. A refresh rotates the pair: the old row is revoked and a new row joins the same session.
CREATE TABLE IF NOT EXISTS base.cm__customer_tokens (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  session_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  client_id text NOT NULL,
  access_sha256 text NOT NULL,
  refresh_sha256 text NOT NULL,
  access_expires_at timestamptz NOT NULL,
  refresh_expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (access_sha256),
  UNIQUE (refresh_sha256),
  FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__customer_tokens_session_ix ON base.cm__customer_tokens (org_id, session_id);

-- Privacy requests (`customers/data_request`, `customers/redact`): the record that one was made, by whom, and when it finished.
CREATE TABLE IF NOT EXISTS base.cm__privacy_requests (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  customer_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('data_request', 'redact')),
  requested_by text NOT NULL CHECK (requested_by <> ''),
  reason text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, customer_id) REFERENCES base.cm__customers (org_id, id)
);
CREATE INDEX IF NOT EXISTS cm__privacy_requests_customer_ix ON base.cm__privacy_requests (org_id, customer_id, requested_at);
END
$migration$;
COMMIT;
