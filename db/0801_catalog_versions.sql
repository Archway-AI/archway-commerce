BEGIN;
SET LOCAL lock_timeout = '5s';

-- A separate row keeps inventory writes from taking the shop lock used for order numbers.
CREATE TABLE IF NOT EXISTS base.cm__catalog_versions (
  org_id uuid NOT NULL,
  pending xid8 NOT NULL DEFAULT '0',
  version bigint NOT NULL DEFAULT 1,
  writer xid8 NOT NULL DEFAULT pg_current_xact_id(),
  PRIMARY KEY (pending, org_id)
);

-- Replaying this file must not replace the domain triggers, lookup or grants from 0806.
DO $install$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_attribute
             WHERE attrelid = 'base.cm__catalog_versions'::regclass AND attname = 'domains' AND NOT attisdropped) THEN
    RETURN;
  END IF;

DO $rls$
DECLARE
  writer_role name;
BEGIN
  IF (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'base.cm__products'::regclass) THEN
    ALTER TABLE ONLY base.cm__catalog_versions ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__catalog_versions FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__catalog_versions'::regclass AND polname = 'tenant_org') THEN
      CREATE POLICY tenant_org ON base.cm__catalog_versions
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
    END IF;
  END IF;
  FOR writer_role IN
    SELECT DISTINCT grantee FROM information_schema.role_table_grants
      WHERE table_schema = 'base' AND table_name = 'cm__products' AND privilege_type = 'UPDATE'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON base.cm__catalog_versions TO %I', writer_role);
  END LOOP;
END
$rls$;

-- One pending row per transaction and affected shop, including both sides of an
-- org change. Statement transition tables keep a bulk import from queuing a
-- deferred trigger for every variant. Pending rows are private to the writer.
CREATE OR REPLACE FUNCTION base.cm_record_catalog_changes() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    PERFORM base.cm_require_all_rows('base.cm__catalog_versions');
    INSERT INTO base.cm__catalog_versions (org_id, pending)
      SELECT org_id, pg_current_xact_id() FROM base.cm__shops ON CONFLICT DO NOTHING;
  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO base.cm__catalog_versions (org_id, pending)
      SELECT org_id, pg_current_xact_id() FROM (SELECT org_id FROM previous_rows UNION SELECT org_id FROM changed_rows) affected
      ON CONFLICT DO NOTHING;
  ELSE
    INSERT INTO base.cm__catalog_versions (org_id, pending)
      SELECT DISTINCT org_id, pg_current_xact_id() FROM changed_rows ON CONFLICT DO NOTHING;
  END IF;
  RETURN NULL;
END
$fn$;

-- At commit, the first deferred event drains the transaction. Take version locks
-- in the same order even for imports that wrote shops and tables in reverse order.
-- An aborted write or rolled-back savepoint leaves no pending or published change.
CREATE OR REPLACE FUNCTION base.cm_bump_catalog_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  -- A restricted writer that switched shops mid-transaction can no longer
  -- drain its earlier rows. Reject that commit instead of leaving stale keys.
  IF row_security_active('base.cm__catalog_versions') AND NEW.org_id IS DISTINCT FROM base.cm_bound_org() THEN
    RAISE EXCEPTION 'catalog writer changed org before commit' USING ERRCODE = '42501';
  END IF;
  WITH affected AS (
    DELETE FROM base.cm__catalog_versions WHERE pending = NEW.pending RETURNING org_id
  )
  INSERT INTO base.cm__catalog_versions AS v (org_id)
    SELECT org_id FROM affected ORDER BY org_id
  ON CONFLICT (org_id, pending) DO UPDATE SET version = v.version + 1, writer = excluded.writer;
  RETURN NULL;
END
$fn$;

DROP TRIGGER IF EXISTS cm_catalog_changed ON base.cm__catalog_versions;
CREATE CONSTRAINT TRIGGER cm_catalog_changed AFTER INSERT ON base.cm__catalog_versions
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN (NEW.pending <> '0'::xid8)
  EXECUTE FUNCTION base.cm_bump_catalog_version();

