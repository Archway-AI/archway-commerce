-- 0790 (lane PIXELS1B): custom pixels, Settings > Customer events. Applied once; never edit it after it is applied.
-- cm__custom_pixels: one row per pixel a shop's owner added. A `custom` pixel holds the owner's own code; the shop's one `gtm` pixel holds its
--   Google Tag Manager container (gtm: containerId, serverUrl, emitGa4Events) and no code, because Archway writes that pixel's code. Each runs on
--   the checkout and thank-you pages in an opaque-origin sandbox (src/pixels/custom.ts). `privacy` is the consent the pixel needs; allowed_domains
--   are the hosts its sandbox may reach (lower-case DNS names, checked by the engine on every write and again where a policy is built);
--   cookie_names are the extra cookies browser.cookie may read and set for it. `version` counts saves (expectedVersion).
--   Only an owner adds, changes, connects, disconnects or deletes one (cm.pixel.*, src/pixels/store.ts).
-- Bounded: the engine keeps at most 20 pixels a shop; the CHECKs below cap the code at 100 kB and each list at 25 entries.
-- Shop-scoped: tenant row-level security as every cm__ table (db/activation/tenant_rls.sql picks it up). Where tenant RLS is already active, the
--   DO block below applies the same policy now, so the table is never readable across shops.
-- Additive: a new table; code deployed before it never reads it. Safe to run before the engine that reads it is deployed.
-- Replay-safe: every statement is guarded, so running the file again changes nothing (src/db/schema.test.ts replays every file).
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__custom_pixels (
  org_id uuid NOT NULL REFERENCES base.orgs (id),
  id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  kind text NOT NULL DEFAULT 'custom' CHECK (kind IN ('custom', 'gtm')),
  status text NOT NULL DEFAULT 'disconnected' CHECK (status IN ('connected', 'disconnected')),
  code text CHECK (code IS NULL OR char_length(code) <= 100000),
  gtm jsonb CHECK (gtm IS NULL OR jsonb_typeof(gtm) = 'object'),
  privacy jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(privacy) = 'object'),
  allowed_domains text[] NOT NULL DEFAULT '{}' CHECK (cardinality(allowed_domains) <= 25),
  cookie_names text[] NOT NULL DEFAULT '{}' CHECK (cardinality(cookie_names) <= 25),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  CONSTRAINT cm__custom_pixels_shape_check CHECK ((kind = 'custom' AND code IS NOT NULL AND gtm IS NULL) OR (kind = 'gtm' AND code IS NULL AND gtm IS NOT NULL))
);
-- A name names one pixel in a shop (config-as-code applies by name), whatever its case.
CREATE UNIQUE INDEX IF NOT EXISTS cm__custom_pixels_name_ux ON base.cm__custom_pixels (org_id, lower(name));
-- One Google Tag Manager pixel a shop.
CREATE UNIQUE INDEX IF NOT EXISTS cm__custom_pixels_gtm_ux ON base.cm__custom_pixels (org_id) WHERE kind = 'gtm';

DO $rls$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'base' AND c.relname = 'cm__orders' AND c.relforcerowsecurity
  ) THEN
    ALTER TABLE ONLY base.cm__custom_pixels ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__custom_pixels FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS tenant_org ON base.cm__custom_pixels;
    CREATE POLICY tenant_org ON base.cm__custom_pixels
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;
END;
$rls$;

COMMIT;
