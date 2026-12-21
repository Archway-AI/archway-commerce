BEGIN;
DO $migration$
BEGIN
  IF to_regclass('base.cm__shop_secret_proposals') IS NOT NULL THEN
    RETURN;
  END IF;

ALTER TABLE base.cm__shops
  ADD COLUMN disabled_at timestamptz,
  ADD COLUMN handle text UNIQUE CHECK (handle ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  ADD COLUMN private_storefront_token_sha256 text UNIQUE,
  ADD COLUMN legacy_stripe_webhook boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX cm__shops_one_legacy_webhook ON base.cm__shops(legacy_stripe_webhook) WHERE legacy_stripe_webhook;
UPDATE base.cm__shops SET legacy_stripe_webhook = true WHERE (SELECT count(*) FROM base.cm__shops) = 1;

CREATE TABLE base.cm__domains (
  host text PRIMARY KEY CHECK (host = lower(host)),
  org_id uuid NOT NULL REFERENCES base.cm__shops(org_id),
  verified boolean NOT NULL DEFAULT false
);
CREATE TABLE base.cm__shop_settings (
  org_id uuid PRIMARY KEY REFERENCES base.cm__shops(org_id),
  settings jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings) = 'object')
);
INSERT INTO base.cm__shop_settings(org_id) SELECT org_id FROM base.cm__shops;

CREATE TABLE base.cm__shop_secrets (
  org_id uuid NOT NULL REFERENCES base.cm__shops(org_id),
  name text NOT NULL,
  key_id text NOT NULL,
  ciphertext text NOT NULL,
  PRIMARY KEY (org_id, name)
);
-- The ledger holds an opaque reference while a proposed change waits for approval.
CREATE TABLE base.cm__shop_secret_proposals (
  org_id uuid NOT NULL REFERENCES base.cm__shops(org_id),
  ref text NOT NULL,
  name text NOT NULL,
  key_id text NOT NULL,
  ciphertext text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, ref)
);
-- Platform actions require a ledger scope before the new shop or its org exists.
-- This org has no shop, storefront tokens, customer data or shop staff keys.
INSERT INTO base.orgs(id, name) VALUES ('00000000-0000-8000-8000-000000000001', 'Commerce platform');
END
$migration$;
COMMIT;
