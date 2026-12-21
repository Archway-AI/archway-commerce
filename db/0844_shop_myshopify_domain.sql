-- migrate: no-transaction
-- 0844 (GR-21): a shop's permanent app-facing domain, `cm__shops.myshopify_domain`: what an app reads as X-Shopify-Shop-Domain, as `shop` in OAuth and
-- as Shop.myshopifyDomain. It is set once, when the platform creates the shop (src/shop/executors.ts cm.shop.create), and never changes afterwards: a
-- later `urls.shopDomain` or `urls.publicUrl` change, or a custom domain, leaves it alone, and a trigger refuses any UPDATE that would change a value
-- once set. Null on a row means "not set yet": the readers then fall back to the settings and the handle as before (src/shop/domain.ts shopDomainOf).
--
-- Additive: code that does not know the column neither reads nor writes it. Deploy order and the rolling-deploy steps: docs/migrations.md.
-- Run a statement at a time: each ALTER commits and releases its short ACCESS EXCLUSIVE lock before the backfill and VALIDATE scan the table.
-- Replay-safe: every statement is guarded, so running it again (in whole or from any statement) on a migrated database changes nothing.
--
-- The backfill freezes the domain an existing shop's apps already see, so an installed app does not find its shop renamed: the stored
-- `urls.shopDomain` setting, else the host of the stored `urls.publicUrl`, else `<handle>.myshopify.com` (the order shopDomainOf reads them). A
-- candidate that is not a valid lower-case DNS name (an IPv4 address is not), that two shops would share, or that another shop already holds is
-- skipped, and that shop keeps a null (it keeps reading through the fallback). A shop whose domain came only from the server environment
-- (ARCHWAY_SHOP_DOMAIN or ARCHWAY_PUBLIC_URL, not stored) cannot be seen here and gets `<handle>.myshopify.com`: set the domain before running this
-- file on such a database if its apps must keep the environment's name. Re-running the backfill statement later fills shops created meanwhile.
SET lock_timeout = '5s';

ALTER TABLE base.cm__shops ADD COLUMN IF NOT EXISTS myshopify_domain text;

DO $ck$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__shops'::regclass AND conname = 'cm__shops_myshopify_domain_ck') THEN
    ALTER TABLE base.cm__shops ADD CONSTRAINT cm__shops_myshopify_domain_ck CHECK (
      myshopify_domain IS NULL OR (
        myshopify_domain = lower(myshopify_domain)
        AND length(myshopify_domain) BETWEEN 3 AND 253
        AND myshopify_domain ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
        AND myshopify_domain !~ '^[0-9]+(?:\.[0-9]+){3}$'
      )
    ) NOT VALID;
  END IF;
END
$ck$;

-- Once set, the domain is permanent: only a null may be filled in. The column-scoped trigger fires only for an UPDATE that names the column.
CREATE OR REPLACE FUNCTION base.cm_shops_myshopify_domain_immutable() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF OLD.myshopify_domain IS NOT NULL AND NEW.myshopify_domain IS DISTINCT FROM OLD.myshopify_domain THEN
    RAISE EXCEPTION 'cm__shops.myshopify_domain is immutable once set' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$fn$;

DO $trg$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'base.cm__shops'::regclass AND tgname = 'cm__shops_myshopify_domain_immutable' AND NOT tgisinternal) THEN
    CREATE TRIGGER cm__shops_myshopify_domain_immutable BEFORE UPDATE OF myshopify_domain ON base.cm__shops
      FOR EACH ROW EXECUTE FUNCTION base.cm_shops_myshopify_domain_immutable();
  END IF;
END
$trg$;

-- The shop that holds a host in cm__domains, verified or not, for cm.shop.create (src/shop/executors.ts): a new shop's permanent domain may not be
-- a host another shop has bound, even before that shop proved it. cm__domains is a tenant table, and cm.shop.create runs bound to the new shop, so
-- the read runs as this function's owner (the pattern of db/0749_rls_lookups.sql), and refuses (42501) rather than answer nothing when its owner
-- does not see every row. It answers with the owning org only, never another column. Activation grants EXECUTE to each serving login
-- (db/activation/grant_app_role.sql) and then takes it from PUBLIC (db/activation/revoke_public_lookups.sql).
CREATE OR REPLACE FUNCTION base.cm_preorg_domain_owner(p_host text)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__domains');
  RETURN (SELECT org_id FROM base.cm__domains WHERE host = p_host);
END
$fn$;

-- Each candidate is ranked once per shop; a domain that more than one shop would take is counted with one window, not a scan per row.
WITH candidates AS (
  SELECT s.org_id, (
    SELECT u.c FROM unnest(ARRAY[
      lower(st.settings ->> 'urls.shopDomain'),
      lower(substring(st.settings ->> 'urls.publicUrl' FROM '^[A-Za-z][A-Za-z0-9+.-]*://([^/:?#@]+)')),
      lower(s.handle) || '.myshopify.com'
    ]) WITH ORDINALITY AS u(c, n)
    WHERE u.c IS NOT NULL AND length(u.c) BETWEEN 3 AND 253
      AND u.c ~ '^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$'
      AND u.c !~ '^[0-9]+(?:\.[0-9]+){3}$'
    ORDER BY u.n LIMIT 1
  ) AS domain
  FROM base.cm__shops s
  LEFT JOIN base.cm__shop_settings st ON st.org_id = s.org_id
  WHERE s.myshopify_domain IS NULL AND s.handle IS NOT NULL
), counted AS (
  SELECT c.org_id, c.domain, count(*) OVER (PARTITION BY c.domain) AS domain_count
  FROM candidates c
  WHERE c.domain IS NOT NULL
), unclaimed AS (
  SELECT c.org_id, c.domain FROM counted c
  WHERE c.domain_count = 1
    AND NOT EXISTS (SELECT 1 FROM base.cm__shops x WHERE x.myshopify_domain = c.domain)
    -- A host another shop already holds in cm__domains (verified or pending) is that shop's; the immutability trigger could never take it back.
    AND NOT EXISTS (SELECT 1 FROM base.cm__domains dom WHERE dom.host = c.domain AND dom.org_id <> c.org_id)
)
UPDATE base.cm__shops s SET myshopify_domain = u.domain
FROM unclaimed u
WHERE s.org_id = u.org_id AND s.myshopify_domain IS NULL;

DO $validate$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conrelid = 'base.cm__shops'::regclass AND conname = 'cm__shops_myshopify_domain_ck' AND NOT convalidated) THEN
    ALTER TABLE base.cm__shops VALIDATE CONSTRAINT cm__shops_myshopify_domain_ck;
  END IF;
END
$validate$;

RESET lock_timeout;
