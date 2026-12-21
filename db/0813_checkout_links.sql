-- 0813: named checkout links. A merchant's /buy/<slug> makes a cart of fixed lines (and an optional discount code) and sends the shopper to checkout.
-- uses_count is claimed atomically on each GET and given back when no cart can be made; max_uses bounds it (a creator's single-use sample link).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__checkout_links (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,79}$'),
  title text NOT NULL CHECK (length(trim(title)) > 0 AND length(title) <= 200),
  lines jsonb NOT NULL CHECK (jsonb_typeof(lines) = 'array' AND jsonb_array_length(lines) >= 1),
  discount_code text CHECK (discount_code IS NULL OR (length(trim(discount_code)) > 0 AND length(discount_code) <= 255)),
  note text CHECK (note IS NULL OR length(note) <= 5000),
  attributes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(attributes) = 'array'),
  tags text[] NOT NULL DEFAULT '{}'::text[],
  enabled boolean NOT NULL DEFAULT true,
  max_uses integer CHECK (max_uses IS NULL OR max_uses >= 1),
  uses_count integer NOT NULL DEFAULT 0 CHECK (uses_count >= 0 AND (max_uses IS NULL OR uses_count <= max_uses)),
  expires_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, slug)
);

CREATE INDEX IF NOT EXISTS cm__checkout_links_org_created_idx ON base.cm__checkout_links (org_id, created_at DESC, id DESC);

-- On an existing tenant deployment, enforce the policy in the same transaction.
-- On a fresh installation, db/activation/tenant_rls.sql activates all tenant tables together.
DO $rls$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'base' AND c.relname = 'cm__orders' AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ONLY base.cm__checkout_links ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__checkout_links FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__checkout_links'::regclass AND polname = 'tenant_org') THEN
      CREATE POLICY tenant_org ON base.cm__checkout_links
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
    END IF;
  END IF;
END;
$rls$;

COMMIT;