DO $triggers$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'products', 'variants', 'media', 'product_options', 'product_option_values', 'variant_option_values',
    'bundle_components', 'inventory_levels', 'locations', 'taxonomy_categories', 'collections', 'collection_products',
    'filter_settings', 'selling_plan_groups', 'selling_plans', 'selling_plan_group_products', 'selling_plan_group_variants',
    'menus', 'menu_items', 'pages', 'blogs', 'articles', 'url_redirects', 'metaobjects', 'metaobject_definitions',
    'metafields', 'metafield_definitions', 'files', 'shop_settings', 'shop_policies',
    'markets', 'market_countries', 'market_prices', 'exchange_rates'
  ] LOOP
    EXECUTE format('CREATE OR REPLACE TRIGGER cm_catalog_inserted AFTER INSERT ON base.%I
      REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION base.cm_record_catalog_changes()', 'cm__' || tbl);
    EXECUTE format('CREATE OR REPLACE TRIGGER cm_catalog_deleted AFTER DELETE ON base.%I
      REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION base.cm_record_catalog_changes()', 'cm__' || tbl);
    EXECUTE format('CREATE OR REPLACE TRIGGER cm_catalog_updated AFTER UPDATE ON base.%I
      REFERENCING NEW TABLE AS changed_rows OLD TABLE AS previous_rows
      FOR EACH STATEMENT EXECUTE FUNCTION base.cm_record_catalog_changes()', 'cm__' || tbl);
    EXECUTE format('CREATE OR REPLACE TRIGGER cm_catalog_truncated AFTER TRUNCATE ON base.%I
      FOR EACH STATEMENT EXECUTE FUNCTION base.cm_record_catalog_changes()', 'cm__' || tbl);
  END LOOP;
END
$triggers$;

-- Authenticate with the original lookup. Its token, host, disabled-shop, ambiguity and
-- bound-org checks apply unchanged. Shop edits (including brand) change the row's xmin.
CREATE OR REPLACE FUNCTION base.cm_preorg_storefront_token_catalog(p_hash text, p_host text)
RETURNS TABLE (org_id uuid, domain_org_id uuid, public_url text, storefront_origin text,
  storefront_url text, checkout_url text, catalog_version text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__catalog_versions');
  PERFORM base.cm_require_all_rows('base.cm__products');
  PERFORM base.cm_require_all_rows('base.cm__collections');
  PERFORM base.cm_require_all_rows('base.cm__pages');
  RETURN QUERY
    SELECT t.*, CASE WHEN
      -- Unlisted products can be retrieved directly. Combined listings can include
      -- variants from hidden children. Leave both cases to ordinary request execution.
      s.storefront_token_sha256 = p_hash AND s.private_storefront_token_sha256 IS DISTINCT FROM p_hash
      AND NOT EXISTS (SELECT FROM base.cm__products p WHERE p.org_id = t.org_id AND
        (p.status = 'unlisted' OR (p.combined_listing_parent_id IS NOT NULL AND p.status <> 'active')))
      AND NOT EXISTS (SELECT FROM base.cm__products p WHERE p.org_id = t.org_id
        AND p.combined_listing_parent_id IS NOT NULL AND p.published_at > now())
    -- At each go-live the earliest future time changes, even without a writer.
    THEN concat_ws('/', s.xmin, coalesce(v.version, 0), v.writer, extract(epoch FROM least(
      (SELECT min(published_at) FROM base.cm__products AS scheduled WHERE scheduled.org_id = t.org_id AND published_at > now()),
      (SELECT min(published_at) FROM base.cm__collections AS scheduled WHERE scheduled.org_id = t.org_id AND published_at > now()),
      (SELECT min(published_at) FROM base.cm__pages AS scheduled WHERE scheduled.org_id = t.org_id AND published_at > now())
    ))) END
    FROM base.cm_preorg_storefront_token(p_hash, p_host) t
    JOIN base.cm__shops s ON s.org_id = t.org_id
    LEFT JOIN base.cm__catalog_versions v ON v.org_id = t.org_id AND v.pending = '0'::xid8;
END
$fn$;

-- Retain the access rules of the token lookup even if PUBLIC was already revoked.
DO $privileges$
DECLARE
  grantee_oid oid;
BEGIN
  REVOKE EXECUTE ON FUNCTION base.cm_preorg_storefront_token_catalog(text, text) FROM PUBLIC;
  FOR grantee_oid IN
    SELECT acl.grantee FROM pg_catalog.pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
    WHERE p.oid = 'base.cm_preorg_storefront_token(text,text)'::regprocedure AND acl.privilege_type = 'EXECUTE'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION base.cm_preorg_storefront_token_catalog(text,text) TO %s',
      CASE WHEN grantee_oid = 0 THEN 'PUBLIC' ELSE grantee_oid::regrole::text END);
  END LOOP;
END
$privileges$;
END
$install$;
COMMIT;
