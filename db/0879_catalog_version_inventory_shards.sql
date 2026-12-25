-- migrate: deploy=expand
-- 0879: shard inventory-only catalog version bumps (SCALE-CATVER1) and add outbox cursor column for
-- local server-side purchase recording (SCALE-SERVEREVENTS1).
--
-- Under 500-1,000 VU checkout traffic, every reservation and order commit triggers cm_bump_catalog_version()
-- with domains = 2 (inventory only), serializing all concurrent transactions on a single
-- base.cm__catalog_versions (org_id, pending = '0') row. Routing inventory-only commits into 32 per-shop
-- shards in base.cm__catalog_version_shards keyed by (hashxid8(writer) & 31) spreads lock contention 32x
-- while preserving exact per-domain MVCC cache invalidation via sum(inventory_v) and an order-sensitive
-- bit_xor(hashxid8extended(inventory_writer, shard::bigint)) signature in cm_preorg_storefront_token_catalog().
--
-- Additive and rolling-upgrade safe:
--   * Non-inventory commits (catalog, content, shop pricing, mixed, TRUNCATE) continue updating
--     base.cm__catalog_versions as before, so older readers still observe all non-inventory edits.
--   * Strict lock order (cm__catalog_version_shards -> cm__catalog_versions) prevents deadlocks in
--     multi-shop transactions touching inventory on one shop and catalog on another.
--   * cm__outbox.server_purchase_recorded_at is nullable metadata-only DDL; db/0880 builds partial
--     indexes CONCURRENTLY so serverevents/dispatch avoids full scans of cm__outbox and cm__events.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE base.cm__catalog_versions SET (
  fillfactor = 50,
  autovacuum_vacuum_scale_factor = 0.01,
  autovacuum_vacuum_threshold = 50
);

CREATE TABLE IF NOT EXISTS base.cm__catalog_version_shards (
  org_id uuid NOT NULL,
  shard smallint NOT NULL CHECK (shard >= 0 AND shard < 32),
  inventory_v bigint NOT NULL DEFAULT 0,
  inventory_writer xid8 NOT NULL DEFAULT '0',
  PRIMARY KEY (org_id, shard)
) WITH (
  fillfactor = 20,
  autovacuum_vacuum_scale_factor = 0.01,
  autovacuum_vacuum_threshold = 50
);

-- At commit, the first deferred event drains the transaction. Route inventory-only commits (domains = 2)
-- to 32 per-org shards ordered by (org_id, shard) before any full-row updates on cm__catalog_versions
-- ordered by org_id, preserving a strict deadlock-free lock order. Splitting the two paths also keeps
-- narrow product/content writer roles from needing privileges on cm__catalog_version_shards when they
-- only write non-inventory tables, and keeps inventory-only commits from touching cm__catalog_versions.
CREATE OR REPLACE FUNCTION base.cm_bump_catalog_version() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  v_inv_orgs uuid[];
  v_inv_writers xid8[];
  v_full_orgs uuid[];
  v_full_domains smallint[];
  v_full_writers xid8[];
BEGIN
  -- A restricted writer that switched shops mid-transaction can no longer
  -- drain its earlier rows. Reject that commit instead of leaving stale keys.
  IF row_security_active('base.cm__catalog_versions') AND NEW.org_id IS DISTINCT FROM base.cm_bound_org() THEN
    RAISE EXCEPTION 'catalog writer changed org before commit' USING ERRCODE = '42501';
  END IF;

  WITH affected AS (
    DELETE FROM base.cm__catalog_versions
     WHERE pending = NEW.pending
    RETURNING org_id, domains, writer
  )
  SELECT
    array_agg(org_id ORDER BY org_id) FILTER (WHERE domains = 2),
    array_agg(writer ORDER BY org_id) FILTER (WHERE domains = 2),
    array_agg(org_id ORDER BY org_id) FILTER (WHERE domains <> 2),
    array_agg(domains ORDER BY org_id) FILTER (WHERE domains <> 2),
    array_agg(writer ORDER BY org_id) FILTER (WHERE domains <> 2)
  INTO v_inv_orgs, v_inv_writers, v_full_orgs, v_full_domains, v_full_writers
  FROM affected;

  IF v_inv_orgs IS NOT NULL THEN
    INSERT INTO base.cm__catalog_version_shards AS s (org_id, shard, inventory_v, inventory_writer)
      SELECT u.org_id, (hashxid8(u.writer) & 31)::smallint AS shard, 1, u.writer
        FROM unnest(v_inv_orgs, v_inv_writers) AS u(org_id, writer)
       ORDER BY u.org_id, shard
    ON CONFLICT (org_id, shard) DO UPDATE SET
      inventory_v = s.inventory_v + 1,
      inventory_writer = excluded.inventory_writer;
  END IF;

  IF v_full_orgs IS NOT NULL THEN
    -- A shop's first commit starts untouched domains at the same (0, 0) as a missing row.
    INSERT INTO base.cm__catalog_versions AS v (org_id, catalog_v, catalog_writer, inventory_v, inventory_writer,
                                                content_v, content_writer, shop_pricing_v, shop_pricing_writer)
      SELECT u.org_id,
        CASE WHEN (u.domains & 1) <> 0 THEN 1 ELSE 0 END, CASE WHEN (u.domains & 1) <> 0 THEN u.writer ELSE '0'::xid8 END,
        CASE WHEN (u.domains & 2) <> 0 THEN 1 ELSE 0 END, CASE WHEN (u.domains & 2) <> 0 THEN u.writer ELSE '0'::xid8 END,
        CASE WHEN (u.domains & 4) <> 0 THEN 1 ELSE 0 END, CASE WHEN (u.domains & 4) <> 0 THEN u.writer ELSE '0'::xid8 END,
        CASE WHEN (u.domains & 8) <> 0 THEN 1 ELSE 0 END, CASE WHEN (u.domains & 8) <> 0 THEN u.writer ELSE '0'::xid8 END
        FROM unnest(v_full_orgs, v_full_domains, v_full_writers) AS u(org_id, domains, writer)
       ORDER BY u.org_id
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
  END IF;

  RETURN NULL;
