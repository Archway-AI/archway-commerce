-- migrate: deploy=expand
-- Define the PostgreSQL 18 tenant RLS InitPlan helper base.archway_org_id(), upgrade active
-- tenant and platform RLS policies in place (zero DROP POLICY, zero duplicate permissive policies),
-- and document every base.cm__* table via COMMENT ON TABLE.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION base.archway_org_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY INVOKER
PARALLEL RESTRICTED
SET search_path = pg_catalog
AS $$
  SELECT nullif(pg_catalog.current_setting('app.org_id', true), '')::uuid;
$$;

COMMENT ON FUNCTION base.archway_org_id() IS
  'Transaction-local tenant org UUID read from app.org_id for PostgreSQL 18 InitPlan RLS policies; returns NULL when unset (fail closed) and raises 22P02 on malformed UUIDs.';

GRANT EXECUTE ON FUNCTION base.archway_org_id() TO PUBLIC;

DO $rls_helper$
DECLARE
  grantee name;
  tbl text;
  activated boolean := EXISTS (
    SELECT 1
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'base'
      AND c.relname = 'cm__orders'
      AND c.relforcerowsecurity
  );
BEGIN
  -- Grant explicit EXECUTE to existing serving logins alongside PUBLIC so revoking PUBLIC
  -- function defaults never blocks policy evaluation.
  FOR grantee IN
    SELECT DISTINCT r.rolname
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) a
    JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
    WHERE c.oid IN ('base.cm__gov_keys'::regclass, 'base.cm__products'::regclass)
      AND a.privilege_type = 'UPDATE'
      AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('GRANT EXECUTE ON FUNCTION base.archway_org_id() TO %I', grantee);
  END LOOP;

  -- Upgrade every already-installed tenant_org policy in place via ALTER POLICY (atomic, no DROP POLICY).
  FOR tbl IN
    SELECT c.relname::text
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_policy p ON p.polrelid = c.oid AND p.polname = 'tenant_org'
    WHERE n.nspname = 'base'
      AND c.relkind IN ('r', 'p')
      AND starts_with(c.relname, 'cm__')
    ORDER BY c.relname
  LOOP
    EXECUTE format($policy$
      ALTER POLICY tenant_org ON base.%I
        USING (org_id = (SELECT base.archway_org_id()))
        WITH CHECK (org_id = (SELECT base.archway_org_id()))
    $policy$, tbl);
  END LOOP;

  -- On already-activated databases, ensure any tenant table missing tenant_org also enforces it.
  IF activated THEN
    FOR tbl IN
      SELECT c.relname::text
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname = 'base'
        AND c.relkind IN ('r', 'p')
        AND starts_with(c.relname, 'cm__')
        AND a.attname = 'org_id' AND a.atttypid = 'pg_catalog.uuid'::regtype
        AND a.attnum > 0 AND NOT a.attisdropped
        AND c.relname NOT IN (
          'cm__shops',
          'cm__schema_migrations',
          'cm__reconcile_schedule',
          'cm__shop_cron_schedule'
        )
        AND NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy p
          WHERE p.polrelid = c.oid AND p.polname = 'tenant_org'
        )
      ORDER BY c.relname
    LOOP
      EXECUTE format('ALTER TABLE ONLY base.%I ENABLE ROW LEVEL SECURITY', tbl);
      EXECUTE format('ALTER TABLE ONLY base.%I FORCE ROW LEVEL SECURITY', tbl);
      EXECUTE format($policy$
        CREATE POLICY tenant_org ON base.%I
          USING (org_id = (SELECT base.archway_org_id()))
          WITH CHECK (org_id = (SELECT base.archway_org_id()))
      $policy$, tbl);
    END LOOP;
  END IF;

  -- Upgrade active platform app catalogue policies in place via ALTER POLICY.
  IF to_regclass('base.cm__platform_apps') IS NOT NULL THEN
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy
      WHERE polrelid = 'base.cm__platform_apps'::regclass AND polname = 'platform_apps_write'
    ) THEN
      ALTER POLICY platform_apps_write ON base.cm__platform_apps
        WITH CHECK ((SELECT base.archway_org_id()) = '00000000-0000-8000-8000-000000000001'::uuid);
    ELSIF activated THEN
      ALTER TABLE ONLY base.cm__platform_apps ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ONLY base.cm__platform_apps FORCE ROW LEVEL SECURITY;
      CREATE POLICY platform_apps_write ON base.cm__platform_apps FOR INSERT
        WITH CHECK ((SELECT base.archway_org_id()) = '00000000-0000-8000-8000-000000000001'::uuid);
    END IF;

    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy
      WHERE polrelid = 'base.cm__platform_apps'::regclass AND polname = 'platform_apps_update'
    ) THEN
      ALTER POLICY platform_apps_update ON base.cm__platform_apps
        USING (true)
        WITH CHECK ((SELECT base.archway_org_id()) = '00000000-0000-8000-8000-000000000001'::uuid);
    ELSIF activated THEN
      ALTER TABLE ONLY base.cm__platform_apps ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ONLY base.cm__platform_apps FORCE ROW LEVEL SECURITY;
      CREATE POLICY platform_apps_update ON base.cm__platform_apps FOR UPDATE USING (true)
        WITH CHECK ((SELECT base.archway_org_id()) = '00000000-0000-8000-8000-000000000001'::uuid);
    END IF;

    IF activated AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy
      WHERE polrelid = 'base.cm__platform_apps'::regclass AND polname = 'platform_apps_read'
    ) THEN
      ALTER TABLE ONLY base.cm__platform_apps ENABLE ROW LEVEL SECURITY;
      ALTER TABLE ONLY base.cm__platform_apps FORCE ROW LEVEL SECURITY;
      CREATE POLICY platform_apps_read ON base.cm__platform_apps FOR SELECT USING (true);
    END IF;
  END IF;
