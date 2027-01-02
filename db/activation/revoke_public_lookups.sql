-- Run once, last, as the migration role. The notice does not pause the commit.
BEGIN;
DO $revoke$
DECLARE
  lookups CONSTANT regprocedure[] := ARRAY[
    'base.cm_preorg_domain(text)',
    'base.cm_preorg_storefront_token(text, text)',
    'base.cm_preorg_storefront_token_catalog(text, text)',
    'base.cm_preorg_gov_key_org(text)',
    'base.cm_preorg_app_client_org(text)',
    'base.cm_preorg_app_token_org(text)',
    'base.cm_preorg_customer_client_org(text)',
    'base.cm_preorg_customer_token_org(text)',
    'base.cm_preorg_cart_orgs(text, text, uuid)',
    'base.cm_preorg_checkout_session_orgs(text, uuid)',
    'base.cm_preorg_checkout_handle_orgs(text, uuid)',
    'base.cm_preorg_domain_owner(text)',
    'base.cm_preorg_console_binding(text, text)',
    'base.cm_preorg_stripe_connect_account(text, boolean)',
    'base.cm_preorg_paypal_merchant(text, boolean)',
    'base.cm_preorg_shipping_account_org(text, text, text)',
    'base.cm_reconcile_shop_order()',
    'base.cm_gov_outcome_claim(uuid, timestamptz, timestamptz, bigint, uuid)',
    'base.cm_gov_outcome_claim_for_mode(uuid, timestamptz, timestamptz, bigint, uuid, text)',
    'base.cm_ops_health(uuid, timestamptz, integer, integer, integer)'
  ]::regprocedure[];
  affected text;
BEGIN
  EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC', array_to_string(lookups, ', '));

  SELECT string_agg(quote_ident(r.rolname), ', ' ORDER BY r.rolname)
  INTO affected
  FROM pg_catalog.pg_roles r
  WHERE r.rolcanlogin AND has_schema_privilege(r.oid, 'base', 'USAGE')
    AND EXISTS (
      SELECT FROM unnest(lookups) AS f(lookup)
      WHERE NOT has_function_privilege(r.oid, f.lookup, 'EXECUTE')
    );
  RAISE NOTICE 'Logins with USAGE on base missing EXECUTE on one or more lookups after revoke: %', coalesce(affected, '(none)');
END;
$revoke$;
COMMIT;