END
$fn$;

-- Authenticate with the original lookup. Combine base.cm__catalog_versions with per-shop inventory
-- shards in base.cm__catalog_version_shards while preserving the exact 15-slot d1/... token layout.
CREATE OR REPLACE FUNCTION base.cm_preorg_storefront_token_catalog(p_hash text, p_host text)
RETURNS TABLE (org_id uuid, domain_org_id uuid, public_url text, storefront_origin text,
  storefront_url text, checkout_url text, catalog_version text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__catalog_versions');
  PERFORM base.cm_require_all_rows('base.cm__catalog_version_shards');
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
    THEN concat_ws('/', 'd1', s.xmin,
      coalesce(v.version, 0) + coalesce(sh.inv_v, 0),
      CASE WHEN sh.inv_sig IS NULL THEN coalesce(v.writer, '0'::xid8)::text
           ELSE concat_ws(':', greatest(coalesce(v.writer, '0'::xid8), sh.inv_max_writer), sh.inv_sig) END,
      coalesce(extract(epoch FROM least(schedule.catalog, schedule.content))::text, ''),
      coalesce(v.catalog_v, 0), coalesce(v.catalog_writer, '0'::xid8), coalesce(extract(epoch FROM schedule.catalog)::text, ''),
      coalesce(v.inventory_v, 0) + coalesce(sh.inv_v, 0),
      CASE WHEN sh.inv_sig IS NULL THEN coalesce(v.inventory_writer, '0'::xid8)::text
           ELSE concat_ws(':', greatest(coalesce(v.inventory_writer, '0'::xid8), sh.inv_max_writer), sh.inv_sig) END,
      coalesce(v.content_v, 0), coalesce(v.content_writer, '0'::xid8), coalesce(extract(epoch FROM schedule.content)::text, ''),
      coalesce(v.shop_pricing_v, 0), coalesce(v.shop_pricing_writer, '0'::xid8)) END
    FROM base.cm_preorg_storefront_token(p_hash, p_host) t
    JOIN base.cm__shops s ON s.org_id = t.org_id
    LEFT JOIN base.cm__catalog_versions v ON v.org_id = t.org_id AND v.pending = '0'::xid8
    LEFT JOIN LATERAL (
      SELECT
        sum(s2.inventory_v)::bigint AS inv_v,
        max(s2.inventory_writer) AS inv_max_writer,
        bit_xor(hashxid8extended(s2.inventory_writer, s2.shard::bigint)) AS inv_sig
      FROM base.cm__catalog_version_shards s2
      WHERE s2.org_id = t.org_id
    ) sh ON true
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

-- Preserve revoked PUBLIC access on activated deployments while keeping pre-activation lookup
-- parity with cm_preorg_storefront_token (db/0801).
DO $privileges$
DECLARE
  keep_public boolean := has_function_privilege(
    'public',
    'base.cm_preorg_storefront_token_catalog(text, text)'::regprocedure,
    'EXECUTE'
  );
BEGIN
  REVOKE EXECUTE ON FUNCTION base.cm_preorg_storefront_token_catalog(text, text) FROM PUBLIC;
  IF keep_public AND has_function_privilege(
    'public',
    'base.cm_preorg_storefront_token(text, text)'::regprocedure,
    'EXECUTE'
  ) THEN
    GRANT EXECUTE ON FUNCTION base.cm_preorg_storefront_token_catalog(text, text) TO PUBLIC;
  END IF;
END
$privileges$;

DO $rls$
DECLARE
  writer_role name;
BEGIN
  IF (SELECT relforcerowsecurity FROM pg_catalog.pg_class WHERE oid = 'base.cm__products'::regclass) THEN
    ALTER TABLE ONLY base.cm__catalog_version_shards ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ONLY base.cm__catalog_version_shards FORCE ROW LEVEL SECURITY;
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'base.cm__catalog_version_shards'::regclass AND polname = 'tenant_org') THEN
      CREATE POLICY tenant_org ON base.cm__catalog_version_shards
        USING (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid))
        WITH CHECK (org_id = (SELECT nullif(current_setting('app.org_id', true), '')::uuid));
    END IF;
  END IF;
  FOR writer_role IN
    SELECT DISTINCT grantee FROM information_schema.role_table_grants
      WHERE table_schema = 'base'
        AND table_name IN ('cm__products', 'cm__inventory_levels', 'cm__locations', 'cm__catalog_versions')
        AND privilege_type = 'UPDATE'
  LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON base.cm__catalog_version_shards TO %I', writer_role);
  END LOOP;
END
$rls$;

ALTER TABLE base.cm__outbox ADD COLUMN IF NOT EXISTS server_purchase_recorded_at timestamptz;

COMMIT;
