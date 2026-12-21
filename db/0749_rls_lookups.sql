-- 0749: the reads that cannot be bound to one shop, as SECURITY DEFINER functions (lane RLS2, Steps 2 and 4).
-- Applied once; never edit it after it is applied. Additive: functions only, no table or row changes. Replay-safe (CREATE OR REPLACE).
-- A credential (a storefront token, a staff key, an app's client id or token, a Customer Account client id or token, a cart's capability, a
-- Stripe Checkout session) or a verified host names its shop. Once the tenant tables force row-level security (db/activation/tenant_rls.sql),
-- a role without BYPASSRLS sees no row of them until it knows the shop, so these reads cannot run as that role. Each function runs as its owner
-- (the migration role, which bypasses row-level security), looks up exactly one key, and returns the shop it names and only the columns its
-- caller needs (src/db/preorg.ts). The rest of each lookup then runs as the app role, bound to that shop. search_path is fixed so a caller's
-- objects cannot stand in for these tables. PUBLIC keeps EXECUTE here, so every login that ran the inline lookups before (the owner, or a
-- separate runtime login that bypasses row-level security) runs these. Activation grants it to each login that serves traffic
-- (db/activation/grant_app_role.sql, once per login, in any order) and then, once and last, takes it from PUBLIC
-- (db/activation/revoke_public_lookups.sql), before the switch to NOBYPASSRLS. Each one refuses (42501) rather than answer nothing when its owner does not see
-- every row (cm_require_all_rows), and the three that can answer for more than one shop (the outcome claim, the health counts and the hourly
-- reconcile's shop order) refuse a session bound to one shop that asks about another shop or about every shop (cm_require_org_in_scope). The nine
-- credential lookups (cm_preorg_*) answer a session bound to one shop only with that shop's rows (cm_bound_org), as the tenant policy would.
SET LOCAL lock_timeout = '5s';

-- Each function below reads tables that row-level security would hide from its owner if the owner did not bypass it. Such an owner would see
-- no row and answer nothing (no shop, zero counts) without an error, so each one stops first unless its owner sees every row
-- (row_security_active() is false for a superuser, a role with BYPASSRLS, and a table with no policy).
CREATE OR REPLACE FUNCTION base.cm_require_all_rows(p_table regclass) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  IF row_security_active(p_table) THEN
    RAISE EXCEPTION 'role % does not see every row of %: run this as a role that bypasses row-level security', current_user, p_table
      USING ERRCODE = '42501';
  END IF;
END
$fn$;

-- The shop this session is bound to (app.org_id, src/db/org-scope.ts), or null for an unbound session (a system job, the owner login).
CREATE OR REPLACE FUNCTION base.cm_bound_org() RETURNS uuid
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
  SELECT nullif(current_setting('app.org_id', true), '')::uuid
$fn$;

-- A session bound to one shop (app.org_id, src/db/org-scope.ts) may ask only about that shop: not another shop, and not every shop (p_org_id
-- null). An unbound session (a system job) may ask about any.
CREATE OR REPLACE FUNCTION base.cm_require_org_in_scope(p_org_id uuid) RETURNS void
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  bound uuid := base.cm_bound_org();
BEGIN
  IF bound IS NOT NULL AND p_org_id IS DISTINCT FROM bound THEN
    RAISE EXCEPTION 'this session is bound to org %, so it may not ask about %', bound, coalesce(p_org_id::text, 'every org')
      USING ERRCODE = '42501';
  END IF;
END
$fn$;

-- Each credential lookup below answers a session bound to one shop only with that shop's rows: another shop's credential or host gives nothing,
-- as the tenant policy would, and not 42501, which would tell the caller that the credential belongs to some other shop.

-- A verified custom domain: its shop and whether the shop is disabled. src/shop/resolve.ts verifiedDomain.
CREATE OR REPLACE FUNCTION base.cm_preorg_domain(p_host text)
RETURNS TABLE (org_id uuid, disabled_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  bound uuid := base.cm_bound_org();
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__domains');
  RETURN QUERY
    SELECT s.org_id, s.disabled_at
    FROM base.cm__domains d JOIN base.cm__shops s ON s.org_id = d.org_id
    WHERE d.host = p_host AND d.verified AND (bound IS NULL OR s.org_id = bound);
END
$fn$;

-- The enabled shop a Storefront token (public or private, by its SHA-256) belongs to, the shop a verified p_host names (null for none), and the
-- public URL settings a cart's checkout address is built from. At most two rows, so the caller can refuse a token two shops share.
-- src/catalog/port.ts findOrgByStorefrontToken.
CREATE OR REPLACE FUNCTION base.cm_preorg_storefront_token(p_token_sha256 text, p_host text)
RETURNS TABLE (org_id uuid, domain_org_id uuid, public_url text, storefront_origin text, storefront_url text, checkout_url text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  bound uuid := base.cm_bound_org();
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__shop_settings');
  PERFORM base.cm_require_all_rows('base.cm__domains');
  RETURN QUERY
    SELECT s.org_id, d.org_id,
      st.settings->>'urls.publicUrl', st.settings->>'urls.storefrontOrigin', st.settings->>'urls.storefrontUrl', st.settings->>'urls.checkoutUrl'
    FROM base.cm__shops s
    LEFT JOIN base.cm__shop_settings st ON st.org_id = s.org_id
    LEFT JOIN base.cm__domains d ON p_host IS NOT NULL AND d.host = p_host AND d.verified AND (bound IS NULL OR d.org_id = bound)
    WHERE s.disabled_at IS NULL AND (s.storefront_token_sha256 = p_token_sha256 OR s.private_storefront_token_sha256 = p_token_sha256)
      AND (bound IS NULL OR s.org_id = bound)
    LIMIT 2;
END
$fn$;

-- The org a staff or agent key (by its SHA-256) belongs to. src/governance/keys.ts personForSignIn, accessForAnyOrgKey.
CREATE OR REPLACE FUNCTION base.cm_preorg_gov_key_org(p_key_sha256 text)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  bound uuid := base.cm_bound_org();
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__gov_keys');
  RETURN (SELECT org_id FROM base.cm__gov_keys WHERE key_sha256 = p_key_sha256 AND (bound IS NULL OR org_id = bound));
END
$fn$;

-- The org of an app by its client id. src/apps/store.ts findAppByClientId.
CREATE OR REPLACE FUNCTION base.cm_preorg_app_client_org(p_client_id text)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  bound uuid := base.cm_bound_org();
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__apps');
  RETURN (SELECT org_id FROM base.cm__apps WHERE client_id = p_client_id AND (bound IS NULL OR org_id = bound));
END
$fn$;

-- The org of an app access token (by its SHA-256). src/apps/store.ts resolveAppToken.
CREATE OR REPLACE FUNCTION base.cm_preorg_app_token_org(p_token_sha256 text)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  bound uuid := base.cm_bound_org();
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__app_tokens');
  RETURN (SELECT org_id FROM base.cm__app_tokens WHERE token_sha256 = p_token_sha256 AND (bound IS NULL OR org_id = bound));
END
$fn$;

-- The org of a Customer Account client by its client id. src/customer/store.ts findClient.
CREATE OR REPLACE FUNCTION base.cm_preorg_customer_client_org(p_client_id text)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  bound uuid := base.cm_bound_org();
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__customer_account_clients');
  RETURN (SELECT org_id FROM base.cm__customer_account_clients WHERE client_id = p_client_id AND (bound IS NULL OR org_id = bound));
END
$fn$;

-- The org of a Customer Account access token (by its SHA-256). src/customer/store.ts principalOf.
CREATE OR REPLACE FUNCTION base.cm_preorg_customer_token_org(p_access_sha256 text)
RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  bound uuid := base.cm_bound_org();
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__customer_tokens');
  RETURN (SELECT org_id FROM base.cm__customer_tokens WHERE access_sha256 = p_access_sha256 AND (bound IS NULL OR org_id = bound));
END
$fn$;

-- The orgs of a cart by its capability (token and the SHA-256 of its key), within p_org_id when a verified host named one. At most two.
-- src/shop/resolve.ts requestShop, the checkout links.
CREATE OR REPLACE FUNCTION base.cm_preorg_cart_orgs(p_token text, p_key_sha256 text, p_org_id uuid)
RETURNS SETOF uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  bound uuid := base.cm_bound_org();
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__carts');
  RETURN QUERY
    SELECT c.org_id FROM base.cm__carts c
    WHERE c.token = p_token AND c.key_sha256 = p_key_sha256 AND (p_org_id IS NULL OR c.org_id = p_org_id) AND (bound IS NULL OR c.org_id = bound)
    LIMIT 2;
END
$fn$;

-- The orgs of a checkout by its Stripe Checkout session id, within p_org_id when a verified host named one. At most two.
-- src/shop/resolve.ts requestShop, the thank-you and order status pages.
CREATE OR REPLACE FUNCTION base.cm_preorg_checkout_session_orgs(p_session_id text, p_org_id uuid)
RETURNS SETOF uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
DECLARE
  bound uuid := base.cm_bound_org();
BEGIN
  PERFORM base.cm_require_all_rows('base.cm__checkouts');
  RETURN QUERY
    SELECT c.org_id FROM base.cm__checkouts c
    WHERE c.stripe_session_id = p_session_id AND (p_org_id IS NULL OR c.org_id = p_org_id) AND (bound IS NULL OR c.org_id = bound)
    LIMIT 2;
END
$fn$;

-- The shops the hourly reconcile serves, least recently reconciled first (manual runs count). It answers for every shop, so only an unbound
-- session (the system job) may call it. src/ops/reconcile-hourly.ts.
CREATE OR REPLACE FUNCTION base.cm_reconcile_shop_order() RETURNS SETOF uuid
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM base.cm_require_org_in_scope(NULL);
  PERFORM base.cm_require_all_rows('base.cm__reconcile_runs');
  RETURN QUERY
    SELECT shop.org_id
    FROM base.cm__shops shop
    LEFT JOIN base.cm__reconcile_schedule schedule ON schedule.org_id = shop.org_id
    LEFT JOIN LATERAL (
      SELECT ran_at, finished_at FROM base.cm__reconcile_runs
      WHERE org_id = shop.org_id
      ORDER BY ran_at DESC LIMIT 1
    ) last_run ON true
    WHERE shop.disabled_at IS NULL
    ORDER BY greatest(schedule.attempted_at, last_run.ran_at, last_run.finished_at) NULLS FIRST, shop.org_id;
END
$fn$;

-- Claims up to p_limit pending Base outcome reports that are due, across every org (PLATFORM_ORG and disabled shops included) or within
-- p_org_id, and returns their keys. Each claimed report is then sent from a transaction bound to its own org. src/governance/outcome-outbox.ts deliverDue.
CREATE OR REPLACE FUNCTION base.cm_gov_outcome_claim(p_claim_id uuid, p_now timestamptz, p_leased_until timestamptz, p_limit bigint, p_org_id uuid)
RETURNS TABLE (org_id uuid, request_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM base.cm_require_org_in_scope(p_org_id);
  PERFORM base.cm_require_all_rows('base.cm__gov_outcome_outbox');
  RETURN QUERY
    UPDATE base.cm__gov_outcome_outbox o SET claim_id = p_claim_id, next_attempt_at = p_leased_until, updated_at = p_now
    FROM (SELECT d.org_id, d.request_id FROM base.cm__gov_outcome_outbox d
      WHERE d.state = 'pending' AND d.next_attempt_at <= p_now AND (p_org_id IS NULL OR d.org_id = p_org_id)
      ORDER BY d.next_attempt_at, d.created_at LIMIT p_limit FOR UPDATE SKIP LOCKED) due
    WHERE o.org_id = due.org_id AND o.request_id = due.request_id
    RETURNING o.org_id, o.request_id;
END
$fn$;

-- The counts /internal/ops/health alerts on, for one org or (p_org_id null) every org, at p_checked_at (null: the clock now). The thresholds
-- are the caller's (src/ops/health.ts), which maps the row. Read-only.
CREATE OR REPLACE FUNCTION base.cm_ops_health(p_org_id uuid, p_checked_at timestamptz, p_stale_minutes integer, p_grace_minutes integer, p_max_attempts integer)
RETURNS TABLE (checked_at timestamptz, undelivered bigint, exhausted bigint, oldest_age_seconds numeric, declines_hour bigint, declines_day bigint,
  held bigint, attention bigint, stale bigint, lapsed bigint, owed bigint, reconcile_differences bigint, reconcile_at timestamptz)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
BEGIN
  PERFORM base.cm_require_org_in_scope(p_org_id);
  PERFORM base.cm_require_all_rows('base.cm__orders');
  RETURN QUERY
    WITH health_clock AS (SELECT coalesce(p_checked_at, clock_timestamp()) AS at)
    SELECT h.at, oh.undelivered, oh.exhausted, oh.oldest_age_seconds, dh.declines_hour, dh.declines_day,
      (SELECT count(*) FROM base.cm__orders o WHERE o.hold_reason IS NOT NULL AND o.hold_resolution IS NULL AND (p_org_id IS NULL OR o.org_id = p_org_id)),
      (SELECT count(*) FROM base.cm__orders o WHERE o.attention_reason IS NOT NULL AND (p_org_id IS NULL OR o.org_id = p_org_id)),
      (SELECT count(*) FROM base.cm__provider_events e WHERE e.processed_at IS NULL AND e.received_at < h.at - p_stale_minutes * interval '1 minute' AND (p_org_id IS NULL OR e.org_id = p_org_id)),
      (SELECT count(*) FROM base.cm__checkouts c WHERE c.status = 'open' AND c.expires_at < h.at - p_grace_minutes * interval '1 minute' AND (p_org_id IS NULL OR c.org_id = p_org_id)),
      (SELECT count(*) FROM base.cm__orders o WHERE o.status = 'cancelled' AND o.captured_minor > o.refunded_minor AND (p_org_id IS NULL OR o.org_id = p_org_id)),
      (SELECT count(*) FROM base.cm__reconcile_findings f WHERE f.resolved_at IS NULL AND (p_org_id IS NULL OR f.org_id = p_org_id)
        AND EXISTS (SELECT 1 FROM base.cm__reconcile_runs r WHERE r.org_id = f.org_id AND r.status = 'complete')),
      (SELECT max(r.ran_at) FROM base.cm__reconcile_runs r WHERE r.status = 'complete' AND (p_org_id IS NULL OR r.org_id = p_org_id))
    FROM health_clock h
    CROSS JOIN LATERAL (
      SELECT count(*) AS undelivered,
        count(*) FILTER (WHERE x.attempts >= p_max_attempts) AS exhausted,
        extract(epoch FROM h.at - min(x.created_at) FILTER (WHERE x.attempts < p_max_attempts)) AS oldest_age_seconds
      FROM base.cm__outbox x WHERE x.delivered_at IS NULL AND (p_org_id IS NULL OR x.org_id = p_org_id)
    ) oh
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE a.attempted_at >= h.at - interval '1 hour') AS declines_hour, count(*) AS declines_day
      FROM base.cm__payment_attempts a
      WHERE a.attempted_at BETWEEN h.at - interval '24 hours' AND h.at AND (p_org_id IS NULL OR a.org_id = p_org_id)
    ) dh;
END
$fn$;
