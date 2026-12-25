-- migrate: no-transaction
-- migrate: deploy=expand
-- 0887: Multi-language translations of storefront content (Shopify's translationsRegister / translatableResource).
-- One row per (resource, locale, market or none, key). market_id NULL is the locale-wide translation; a row with a
-- market_id overrides it in that market. source_digest is the SHA-256 of the source text the translator saw, so a
-- changed source shows the translation as outdated. Additive table with forced tenant RLS; writes bump the
-- Storefront catalog version (every domain) so cached responses in any language are replaced.
SET lock_timeout = '5s';

DO $translations$
DECLARE
  new_translations boolean := to_regclass('base.cm__translations') IS NULL;
  grantee name;
BEGIN
  CREATE TABLE IF NOT EXISTS base.cm__translations (
    org_id uuid NOT NULL REFERENCES base.orgs (id),
    id uuid NOT NULL,
    resource_type text NOT NULL CHECK (resource_type IN ('product', 'product_variant', 'collection', 'page', 'article', 'shop_policy', 'metaobject', 'menu_item')),
    resource_id uuid NOT NULL,
    locale text NOT NULL CHECK (locale ~ '^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?$'),
    market_id uuid,
    key text NOT NULL CHECK (length(key) BETWEEN 1 AND 255),
    value text NOT NULL CHECK (length(value) <= 524288),
    source_digest text NOT NULL CHECK (source_digest ~ '^[0-9a-f]{64}$'),
    outdated boolean NOT NULL DEFAULT false,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, id),
    FOREIGN KEY (org_id, market_id) REFERENCES base.cm__markets (org_id, id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX IF NOT EXISTS cm__translations_key_ux
    ON base.cm__translations (org_id, resource_type, resource_id, locale, coalesce(market_id, '00000000-0000-0000-0000-000000000000'::uuid), key);
  CREATE INDEX IF NOT EXISTS cm__translations_locale_ix
    ON base.cm__translations (org_id, locale, resource_type, resource_id);

  ALTER TABLE ONLY base.cm__translations ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ONLY base.cm__translations FORCE ROW LEVEL SECURITY;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__translations'::regclass AND polname = 'tenant_org') THEN
    CREATE POLICY tenant_org ON base.cm__translations
      USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
      WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
  END IF;

  REVOKE ALL ON TABLE base.cm__translations FROM PUBLIC;
  IF new_translations THEN
    FOR grantee IN
      SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'base.cm__translations'::regclass AND a.grantee <> c.relowner
    LOOP
      EXECUTE format('REVOKE ALL ON TABLE base.cm__translations FROM %I', grantee);
    END LOOP;
  END IF;

  FOR grantee IN
    SELECT DISTINCT r.rolname FROM pg_catalog.pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
      WHERE c.oid = 'base.cm__gov_keys'::regclass AND a.privilege_type = 'UPDATE' AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__translations TO %I', grantee);
  END LOOP;

  -- Translations change product, collection, page, menu and policy answers of the Storefront API: a write moves every catalog domain,
  -- as a TRUNCATE of any source does (no trigger argument).
  CREATE OR REPLACE TRIGGER cm_catalog_inserted AFTER INSERT ON base.cm__translations
    REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION base.cm_record_catalog_changes();
  CREATE OR REPLACE TRIGGER cm_catalog_deleted AFTER DELETE ON base.cm__translations
    REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION base.cm_record_catalog_changes();
  CREATE OR REPLACE TRIGGER cm_catalog_updated AFTER UPDATE ON base.cm__translations
    REFERENCING NEW TABLE AS changed_rows OLD TABLE AS previous_rows
    FOR EACH STATEMENT EXECUTE FUNCTION base.cm_record_catalog_changes();
  CREATE OR REPLACE TRIGGER cm_catalog_truncated AFTER TRUNCATE ON base.cm__translations
    FOR EACH STATEMENT EXECUTE FUNCTION base.cm_record_catalog_changes();
END
$translations$;

RESET lock_timeout;