END;
$rls_helper$;

DO $comments$
DECLARE
  rec record;
BEGIN
  FOR rec IN
    SELECT * FROM (VALUES
      ('orgs', 'Standalone organization directory stand-in when running outside Base Layer.'),
      ('cm__abandoned_checkout_ops', 'Operational tracking for abandoned checkout recovery reminders and notes per shop.'),
      ('cm__admin_session_revocations', 'Revoked merchant admin session identifiers rejected before expiry per shop.'),
      ('cm__agent_checkouts', 'Agentic checkout sessions bridging protocol negotiations to commerce carts per shop.'),
      ('cm__agent_idempotency', 'Idempotency receipts for agent checkout mutations per shop.'),
      ('cm__agent_payment_attempts', 'Delegated payment authorization attempts initiated by agent checkouts per shop.'),
      ('cm__app_auth_codes', 'Short-lived OAuth authorization codes issued during app installation per shop.'),
      ('cm__app_installations', 'Installed custom and platform apps with granted scopes per shop.'),
      ('cm__app_tokens', 'Hashed OAuth access and refresh tokens for installed apps per shop.'),
      ('cm__apps', 'Registered custom apps and platform app installations scoped to each shop.'),
      ('cm__articles', 'Storefront blog articles with sanitized HTML content and publication timestamps per shop.'),
      ('cm__auth_codes', 'Short-lived OAuth authorization codes for Customer Account API PKCE sign-in per shop.'),
      ('cm__back_in_stock_subscriptions', 'Shopper waitlist subscriptions awaiting variant restock notifications per shop.'),
      ('cm__backup_schedules', 'Recurring store backup cadence and retention configuration per shop.'),
      ('cm__backup_snapshots', 'Recorded store export backup artifacts, status, and storage locators per shop.'),
      ('cm__balance_transactions', 'Legacy Stripe payout balance transaction records synced per shop.'),
      ('cm__blogs', 'Storefront blog containers grouping published articles per shop.'),
      ('cm__bulk_operations', 'Asynchronous GraphQL bulk query and mutation jobs per shop.'),
      ('cm__bundle_components', 'Child variant quantities composing fixed product bundles per shop.'),
      ('cm__cart_lines', 'Line items, quantities, selling plans, and custom attributes in shopper carts per shop.'),
      ('cm__cart_transforms', 'Installed cart transform Wasm function registrations per shop.'),
      ('cm__cart_validations', 'Installed cart and checkout validation Wasm function registrations per shop.'),
      ('cm__carts', 'Active shopper carts with buyer identity, discount codes, and delivery selection per shop.'),
      ('cm__catalog_version_shards', 'Sharded inventory catalog version counters reducing lock contention per shop.'),
      ('cm__catalog_versions', 'Per-domain catalog cache invalidation versions for Storefront API responses per shop.'),
      ('cm__channel_publications', 'Resource publication mappings exposing products and collections to sales channels per shop.'),
      ('cm__channels', 'Sales channels defining where catalog resources are published per shop.'),
      ('cm__checkout_blocks', 'Registered checkout UI extension blocks rendered on hosted checkout per shop.'),
      ('cm__checkout_links', 'Shareable direct-to-checkout URLs with prefilled items and discounts per shop.'),
      ('cm__checkout_settings', 'Checkout presentation, theme, tipping, and buyer field settings per shop.'),
      ('cm__checkouts', 'Hosted checkout sessions capturing frozen pricing, tax, shipping, and payment state per shop.'),
      ('cm__collection_products', 'Ordered product memberships within manual and smart collections per shop.'),
      ('cm__collections', 'Product collections with manual ordering or automated smart rules per shop.'),
      ('cm__config_apply_receipts', 'Durable idempotency receipts and effective config snapshots for declarative config applies per shop.'),
      ('cm__consent_records', 'Auditable shopper privacy, analytics, and marketing consent records per shop.'),
      ('cm__console_bindings', 'Durable bindings mapping Archway Console organization and store IDs to shop orgs.'),
      ('cm__content_previews', 'Short-lived signed storefront section and content preview payloads per shop.'),
      ('cm__custom_pixels', 'Merchant-configured sandboxed web pixels subscribing to storefront events per shop.'),
      ('cm__custom_reports', 'Saved merchant analytics report definitions and filter queries per shop.'),
      ('cm__customer_account_clients', 'Registered OAuth clients for Customer Account API authentication per shop.'),
      ('cm__customer_account_settings', 'Customer Account API sign-in and self-serve portal configuration per shop.'),
      ('cm__customer_addresses', 'Saved shipping and billing postal addresses for customers per shop.'),
      ('cm__customer_comments', 'Staff timeline notes attached to customer profiles per shop.'),
      ('cm__customer_consents', 'Current email and SMS marketing consent states per customer and shop.'),
      ('cm__customer_emails', 'Temporal history of email addresses associated with customer profiles per shop.'),
      ('cm__customer_invites', 'Hashed customer account activation invite tokens per shop.'),
      ('cm__customer_merges', 'Audit trail of merged duplicate customer profiles and transferred records per shop.'),
      ('cm__customer_payment_methods', 'Vaulted provider payment method references stored for customer reuse per shop.'),
      ('cm__customer_segments', 'Saved dynamic customer segment query AST definitions per shop.'),
      ('cm__customer_tokens', 'Hashed Customer Account API access and refresh tokens per shop.'),
      ('cm__customers', 'Shopper customer profiles, contact info, tags, and privacy redaction state per shop.'),
      ('cm__delegated_payment_tokens', 'Single-use delegated payment tokens exchanged during agentic checkout per shop.'),
      ('cm__delivery_customizations', 'Installed delivery customization Wasm function registrations per shop.'),
      ('cm__digital_assets', 'Downloadable digital product files linked to variants per shop.'),
      ('cm__digital_download_grants', 'Per-order customer download entitlements and revocation tombstones per shop.'),
      ('cm__discount_code_use_shards', 'Sharded usage counters for uncapped discount code redemptions per shop.'),
      ('cm__discount_codes', 'Manual and automatic discount rules, eligibility, and usage limits per shop.'),
      ('cm__discount_redeem_code_bulk_creations', 'Bulk generation jobs producing single-use discount redeem codes per shop.'),
      ('cm__discount_redeem_codes', 'Individual redeem codes issued under a parent discount definition per shop.'),
      ('cm__disputes', 'Payment chargebacks, inquiries, deadlines, and submitted evidence state per shop.'),
      ('cm__domains', 'Primary, canonical, and custom storefront or checkout hostnames per shop.'),
      ('cm__draft_orders', 'Merchant-authored draft orders convertible into invoices and completed orders per shop.'),
      ('cm__edit_tax_transfers', 'Tax liability adjustments transferred across order edits and settlements per shop.'),
      ('cm__email_suppressions', 'Bounced and complained recipient email suppression list per shop.'),
      ('cm__events', 'Append-only customer and operational domain event log per shop.'),
      ('cm__exchange_rates', 'Cached FX conversion rates used for multi-currency market pricing per shop.'),
      ('cm__files', 'Uploaded generic media and document asset metadata per shop.'),
      ('cm__filter_settings', 'Storefront search and collection facet filter configuration per shop.'),
      ('cm__finance_state', 'Legacy Stripe finance feed synchronization watermarks per shop.'),
      ('cm__fraud_accounts', 'Configured third-party fraud provider accounts per shop.'),
      ('cm__fraud_evaluations', 'Pre-auth and post-order fraud risk evaluation requests and decisions per shop.'),
      ('cm__fraud_operations', 'Idempotent outbound fraud provider API call ledger per shop.'),
      ('cm__fulfillment_events', 'Carrier tracking milestone events recorded against fulfillments per shop.'),
      ('cm__fulfillment_holds', 'Active operational holds preventing fulfillment order release per shop.'),
      ('cm__fulfillment_lines', 'Order line quantities shipped in each fulfillment record per shop.'),
      ('cm__fulfillment_order_lines', 'Remaining fulfillable quantities per order line on a fulfillment order per shop.'),
      ('cm__fulfillment_order_moves', 'Audit log of fulfillment order location reassignments per shop.'),
      ('cm__fulfillment_orders', 'Location-assigned fulfillment work units derived from placed orders per shop.'),
      ('cm__fulfillment_services', 'Third-party 3PL and custom fulfillment service integrations per shop.'),
      ('cm__fulfillments', 'Created shipments with tracking numbers and carrier details per shop.'),
      ('cm__function_runs', 'Execution logs, fuel usage, and error diagnostics for sandboxed Wasm functions per shop.'),
      ('cm__functions', 'Installed Rust/WASM commerce functions, targets, and compiled modules per shop.'),
      ('cm__gift_card_guesses', 'Rate-limiting counter of invalid gift card code attempts per shop.'),
      ('cm__gift_card_ledger', 'Append-only balance credit, debit, hold, and release ledger for gift cards per shop.'),
      ('cm__gift_cards', 'Issued gift cards with hashed redemption codes and current balances per shop.'),
      ('cm__gov_keys', 'Hashed person and agent API keys with roles, scopes, and principal lineage per shop.'),
      ('cm__gov_outcome_outbox', 'Pending governance execution outcomes queued for external Base Layer delivery per shop.'),
      ('cm__gov_policy', 'Per-action approval thresholds and four-eyes governance rules per shop.'),
      ('cm__gov_receipts', 'Append-only governance audit receipts recording approvals, executions, and denials per shop.'),
      ('cm__gov_requests', 'Governed write proposals awaiting review, execution, or expiration per shop.'),
      ('cm__import_jobs', 'Asynchronous bulk Shopify catalog and order import job status per shop.'),
      ('cm__import_runs', 'Legacy import run progress and summary metadata per shop.'),
      ('cm__inventory_adjustments', 'Append-only inventory delta ledger recording stock receipts, sales, and counts per shop.'),
      ('cm__inventory_levels', 'Materialized on-hand, committed, reserved, and unavailable stock per variant and location.'),
      ('cm__inventory_reservations', 'Expiring checkout inventory holds preventing overselling during payment per shop.'),
      ('cm__inventory_shipment_lines', 'Expected and received quantities per variant on inbound inventory shipments per shop.'),
      ('cm__inventory_shipments', 'Inbound carrier shipments tracked against inventory transfers or suppliers per shop.'),
      ('cm__inventory_transfer_lines', 'Variant quantities moved between locations in an inventory transfer per shop.'),
      ('cm__inventory_transfers', 'Inter-location stock transfers tracking in-transit and received inventory per shop.'),
      ('cm__landed_cost_accounts', 'Configured DDP landed-cost provider accounts per shop.'),
      ('cm__landed_cost_operations', 'Idempotent outbound landed-cost quote and commit API call ledger per shop.'),
      ('cm__landed_cost_quotes', 'Quoted duties, import taxes, and fees attached to checkouts and orders per shop.'),
      ('cm__local_delivery_settings', 'Store-level local delivery availability and checkout messaging settings per shop.'),
      ('cm__local_delivery_zones', 'Postal and radius local delivery zones with fees and minimums per shop.'),
      ('cm__locations', 'Physical warehouses, retail stores, and fulfillment locations per shop.'),
      ('cm__login_codes', 'Short-lived one-time email verification codes for passwordless customer login per shop.'),
      ('cm__market_catalog_exclusions', 'Products explicitly excluded from publication in specific markets per shop.'),
      ('cm__market_countries', 'ISO country codes assigned to each regional market per shop.'),
      ('cm__market_prices', 'Fixed currency-specific variant price overrides per market and shop.'),
      ('cm__markets', 'Regional selling markets defining currency, rounding, and localization per shop.'),
      ('cm__media', 'Product images and media gallery assets with ordering and dimensions per shop.'),
      ('cm__menu_items', 'Hierarchical navigation links belonging to storefront menus per shop.'),
      ('cm__menus', 'Storefront navigation menu containers keyed by handle per shop.'),
      ('cm__metafield_definitions', 'Typed metafield schemas, validations, and storefront access rules per shop.'),
      ('cm__metafields', 'Typed custom key-value metafield values attached to commerce resources per shop.'),
      ('cm__metaobject_definitions', 'Custom structured content type schemas and field definitions per shop.'),
      ('cm__metaobjects', 'Structured metaobject entries instantiating merchant definitions per shop.'),
      ('cm__mod_loyalty_balances', 'Example loyalty module point balances per customer and shop.'),
      ('cm__mod_loyalty_earned_orders', 'Example loyalty module idempotency ledger of orders that awarded or reversed points per shop.'),
      ('cm__module_action_results', 'Recorded execution outcomes for installed commerce module actions per shop.'),
      ('cm__module_deliveries', 'Event delivery queue and retry state for installed commerce modules per shop.'),
      ('cm__money_commands', 'Append-only idempotency commands grouping atomic order money ledger mutations per shop.'),
      ('cm__money_flags', 'Open and resolved accounting discrepancy flags on order money ledgers per shop.'),
      ('cm__notification_ops_notices', 'Operational delivery alerts surfaced to merchants for failed notifications per shop.'),
      ('cm__notification_template_versions', 'Immutable historical snapshots of edited notification templates per shop.'),
      ('cm__notification_templates', 'Editable Liquid email notification templates for transactional events per shop.'),
      ('cm__order_comments', 'Staff and system timeline entries attached to orders per shop.'),
      ('cm__order_discounts', 'Append-only discount allocations applied to placed orders per shop.'),
      ('cm__order_edit_sessions', 'In-progress staged order edit sessions calculating incremental deltas per shop.'),
      ('cm__order_edit_tax_payments', 'Incremental tax settlements collected or refunded during order edits per shop.'),
      ('cm__order_edits', 'Committed order edit records capturing line additions, removals, and balance diffs per shop.'),
      ('cm__order_gift_cards', 'Gift card redemptions and refunds linked to placed orders per shop.'),
      ('cm__order_lines', 'Append-only purchased line items with unit prices, tax snapshots, and fulfillment state per shop.'),
      ('cm__order_money_entries', 'Append-only double-entry order money ledger recording sales, refunds, edits, and taxes per shop.'),
      ('cm__order_payment_schedules', 'Installment, pre-order deposit, and deferred payment due schedules per order and shop.'),
      ('cm__order_risk_assessments', 'Consolidated fraud and risk recommendations recorded on placed orders per shop.'),
      ('cm__order_shipping_lines', 'Append-only shipping lines and carrier rates committed when an order is placed per shop.'),
      ('cm__orders', 'Placed customer orders with immutable financial totals, statuses, and payment routes per shop.'),
      ('cm__outbox', 'Transactional domain event outbox driving webhooks, emails, and async workers per shop.'),
      ('cm__packages', 'Saved shipping box and envelope dimensions used for carrier rate quoting per shop.'),
      ('cm__packing_slip_templates', 'Editable Liquid templates for printable fulfillment packing slips per shop.'),
      ('cm__pages', 'Storefront CMS pages with sanitized HTML bodies and SEO metadata per shop.'),
      ('cm__payment_accounts', 'Configured multi-provider payment gateway accounts and auth modes per shop.'),
      ('cm__payment_attempts', 'Recorded checkout payment authorization attempts and failure diagnostics per shop.'),
      ('cm__payment_consents', 'Recorded stored-credential and off-session billing mandates per customer and shop.'),
      ('cm__payment_customizations', 'Installed payment customization Wasm function registrations per shop.'),
      ('cm__payment_merchant_accounts', 'Currency- and region-scoped merchant processing sub-accounts per payment account and shop.'),
      ('cm__payment_routing_fallbacks', 'Ordered failover merchant accounts evaluated when a primary payment route fails per shop.'),
      ('cm__payment_routing_rules', 'Prioritized checkout payment routing rules matching currency, country, and method per shop.'),
      ('cm__payment_snapshots', 'Immutable payment authorization snapshots retaining sealed buyer details for reconciliation per shop.'),
      ('cm__payment_transactions', 'Append-only sale, capture, void, and refund payment transactions per order and shop.'),
      ('cm__payouts', 'Legacy Stripe payout summary records synced per shop.'),
      ('cm__paypal_connect_states', 'Short-lived OAuth onboarding state nonces for PayPal Partner Referrals per shop.'),
      ('cm__platform_apps', 'Global catalog of first-party reusable platform apps shared read-only across shops.'),
      ('cm__post_purchase_offers', 'Post-purchase upsell offer rules and conversion tracking per shop.'),
      ('cm__privacy_requests', 'Customer GDPR data export and erasure requests with completion state per shop.'),
      ('cm__privacy_settings', 'Storefront cookie banner, consent mode, and privacy policy configuration per shop.'),
      ('cm__product_option_values', 'Individual option values and optional color/media swatches per product option and shop.'),
      ('cm__product_options', 'Named product option axes such as Size or Color per product and shop.'),
      ('cm__product_recommendations', 'Curated related and complementary product recommendations per shop.'),
      ('cm__products', 'Catalog products with descriptions, taxonomy categories, full-text search vectors, and status per shop.'),
      ('cm__provider_balance_transactions', 'Provider-neutral balance transactions synced across payment gateways per shop.'),
      ('cm__provider_events', 'Deduplicated inbound payment provider webhook events per shop.'),
      ('cm__provider_finance_state', 'Provider-neutral finance feed synchronization cursors per merchant account and shop.'),
      ('cm__provider_operations', 'Idempotent outbound payment gateway API operation ledger per shop.'),
      ('cm__provider_payouts', 'Provider-neutral settlement payouts synced across payment gateways per shop.'),
      ('cm__publish_announcements', 'Scheduled future publication events announced for products, collections, and blogs per shop.'),
      ('cm__purchase_order_lines', 'Ordered, received, and rejected variant quantities on supplier purchase orders per shop.'),
      ('cm__purchase_orders', 'Inbound supplier purchase orders replenishing warehouse inventory per shop.'),
      ('cm__reconcile_findings', 'Open and resolved payment reconciliation discrepancies detected per shop.'),
      ('cm__reconcile_runs', 'Execution history and summary counts for payment reconciliation sweeps per shop.'),
      ('cm__reconcile_schedule', 'Cross-shop rotation state for hourly reconciliation dispatch (global operational exception, no RLS).'),
      ('cm__redacted_emails', 'Hashed tombstones of GDPR-erased customer emails preventing re-identification per shop.'),
      ('cm__refund_lines', 'Order line quantities and restock choices included in each refund per shop.'),
      ('cm__refund_plans', 'Pre-computed governed refund allocation plans across payment tenders per shop.'),
      ('cm__refunds', 'Issued order refunds tracking provider settlement status and minor-unit amounts per shop.'),
      ('cm__return_dispositions', 'Append-only physical inspection and restock dispositions recorded for returned lines per shop.'),
      ('cm__return_exchange_lines', 'Replacement variant lines promised in exchange returns per shop.'),
      ('cm__return_lines', 'Order lines requested and approved for return with reasons and quantities per shop.'),
      ('cm__return_policies', 'Store return window, restocking fee, and eligibility rules per shop.'),
      ('cm__return_settlements', 'Charges or refunds settling return exchange balance differences per shop.'),
      ('cm__returns', 'Customer return authorizations tracking request, inspection, and closure lifecycle per shop.'),
      ('cm__reverse_deliveries', 'Inbound return packages with carrier tracking and return label metadata per shop.'),
      ('cm__reverse_delivery_lines', 'Return line quantities assigned to each inbound reverse delivery package per shop.'),
      ('cm__saved_searches', 'Merchant-saved admin filter queries for products, orders, and customers per shop.'),
      ('cm__scheduled_prices', 'Time-windowed scheduled price overrides applied to variants per shop.'),
      ('cm__schema_migrations', 'Global SHA-256 migration ledger recording applied core and module SQL files (no RLS).'),
      ('cm__search_boosts', 'Merchandising score boost rules elevating matching products in storefront search per shop.'),
      ('cm__search_synonyms', 'Storefront search synonym groups expanding shopper queries per shop.'),
      ('cm__selling_plan_group_products', 'Products attached to subscription selling plan groups per shop.'),
      ('cm__selling_plan_group_variants', 'Individual variants attached to subscription selling plan groups per shop.'),
      ('cm__selling_plan_groups', 'Reusable subscription selling plan groups defining recurring purchase options per shop.'),
      ('cm__selling_plans', 'Individual recurring billing and delivery cadence plans within a group per shop.'),
      ('cm__server_event_deliveries', 'Outbound server-side analytics and CAPI event delivery log per shop.'),
      ('cm__shipping_accounts', 'Managed Archway Shipping carrier billing accounts and disconnect tombstones per shop.'),
      ('cm__shipping_label_ledger', 'Append-only postage cost, markup, and void billing ledger for managed labels per shop.'),
      ('cm__shipping_labels', 'Purchased outbound and return carrier shipping labels per shop.'),
      ('cm__shipping_profile_products', 'Products assigned to custom shipping profiles per shop.'),
      ('cm__shipping_profiles', 'Shipping profiles grouping products with shared origin locations and rate tables per shop.'),
      ('cm__shipping_rates', 'Weight-, price-, flat-, and carrier-calculated shipping rates per zone and shop.'),
      ('cm__shipping_zones', 'Geographic destination zones inside shipping profiles per shop.'),
      ('cm__shop_counters', 'Monotonic per-shop sequences allocating order numbers and Shopify-compatible legacy IDs.'),
      ('cm__shop_cron_schedule', 'Cross-shop rotation state for periodic background job dispatch (global operational exception, no RLS).'),
      ('cm__shop_keys', 'Per-shop envelope data encryption keys (DEKs) and crypto-shredding tombstones per shop.'),
      ('cm__shop_policies', 'Legal storefront policies such as privacy, refund, shipping, and terms per shop.'),
      ('cm__shop_secret_proposals', 'Governed proposals staging encrypted secret updates before approval per shop.'),
      ('cm__shop_secrets', 'Envelope-encrypted merchant API credentials and webhook signing secrets per shop.'),
      ('cm__shop_settings', 'Non-secret per-shop configuration JSON document read by checkout, admin, and storefront.'),
      ('cm__shopify_import_records', 'Source-to-target ID mapping table keeping repeated Shopify imports idempotent per shop.'),
      ('cm__shops', 'Global shop directory holding public identity, currency, and token hashes (pre-org directory exception, no RLS).'),
      ('cm__staff_preferences', 'Per-staff merchant admin UI preferences and saved view settings per shop.'),
      ('cm__staged_uploads', 'Temporary signed upload targets used for bulk operations and media ingestion per shop.'),
      ('cm__store_credit_entries', 'Append-only customer store credit credit/debit ledger entries per shop.'),
      ('cm__store_credit_holds', 'Active checkout holds reserving customer store credit balances until settlement per shop.'),
      ('cm__stripe_connect_states', 'Short-lived OAuth state nonces for Stripe Connect Standard onboarding per shop.'),
      ('cm__subscription_billing_attempts', 'Individual recurring subscription charge attempts and outcomes per contract and shop.'),
      ('cm__subscription_contracts', 'Active, paused, and cancelled recurring subscription contracts per customer and shop.'),
      ('cm__subscription_cycle_batches', 'Immutable batch selections for governed subscription billing cycle runs per shop.'),
      ('cm__subscription_cycle_charge_attempts', 'Audit trail linking subscription cycle charges to individual billing attempts per shop.'),
      ('cm__subscription_cycle_charges', 'Idempotent per-cycle billing claims preventing duplicate subscription charges per shop.'),
      ('cm__subscription_discounts', 'Recurring discounts attached to subscription contracts per shop.'),
      ('cm__subscription_drafts', 'Optimistically locked edit drafts staging modifications to subscription contracts per shop.'),
      ('cm__subscription_skips', 'Recorded skipped billing cycles on subscription contracts per shop.'),
      ('cm__tax_accounts', 'Configured external tax engine accounts (Stripe Tax, Avalara, Anrok) per shop.'),
      ('cm__tax_operations', 'Idempotent outbound tax calculation and commit operation ledger per shop.'),
      ('cm__tax_overrides', 'Manual regional and collection-level built-in tax rate overrides per shop.'),
      ('cm__taxonomy_attributes', 'Standardized product taxonomy attribute values linked to products per shop.'),
      ('cm__taxonomy_categories', 'Hierarchical standard product taxonomy categories per shop.'),
      ('cm__translations', 'Localized field translations for catalog, content, and storefront resources per shop.'),
      ('cm__ucp_cart_origins', 'Verified Universal Commerce Protocol partner origins bound to shopper carts per shop.'),
      ('cm__ucp_platforms', 'Registered Universal Commerce Protocol platform partners and signing keys per shop.'),
      ('cm__url_redirects', 'Storefront URL path redirects preserving legacy links per shop.'),
      ('cm__variant_option_values', 'Join table mapping product variants to their selected option values per shop.'),
      ('cm__variants', 'Purchasable product variants with SKUs, barcodes, prices, and shipping attributes per shop.'),
      ('cm__webhook_deliveries', 'Per-subscription outbound webhook delivery attempts, responses, and dead-letter state per shop.'),
      ('cm__webhook_subscriptions', 'Registered merchant and app webhook endpoints filtered by event topic per shop.')
    ) AS t(tbl, descr)
  LOOP
    IF to_regclass('base.' || rec.tbl) IS NOT NULL THEN
      EXECUTE format('COMMENT ON TABLE base.%I IS %L', rec.tbl, rec.descr);
    END IF;
  END LOOP;
END;
$comments$;

COMMIT;
