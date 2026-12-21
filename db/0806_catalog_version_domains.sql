-- 0806: per-domain Storefront catalog versions (catalog, inventory, content, shop pricing) for scoped cache invalidation.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Acquire source-table locks before the version table, just as writers do.
-- The existing TRUNCATE triggers keep their all-domain behavior.
DO $triggers$
DECLARE
  tbl text;
  mask smallint;
BEGIN
  FOR mask, tbl IN
    SELECT bitmask, unnest(tables) FROM (VALUES
      (1, ARRAY['products', 'variants', 'media', 'product_options', 'product_option_values', 'variant_option_values',
                'bundle_components', 'taxonomy_categories', 'collections', 'collection_products', 'filter_settings',
                'metafields', 'metafield_definitions']),
      (2, ARRAY['inventory_levels', 'locations']),
      (4, ARRAY['menus', 'menu_items', 'pages', 'blogs', 'articles', 'url_redirects', 'metaobjects',
                'metaobject_definitions', 'files']),
      (8, ARRAY['shop_settings', 'shop_policies', 'markets', 'market_countries', 'market_prices', 'exchange_rates',
                'selling_plan_groups', 'selling_plans', 'selling_plan_group_products', 'selling_plan_group_variants'])
    ) AS sources(bitmask, tables)
    ORDER BY 2
  LOOP
    EXECUTE format('CREATE OR REPLACE TRIGGER cm_catalog_inserted AFTER INSERT ON base.%I
      REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION base.cm_record_catalog_changes(%L)', 'cm__' || tbl, mask);
    EXECUTE format('CREATE OR REPLACE TRIGGER cm_catalog_deleted AFTER DELETE ON base.%I
      REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION base.cm_record_catalog_changes(%L)', 'cm__' || tbl, mask);
    EXECUTE format('CREATE OR REPLACE TRIGGER cm_catalog_updated AFTER UPDATE ON base.%I
      REFERENCING NEW TABLE AS changed_rows OLD TABLE AS previous_rows
      FOR EACH STATEMENT EXECUTE FUNCTION base.cm_record_catalog_changes(%L)', 'cm__' || tbl, mask);
  END LOOP;
END
$triggers$;

-- Replaying this migration must never reset a domain or its last writer.
DO $upgrade$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_attribute WHERE attrelid = 'base.cm__catalog_versions'::regclass
             AND attname = 'domains' AND NOT attisdropped) THEN
    RETURN;
  END IF;
  PERFORM base.cm_require_all_rows('base.cm__catalog_versions');
  ALTER TABLE base.cm__catalog_versions
    ADD COLUMN domains smallint NOT NULL DEFAULT 15,
    ADD COLUMN catalog_v bigint NOT NULL DEFAULT 1,
    ADD COLUMN catalog_writer xid8 NOT NULL DEFAULT '0',
    ADD COLUMN inventory_v bigint NOT NULL DEFAULT 1,
    ADD COLUMN inventory_writer xid8 NOT NULL DEFAULT '0',
    ADD COLUMN content_v bigint NOT NULL DEFAULT 1,
    ADD COLUMN content_writer xid8 NOT NULL DEFAULT '0',
    ADD COLUMN shop_pricing_v bigint NOT NULL DEFAULT 1,
    ADD COLUMN shop_pricing_writer xid8 NOT NULL DEFAULT '0';

  UPDATE base.cm__catalog_versions SET
    catalog_v = greatest(version, 1), catalog_writer = writer,
    inventory_v = greatest(version, 1), inventory_writer = writer,
    content_v = greatest(version, 1), content_writer = writer,
    shop_pricing_v = greatest(version, 1), shop_pricing_writer = writer
  WHERE pending = '0'::xid8;
END
$upgrade$;

CREATE OR REPLACE FUNCTION base.cm_record_catalog_changes() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  mask smallint := CASE WHEN TG_OP <> 'TRUNCATE' AND TG_ARGV[0] ~ '^([1-9]|1[0-5])$'
                        THEN TG_ARGV[0]::smallint ELSE 15 END;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    PERFORM base.cm_require_all_rows('base.cm__catalog_versions');
    INSERT INTO base.cm__catalog_versions AS v (org_id, pending, domains)
      SELECT org_id, pg_current_xact_id(), mask FROM base.cm__shops
      ON CONFLICT (org_id, pending) DO UPDATE SET domains = v.domains | excluded.domains;
  ELSIF TG_OP = 'UPDATE' THEN
    INSERT INTO base.cm__catalog_versions AS v (org_id, pending, domains)
      SELECT org_id, pg_current_xact_id(), mask FROM (SELECT org_id FROM previous_rows UNION SELECT org_id FROM changed_rows) affected
      ON CONFLICT (org_id, pending) DO UPDATE SET domains = v.domains | excluded.domains;
  ELSE
    INSERT INTO base.cm__catalog_versions AS v (org_id, pending, domains)
      SELECT DISTINCT org_id, pg_current_xact_id(), mask FROM changed_rows
      ON CONFLICT (org_id, pending) DO UPDATE SET domains = v.domains | excluded.domains;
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
    DELETE FROM base.cm__catalog_versions WHERE pending = NEW.pending RETURNING org_id, domains, writer
  )
  -- A shop's first commit starts untouched domains at the same (0, 0) as a missing row.
  INSERT INTO base.cm__catalog_versions AS v (org_id, catalog_v, catalog_writer, inventory_v, inventory_writer,
                                              content_v, content_writer, shop_pricing_v, shop_pricing_writer)
    SELECT org_id,
      CASE WHEN (domains & 1) <> 0 THEN 1 ELSE 0 END, CASE WHEN (domains & 1) <> 0 THEN writer ELSE '0'::xid8 END,
      CASE WHEN (domains & 2) <> 0 THEN 1 ELSE 0 END, CASE WHEN (domains & 2) <> 0 THEN writer ELSE '0'::xid8 END,
      CASE WHEN (domains & 4) <> 0 THEN 1 ELSE 0 END, CASE WHEN (domains & 4) <> 0 THEN writer ELSE '0'::xid8 END,
      CASE WHEN (domains & 8) <> 0 THEN 1 ELSE 0 END, CASE WHEN (domains & 8) <> 0 THEN writer ELSE '0'::xid8 END
    FROM affected ORDER BY org_id
  ON CONFLICT (org_id, pending) DO UPDATE SET
    version = v.version + 1, writer = excluded.writer,
    catalog_v = v.catalog_v + excluded.catalog_v,
    catalog_writer = CASE WHEN excluded.catalog_v = 1 THEN excluded.writer ELSE v.catalog_writer END,
    inventory_v = v.inventory_v + excluded.inventory_v,
    inventory_writer = CASE WHEN excluded.inventory_v = 1 THEN excluded.writer ELSE v.inventory_writer END,
    content_v = v.content_v + excluded.content_v,
    content_writer = CASE WHEN excluded.content_v = 1 THEN excluded.writer ELSE v.content_writer END,
    shop_pricing_v = v.shop_pricing_v + excluded.shop_pricing_v,
    shop_pricing_writer = CASE WHEN excluded.shop_pricing_v = 1 THEN excluded.writer ELSE v.shop_pricing_writer END;
  RETURN NULL;
END
$fn$;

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
    THEN concat_ws('/', 'd1', s.xmin, coalesce(v.version, 0), coalesce(v.writer, '0'::xid8),
      coalesce(extract(epoch FROM least(schedule.catalog, schedule.content))::text, ''),
      coalesce(v.catalog_v, 0), coalesce(v.catalog_writer, '0'::xid8), coalesce(extract(epoch FROM schedule.catalog)::text, ''),
      coalesce(v.inventory_v, 0), coalesce(v.inventory_writer, '0'::xid8),
      coalesce(v.content_v, 0), coalesce(v.content_writer, '0'::xid8), coalesce(extract(epoch FROM schedule.content)::text, ''),
      coalesce(v.shop_pricing_v, 0), coalesce(v.shop_pricing_writer, '0'::xid8)) END
    FROM base.cm_preorg_storefront_token(p_hash, p_host) t
    JOIN base.cm__shops s ON s.org_id = t.org_id
    LEFT JOIN base.cm__catalog_versions v ON v.org_id = t.org_id AND v.pending = '0'::xid8
    CROSS JOIN LATERAL (
      SELECT least(
        (SELECT min(published_at) FROM base.cm__products WHERE cm__products.org_id = t.org_id AND published_at > now()),
        (SELECT min(published_at) FROM base.cm__collections WHERE cm__collections.org_id = t.org_id AND published_at > now())
      ) AS catalog,
      (SELECT min(published_at) FROM base.cm__pages WHERE cm__pages.org_id = t.org_id AND published_at > now()) AS content
      OFFSET 0
    ) schedule;
END
$fn$;

COMMIT;
