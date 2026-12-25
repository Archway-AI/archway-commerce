-- 0890: digital product files and signed download grants (Shopify Digital Downloads parity).
-- cm__digital_assets: a private file attached to a variant, with an optional per-grant download cap and a link lifetime.
-- cm__digital_download_grants: what a paid order line owes the buyer for one asset. Only the sha256 of the download token is stored.
-- The download count is incremented by one conditional UPDATE (download_count < max_downloads), so concurrent downloads cannot pass the cap.
-- Additive only: two new tables, no change to an existing one.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS base.cm__digital_assets (
  org_id uuid NOT NULL,
  id uuid NOT NULL,
  variant_id uuid NOT NULL,
  filename text NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 255),
  content_type text NOT NULL CHECK (char_length(content_type) BETWEEN 1 AND 255),
  byte_size bigint NOT NULL CHECK (byte_size > 0),
  storage_key text NOT NULL,
  sha256 text NOT NULL,
  max_downloads integer CHECK (max_downloads IS NULL OR max_downloads >= 1),
  link_ttl_days integer DEFAULT 30 CHECK (link_ttl_days IS NULL OR link_ttl_days BETWEEN 1 AND 3650),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id) REFERENCES base.cm__shops (org_id),
  FOREIGN KEY (org_id, variant_id) REFERENCES base.cm__variants (org_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cm__digital_assets_variant ON base.cm__digital_assets (org_id, variant_id, created_at);

CREATE TABLE IF NOT EXISTS base.cm__digital_download_grants (
  org_id uuid NOT NULL,
  id uuid NOT NULL,
  order_id uuid NOT NULL,
  order_line_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  token_sha256 text NOT NULL,
  download_count integer NOT NULL DEFAULT 0 CHECK (download_count >= 0),
  max_downloads integer CHECK (max_downloads IS NULL OR max_downloads >= 1),
  expires_at timestamptz,
  revoked_at timestamptz,
  last_downloaded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id),
  UNIQUE (org_id, token_sha256),
  UNIQUE (org_id, order_line_id, asset_id),
  FOREIGN KEY (org_id, order_id) REFERENCES base.cm__orders (org_id, id),
  FOREIGN KEY (org_id, order_line_id) REFERENCES base.cm__order_lines (org_id, id),
  FOREIGN KEY (org_id, asset_id) REFERENCES base.cm__digital_assets (org_id, id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS cm__digital_download_grants_order ON base.cm__digital_download_grants (org_id, order_id);

DO $rls$
DECLARE
  writer_role name;
  t text;
BEGIN
  IF (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'base.cm__products'::regclass) THEN
    FOREACH t IN ARRAY ARRAY['cm__digital_assets', 'cm__digital_download_grants'] LOOP
      EXECUTE format('ALTER TABLE ONLY base.%I ENABLE ROW LEVEL SECURITY', t);
      EXECUTE format('ALTER TABLE ONLY base.%I FORCE ROW LEVEL SECURITY', t);
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = format('base.%I', t)::regclass AND polname = 'tenant_org') THEN
        EXECUTE format($p$CREATE POLICY tenant_org ON base.%I
          USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
          WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))$p$, t);
      END IF;
    END LOOP;
  END IF;
  FOR writer_role IN
    SELECT DISTINCT grantee FROM information_schema.role_table_grants
      WHERE table_schema = 'base' AND table_name = 'cm__products' AND privilege_type = 'UPDATE'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON base.cm__digital_assets TO %I', writer_role);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON base.cm__digital_download_grants TO %I', writer_role);
  END LOOP;
END
$rls$;

COMMIT;
