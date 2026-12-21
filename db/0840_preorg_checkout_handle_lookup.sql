-- migrate: no-transaction
SET lock_timeout = '5s';

-- Install the lookup and its grants atomically, including on already activated shops.
DO $install$
DECLARE
  grantee_oid oid;
BEGIN
  CREATE OR REPLACE FUNCTION base.cm_preorg_checkout_handle_orgs(p_handle text, p_org_id uuid DEFAULT NULL)
  RETURNS SETOF uuid
  LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $fn$
  DECLARE
    bound uuid := base.cm_bound_org();
  BEGIN
    PERFORM base.cm_require_all_rows('base.cm__checkouts');
    RETURN QUERY
      SELECT c.org_id FROM base.cm__checkouts c
      WHERE c.checkout_handle = p_handle
        AND (p_org_id IS NULL OR c.org_id = p_org_id)
        AND (bound IS NULL OR c.org_id = bound)
      LIMIT 2;
  END
  $fn$;

  REVOKE EXECUTE ON FUNCTION base.cm_preorg_checkout_handle_orgs(text, uuid) FROM PUBLIC;
  FOR grantee_oid IN
    SELECT acl.grantee FROM pg_catalog.pg_proc p, aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
    WHERE p.oid = 'base.cm_preorg_checkout_session_orgs(text,uuid)'::regprocedure AND acl.privilege_type = 'EXECUTE'
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION base.cm_preorg_checkout_handle_orgs(text,uuid) TO %s',
      CASE WHEN grantee_oid = 0 THEN 'PUBLIC' ELSE grantee_oid::regrole::text END);
  END LOOP;
END
$install$;

RESET lock_timeout;
