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
  base.cm_preorg_paypal_merchant(text, boolean),
  base.cm_preorg_shipping_account_org(text, text, text),
  base.archway_org_id(),
  base.cm_ledger_total_minor(bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint),
  base.cm_reconcile_shop_order(),
  base.cm_gov_outcome_claim(uuid, timestamptz, timestamptz, bigint, uuid),
  base.cm_gov_outcome_claim_for_mode(uuid, timestamptz, timestamptz, bigint, uuid, text),
  base.cm_ops_health(uuid, timestamptz, integer, integer, integer)
TO :"app_role";
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON base.cm__order_money_entries_v, base.cm__finance_payouts_v,
  base.cm__finance_balance_transactions_v, base.cm__payment_acceptance_v FROM :"app_role";
GRANT SELECT ON base.cm__order_money_entries_v, base.cm__finance_payouts_v,
  base.cm__finance_balance_transactions_v, base.cm__payment_acceptance_v TO :"app_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__customer_segments TO :"app_role";
-- A platform app is disabled, never deleted (db/0846): no serving login deletes the catalogue.
REVOKE DELETE, TRUNCATE ON base.cm__platform_apps FROM :"app_role";
-- A Console binding is revoked, never deleted (db/0849), and a shop's destroyed data encryption key stays as an auditable tombstone (db/0850).
REVOKE DELETE, TRUNCATE ON base.cm__console_bindings, base.cm__shop_keys FROM :"app_role";
-- A managed shipping account is disconnected, never deleted, and the label ledger is append-only (db/0870).
GRANT SELECT, INSERT, UPDATE ON base.cm__shipping_accounts TO :"app_role";
REVOKE DELETE, TRUNCATE ON base.cm__shipping_accounts FROM :"app_role";
GRANT SELECT, INSERT ON base.cm__shipping_label_ledger TO :"app_role";
REVOKE UPDATE, DELETE, TRUNCATE ON base.cm__shipping_label_ledger FROM :"app_role";
-- Customer privacy settings and abandoned checkout operational metadata (db/0871).
GRANT SELECT, INSERT, UPDATE ON TABLE base.cm__privacy_settings TO :"app_role";
REVOKE DELETE, TRUNCATE ON base.cm__privacy_settings FROM :"app_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__abandoned_checkout_ops TO :"app_role";
-- Market catalog exclusions and tax overrides (db/0872).
GRANT SELECT, INSERT, DELETE ON TABLE base.cm__market_catalog_exclusions TO :"app_role";
REVOKE UPDATE, TRUNCATE ON TABLE base.cm__market_catalog_exclusions FROM :"app_role";
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__tax_overrides TO :"app_role";
-- Store credit checkout holds (db/0873).
GRANT SELECT, INSERT, UPDATE ON TABLE base.cm__store_credit_holds TO :"app_role";
REVOKE DELETE, TRUNCATE ON base.cm__store_credit_holds FROM :"app_role";
-- Saved custom reports (db/0889).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__custom_reports TO :"app_role";
-- Sharded uncapped discount code usage counters (db/0878).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__discount_code_use_shards TO :"app_role";
GRANT EXECUTE ON FUNCTION
  base.cm_count_discount_code_use(uuid, text, integer, smallint),
  base.cm_lock_discount_code_uses(uuid, text[], smallint)
TO :"app_role";
-- Sharded inventory-only catalog version counters (db/0879).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__catalog_version_shards TO :"app_role";
-- Storefront content translations (db/0887).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__translations TO :"app_role";
-- Sales channels and catalog publications (db/0888).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__channels, base.cm__channel_publications TO :"app_role";
-- Digital downloads (db/0890): assets are managed by staff; grants are revoked, never deleted.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__digital_assets TO :"app_role";
GRANT SELECT, INSERT, UPDATE ON TABLE base.cm__digital_download_grants TO :"app_role";
REVOKE DELETE, TRUNCATE ON base.cm__digital_download_grants FROM :"app_role";
-- Search synonym groups and product boosts (db/0891).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__search_synonyms, base.cm__search_boosts TO :"app_role";
-- Back-in-stock waitlist subscriptions (db/0892).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__back_in_stock_subscriptions TO :"app_role";
-- A placed order's shipments (db/0893) are a record: inserted with the order, never changed.
GRANT SELECT, INSERT ON TABLE base.cm__order_shipping_lines TO :"app_role";
REVOKE UPDATE, DELETE, TRUNCATE ON base.cm__order_shipping_lines FROM :"app_role";
-- Bulk operations and their staged uploads (db/0894).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__bulk_operations, base.cm__staged_uploads TO :"app_role";
-- Pre-order and try-before-you-buy remaining balances (db/0895).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__order_payment_schedules TO :"app_role";
-- Inbound inventory shipments and their lines (db/0896).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__inventory_shipments, base.cm__inventory_shipment_lines TO :"app_role";
-- Store backups (db/0897).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__backup_snapshots, base.cm__backup_schedules TO :"app_role";
-- Config apply receipts (db/0901), saved searches (db/0914), and taxonomy attributes (db/0941).
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE base.cm__config_apply_receipts, base.cm__saved_searches, base.cm__taxonomy_attributes TO :"app_role";
-- Subscription cycle batches (db/0924): immutable selection; only refused_keys may be updated.
REVOKE ALL ON TABLE base.cm__subscription_cycle_batches FROM :"app_role";
GRANT SELECT, INSERT, UPDATE (refused_keys) ON TABLE base.cm__subscription_cycle_batches TO :"app_role";
-- Return dispositions and reverse deliveries (db/0928, db/0929): append-only dispositions and lines; bounded tracking updates on headers.
REVOKE ALL ON TABLE base.cm__return_dispositions, base.cm__reverse_delivery_lines FROM :"app_role";
GRANT SELECT, INSERT ON TABLE base.cm__return_dispositions, base.cm__reverse_delivery_lines TO :"app_role";
REVOKE ALL ON TABLE base.cm__reverse_deliveries FROM :"app_role";
GRANT SELECT, INSERT, UPDATE (tracking_number, tracking_url, tracking_company, label_url, label_created_at, label_updated_at, updated_at, version) ON TABLE base.cm__reverse_deliveries TO :"app_role";
-- Function registrations (db/0933, db/0934, db/0936, db/0937): cart transforms are replaced; customizations and validations are soft-deleted.
REVOKE ALL ON TABLE base.cm__cart_transforms FROM :"app_role";
GRANT SELECT, INSERT, DELETE ON TABLE base.cm__cart_transforms TO :"app_role";
REVOKE ALL ON TABLE base.cm__payment_customizations, base.cm__cart_validations, base.cm__delivery_customizations FROM :"app_role";
GRANT SELECT, INSERT, UPDATE ON TABLE base.cm__payment_customizations, base.cm__cart_validations, base.cm__delivery_customizations TO :"app_role";
COMMIT;
