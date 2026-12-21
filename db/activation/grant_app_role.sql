-- After tenant_rls.sql, run as the migration role once for each app and job login, old and new, in any order.
-- Run revoke_public_lookups.sql only after every grant succeeds.
BEGIN;
GRANT EXECUTE ON FUNCTION
  base.cm_preorg_domain(text),
  base.cm_preorg_storefront_token(text, text),
  base.cm_preorg_storefront_token_catalog(text, text),
  base.cm_preorg_gov_key_org(text),
  base.cm_preorg_app_client_org(text),
  base.cm_preorg_app_token_org(text),
  base.cm_preorg_customer_client_org(text),
  base.cm_preorg_customer_token_org(text),
  base.cm_preorg_cart_orgs(text, text, uuid),
  base.cm_preorg_checkout_session_orgs(text, uuid),
  base.cm_preorg_checkout_handle_orgs(text, uuid),
  base.cm_preorg_domain_owner(text),
  base.cm_preorg_console_binding(text, text),
  base.cm_preorg_stripe_connect_account(text, boolean),
  base.cm_reconcile_shop_order(),
  base.cm_gov_outcome_claim(uuid, timestamptz, timestamptz, bigint, uuid),
  base.cm_ops_health(uuid, timestamptz, integer, integer, integer)
TO :"app_role";
GRANT SELECT ON base.cm__order_money_entries_v, base.cm__finance_payouts_v,
  base.cm__finance_balance_transactions_v TO :"app_role";
-- A platform app is disabled, never deleted (db/0846): no serving login deletes the catalogue.
REVOKE DELETE ON base.cm__platform_apps FROM :"app_role";
-- A Console binding is revoked, never deleted (db/0849), and a shop's destroyed data encryption key stays as an auditable tombstone (db/0850).
REVOKE DELETE, TRUNCATE ON base.cm__console_bindings, base.cm__shop_keys FROM :"app_role";
COMMIT;
