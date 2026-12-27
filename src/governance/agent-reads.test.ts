// An agent key without the customer_pii scope reads only the columns that src/governance/agent-readable.ts lists (lessons L5, L24, L32).
// The redaction in pii.ts hides a field by its name, so a free-text column shown under a name it does not know reaches the agent: a refund's reason,
// a privacy request's reason, an order comment and a return's customer note all did. This test does not trust names. It writes a
// canary into every text, JSON and text-array column of every table, reads every admin GET route as that agent, and fails on any column the list
// does not name. Real app, real Postgres.
//
// It plants by type, not by name: every text, JSON and text-array column of every table (uuid and bigint columns are keys and are not canary-able). A JSON column gets a canary at every
// string inside it, labelled with its path, so AGENT_READABLE can name a path (draft_orders.lines[].title) and a new key under a hidden path is seen. A column the database refuses a
// canary is listed in CHECK_PINNED with the reason, and the test checks the CHECK really pins it to a fixed list or format. It also reads the webhooks an agent without customer_pii
// subscribed to, and sends the search filters (email, query, q) with the value of each hidden column, so a filter that matches on one is seen as well as an answer that shows one.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { adminDepsFromEnv } from "../admin/routes.ts";
import { FakeStripe, beginCheckout, deliver, fakeDeps, seedShop, sessionObject, stripeEvent, testDatabase } from "../checkout/test-support.ts";
import { customers, orderLines, orders } from "../db/schema.ts";
import { emailDepsFromEnv } from "../email/config.ts";
import { TOPICS } from "../events/catalogue.ts";
import { openReverseFulfillment } from "../events/shopify/contract-support.ts";
import { shopifyTopicName } from "../events/shopify/topics.ts";
import { deliverWebhooks } from "../events/webhooks.ts";
import { FakeFinance } from "../finance/fake.ts";
import { setLogSink } from "../ops/log.ts";
import { createApp } from "../server.ts";
import { outboxDepsFromEnv } from "../webhooks/outbox.ts";
import { AGENT_READABLE, AGENT_WEBHOOK_READABLE, PLANTED_TYPES } from "./agent-readable.ts";
import { createKey } from "./keys.ts";

type Json = any;
// Tables that hold credentials: a canary there would break the keys and tokens this test signs in with. Their text is not checked here, a key's
// display name included (an approval shows it as the requester).
const NOT_PLANTED = /^(?:cm__)?(?:gov_keys|gov_policy|app_tokens|app_auth_codes|app_installations|shop_secrets|shop_secret_proposals|shop_keys|customer_tokens|migrations)$/;
// Columns the database refuses a canary: a CHECK pins each to a fixed list or format, so it cannot hold words a person typed. The test reads the CHECK back and fails when one of these
// no longer has a pinning CHECK, and when a column refuses its canary and is not listed. A refusal for any other reason (a CHECK that ties two columns together) is not an excuse.
const FIXED_LIST = "a fixed list of engine values (the database's CHECK names them): it cannot hold words a person typed";
const HASH = "a sha-256 hex digest of the gift card's code (the CHECK allows only 64 hex characters): no words, and the code cannot be had from it";
const TAIL = "the last four characters of a gift card's code, shown as Shopify shows them (the CHECK allows exactly four): too short to be words about a person";
const HASH_EMAIL = "a sha-256 hex digest of an erased customer's email (the CHECK allows only 64 hex characters): no words, and the address cannot be had from it";
const COUNTRY_CODE = "an ISO 3166 country code (the CHECK allows only two capital letters): no words";
const LEDGER_CHECKED = "a CHECK pins it to the order money ledger's fixed vocabulary or key format (db/0723)";
const CHECK_PINNED: Readonly<Record<string, string>> = {
  "apps.source_kind": FIXED_LIST,
  "apps.source_pinned_sha": "a 40-char git commit sha pinned at install (the CHECK allows only 40 lowercase hex chars): no words",
  "apps.source_manifest_sha256": "a sha-256 hex digest of the installed manifest bytes (the CHECK allows only 64 lowercase hex chars): no words",
  "back_in_stock_subscriptions.status": FIXED_LIST,
  "backup_schedules.cadence": FIXED_LIST,
  "backup_snapshots.status": FIXED_LIST,
  "backup_snapshots.trigger": FIXED_LIST,
  "order_shipping_lines.kind": FIXED_LIST,
  "bulk_operations.type": FIXED_LIST,
  "bulk_operations.status": FIXED_LIST,
  "bulk_operations.error_code": FIXED_LIST,
  "staged_uploads.resource": FIXED_LIST,
  "agent_payment_attempts.payment_provider": FIXED_LIST,
  "custom_reports.dataset": FIXED_LIST,
  "payment_accounts.auth_mode": FIXED_LIST,
  "shops.capture_method": FIXED_LIST,
  "email_suppressions.reason": FIXED_LIST,
  "checkouts.capture_method": FIXED_LIST,
  "orders.capture_method": FIXED_LIST,
  "checkouts.payment_provider": FIXED_LIST,
  "customer_payment_methods.payment_provider": FIXED_LIST,
  "disputes.payment_provider": FIXED_LIST,
  "draft_orders.payment_provider": FIXED_LIST,
  "orders.payment_provider": FIXED_LIST,
  "payment_accounts.payment_provider": FIXED_LIST,
  "payment_routing_rules.channel": FIXED_LIST,
  "payment_routing_rules.payment_method_family": FIXED_LIST,
  "payment_routing_rules.on_inactive_target": FIXED_LIST,
  "payment_attempts.payment_provider": FIXED_LIST,
  "provider_operations.state": FIXED_LIST,
  "provider_payouts.kind": FIXED_LIST,
  "refund_plans.payment_provider": FIXED_LIST,
  "refunds.payment_provider": FIXED_LIST,
  "return_settlements.payment_provider": FIXED_LIST,
  "store_credit_holds.status": FIXED_LIST,
  "post_purchase_offers.status": FIXED_LIST,
  "subscription_billing_attempts.billing_engine": FIXED_LIST,
  "subscription_billing_attempts.payment_provider": FIXED_LIST,
  "subscription_contracts.billing_engine": FIXED_LIST,
  "subscription_contracts.payment_provider": FIXED_LIST,
  "subscription_cycle_charges.billing_engine": FIXED_LIST,
  "subscription_cycle_charges.payment_provider": FIXED_LIST,
  "tax_accounts.tax_provider": FIXED_LIST,
  "tax_operations.operation": FIXED_LIST,
  "tax_operations.state": FIXED_LIST,
  "checkouts.landed_cost_mode": FIXED_LIST,
  "orders.landed_cost_mode": FIXED_LIST,
  "landed_cost_accounts.landed_cost_provider": FIXED_LIST,
  "landed_cost_quotes.incoterm": FIXED_LIST,
  "landed_cost_operations.operation": FIXED_LIST,
  "landed_cost_operations.state": FIXED_LIST,
  "fraud_accounts.fraud_provider": FIXED_LIST,
  "fraud_evaluations.mode": FIXED_LIST,
  "fraud_evaluations.state": FIXED_LIST,
  "fraud_evaluations.decision": FIXED_LIST,
  "fraud_evaluations.guarantee": FIXED_LIST,
  "fraud_operations.state": FIXED_LIST,
  "fraud_operations.operation": FIXED_LIST,
  "shops.fraud_provider": FIXED_LIST,
  "checkouts.fraud_provider": FIXED_LIST,
  // The order money ledger (db/0723, step 1): every text column carries a CHECK to the ledger's fixed vocabulary or key format; nothing writes the tables yet.
  "money_commands.command": LEDGER_CHECKED,
  "money_commands.group_key": LEDGER_CHECKED,
  "money_flags.closed_by_kind": LEDGER_CHECKED,
  "money_flags.resolution": LEDGER_CHECKED,
  "money_flags.rule": LEDGER_CHECKED,
  "money_flags.tax_owner": LEDGER_CHECKED,
  "order_money_entries.base_request_id": LEDGER_CHECKED,
  "order_money_entries.cause": LEDGER_CHECKED,
  "order_money_entries.concession_reason": LEDGER_CHECKED,
  "order_money_entries.destination": LEDGER_CHECKED,
  "order_money_entries.destination_ref": LEDGER_CHECKED,
  "order_money_entries.group_key": LEDGER_CHECKED,
  "order_money_entries.group_kind": LEDGER_CHECKED,
  "order_money_entries.kind": LEDGER_CHECKED,
  "order_money_entries.origin": LEDGER_CHECKED,
  "order_money_entries.replay_key": LEDGER_CHECKED,
  "order_money_entries.source_id": LEDGER_CHECKED,
  "order_money_entries.source_kind": LEDGER_CHECKED,
  "order_money_entries.target": LEDGER_CHECKED,
  "order_money_entries.tax_owner": LEDGER_CHECKED,
  "order_money_entries.tax_ref": LEDGER_CHECKED,
  "order_money_entries.tax_txn": LEDGER_CHECKED,
  "order_money_entries.tender": LEDGER_CHECKED,
  "order_money_entries.tender_ref": LEDGER_CHECKED,
  // db/0831: a package's kind is one of three words; a variant's customs facts are digits and dots (an HS code) and two upper case letters (a country).
  "packages.kind": FIXED_LIST,
  // db/0833: a shipping label's direction, status and file format are each one of a few words.
  "shipping_accounts.billing_mode": FIXED_LIST,
  "shipping_accounts.mode": FIXED_LIST,
  "shipping_accounts.provider": FIXED_LIST,
  "shipping_accounts.status": FIXED_LIST,
  // db/0885: the wallet method's priority is primary or secondary (the Stripe references are never stored).
  "shipping_accounts.wallet_method_priority": FIXED_LIST,
  "shipping_label_ledger.billing_mode": FIXED_LIST,
  "shipping_label_ledger.currency": "a three-letter ISO currency code",
  "shipping_label_ledger.entry_type": FIXED_LIST,
  "shipping_labels.direction": FIXED_LIST,
  "shipping_labels.status": FIXED_LIST,
  "shipping_labels.format": FIXED_LIST,
  // db/0834: a webhook delivery's first-attempt response category is one of eleven engine labels.
  "webhook_deliveries.first_response_category": FIXED_LIST,
  // db/0875: a webhook subscription's payload format is either 'shopify' or 'archway_v1'.
  "webhook_subscriptions.payload_format": FIXED_LIST,
  "variants.hs_code": "a Harmonized System code: 4 to 12 digits, with dotted digit groups, by its CHECK",
  "variants.country_of_origin": "an ISO 3166 alpha-2 country code: two upper case letters, by its CHECK",
  "agent_checkouts.key_sha256": "the checkout credential's sha-256 hex digest",
  "agent_checkouts.protocol": FIXED_LIST,
  "agent_checkouts.status": FIXED_LIST,
  "agent_idempotency.request_hash": "a sha-256 hex digest of the request body",
  "agent_idempotency.status": FIXED_LIST,
  "agent_payment_attempts.status": FIXED_LIST,
  "balance_transactions.status": FIXED_LIST,
  "checkouts.agent_source": FIXED_LIST,
  "consent_records.schema": FIXED_LIST,
  "consent_records.action": FIXED_LIST,
  "consent_records.source": FIXED_LIST,
  "consent_records.consent_scope": FIXED_LIST,
  "consent_records.consent_model": FIXED_LIST,
  "config_apply_receipts.actor_kind": FIXED_LIST,
  "delegated_payment_tokens.outcome": FIXED_LIST,
  "function_runs.status": FIXED_LIST,
  "functions.api_type": FIXED_LIST,
  "functions.discount_classes": FIXED_LIST,
  "functions.target": FIXED_LIST,
  "functions.wasm_sha256": "a sha-256 hex digest of the WebAssembly module",
  "notification_template_versions.action": FIXED_LIST,
  "orders.agent_source": FIXED_LIST,
  "payouts.status": FIXED_LIST,
  "refund_lines.restock_type": FIXED_LIST,
  "returns.source": FIXED_LIST,
  "return_settlements.direction": FIXED_LIST,
  "return_settlements.method": FIXED_LIST,
  "return_settlements.status": FIXED_LIST,
  "customer_consents.opt_in_level": FIXED_LIST,
  "customer_invites.email_status": FIXED_LIST,
  "customer_merges.status": FIXED_LIST,
  "customers.sms_marketing_state": FIXED_LIST,
  "customers.sms_opt_in_level": FIXED_LIST,
  "fulfillment_events.status": FIXED_LIST,
  "fulfillment_holds.reason": FIXED_LIST,
  "fulfillment_orders.delivery_method": FIXED_LIST,
  "fulfillment_orders.request_status": FIXED_LIST,
  "inventory_adjustments.unavailable_name": FIXED_LIST,
  "local_delivery_zones.kind": FIXED_LIST,
  "purchase_orders.status": FIXED_LIST,
  "store_credit_entries.credit_kind": FIXED_LIST,
  "store_credit_entries.kind": FIXED_LIST,
  "local_delivery_zones.country": COUNTRY_CODE,
  "reconcile_findings.kind": FIXED_LIST,
  "reconcile_runs.started_by": "who started a Payments check run (the CHECK allows only 'cron' and 'owner'): a role word, not a name or an id",
  "reconcile_runs.status": FIXED_LIST,
  "apps.kind": FIXED_LIST,
  "checkout_settings.auto_fulfill": FIXED_LIST,
  "checkout_settings.shipping_phone": FIXED_LIST,
  "checkout_settings.contact_method": FIXED_LIST,
  "checkout_settings.full_name_requirement": FIXED_LIST,
  "checkout_settings.company_field": FIXED_LIST,
  "checkout_settings.address_line2_field": FIXED_LIST,
  "checkout_settings.sms_marketing_mode": FIXED_LIST,
  "privacy_settings.banner_position": FIXED_LIST,
  "privacy_settings.banner_theme": FIXED_LIST,
  "translations.resource_type": FIXED_LIST,
  "translations.locale": "a BCP-47 language tag (the CHECK allows a 2-3 letter language, a script and a region only): no words",
  "translations.source_digest": "a sha-256 hex digest of the translated field's source text (the CHECK allows only 64 hex characters): no words",
  "checkout_settings.order_actions": "exactly three named booleans (buyAgain, return, cancel), with no other keys or text",
  "custom_pixels.kind": FIXED_LIST,
  "custom_pixels.status": FIXED_LIST,
  "collections.sort_order": FIXED_LIST,
  "customer_account_settings.accounts": FIXED_LIST,
  "customer_consents.channel": FIXED_LIST,
  "customer_consents.state": FIXED_LIST,
  "disputes.kind": FIXED_LIST,
  "disputes.outcome": FIXED_LIST,
  "events.source": FIXED_LIST,
  "files.kind": FIXED_LIST,
  "fulfillments.shipment_status": FIXED_LIST,
  "fulfillments.status": FIXED_LIST,
  "gov_outcome_outbox.state": FIXED_LIST,
  "import_jobs.mode": FIXED_LIST,
  "import_jobs.status": FIXED_LIST,
  "import_runs.format": FIXED_LIST,
  "import_runs.source": FIXED_LIST,
  "inventory_shipments.status": FIXED_LIST,
  "inventory_transfers.status": FIXED_LIST,
  "markets.rounding": FIXED_LIST,
  "media.kind": FIXED_LIST,
  "menu_items.type": FIXED_LIST,
  "metafield_definitions.owner_type": FIXED_LIST,
  "metafield_definitions.customer_account_access": FIXED_LIST,
  "metafields.owner_type": FIXED_LIST,
  "metaobjects.status": FIXED_LIST,
  "order_discounts.kind": FIXED_LIST,
  "orders.hold_resolution": FIXED_LIST,
  "order_lines.tax_recovery_state": FIXED_LIST,
  "payment_attempts.status": FIXED_LIST,
  "product_recommendations.intent": FIXED_LIST,
  "publish_announcements.resource_type": FIXED_LIST,
  "selling_plans.adjustment_type": FIXED_LIST,
  "selling_plans.category": FIXED_LIST,
  "selling_plans.checkout_charge_type": FIXED_LIST,
  "selling_plans.fulfillment_trigger": FIXED_LIST,
  "selling_plans.remaining_balance_charge_trigger": FIXED_LIST,
  "order_payment_schedules.payment_terms_type": FIXED_LIST,
  "order_payment_schedules.status": FIXED_LIST,
  "selling_plans.billing_interval": FIXED_LIST,
  "selling_plans.delivery_interval": FIXED_LIST,
  "server_event_deliveries.status": FIXED_LIST,
  "shipping_rates.kind": FIXED_LIST,
  "shop_policies.kind": FIXED_LIST,
  "subscription_billing_attempts.status": FIXED_LIST,
  "subscription_contracts.billing_interval": FIXED_LIST,
  "subscription_contracts.delivery_interval": FIXED_LIST,
  "subscription_contracts.status": FIXED_LIST,
  "subscription_discounts.status": FIXED_LIST,
  "subscription_drafts.status": FIXED_LIST,
  "ucp_platforms.status": FIXED_LIST,
  "redacted_emails.email_sha256": HASH_EMAIL,
  "webhook_subscriptions.format": FIXED_LIST,
  "carts.status": FIXED_LIST,
  "checkouts.mode": FIXED_LIST,
  "checkouts.status": FIXED_LIST,
  "checkouts.tax_mode": FIXED_LIST,
  "discount_codes.applies_to": FIXED_LIST,
  "discount_codes.class": FIXED_LIST,
  "discount_codes.get_applies_to": FIXED_LIST,
  "discount_codes.kind": FIXED_LIST,
  "discount_codes.method": FIXED_LIST,
  "draft_orders.status": FIXED_LIST,
  "fulfillment_orders.status": FIXED_LIST,
  "gift_card_ledger.kind": FIXED_LIST,
  "gift_cards.code_sha256": HASH,
  "gift_cards.last_characters": TAIL,
  "customer_payment_methods.last4": "the last four digits of a saved card, shown as Shopify shows them (the CHECK allows exactly four): too short to be words about a person",
  "customer_payment_methods.revoked_reason": FIXED_LIST,
  "gift_cards.status": FIXED_LIST,
  "gov_receipts.decision": FIXED_LIST,
  "gov_receipts.event": FIXED_LIST,
  "gov_receipts.mode": FIXED_LIST,
  "gov_requests.approval": FIXED_LIST,
  "gov_requests.executor": FIXED_LIST,
  "gov_requests.status": FIXED_LIST,
  "inventory_adjustments.reason": FIXED_LIST,
  "inventory_reservations.status": FIXED_LIST,
  "order_edit_sessions.status": FIXED_LIST,
  "order_risk_assessments.risk_level": FIXED_LIST,
  "orders.financial_status": FIXED_LIST,
  "orders.fulfillment_status": FIXED_LIST,
  "orders.risk_level": FIXED_LIST,
  "orders.source": FIXED_LIST,
  "orders.status": FIXED_LIST,
  "payment_transactions.kind": FIXED_LIST,
  "payment_transactions.provider": FIXED_LIST,
  "payment_transactions.status": FIXED_LIST,
  "privacy_requests.kind": FIXED_LIST,
  "products.status": FIXED_LIST,
  "refunds.status": FIXED_LIST,
  "return_dispositions.disposition_type": FIXED_LIST,
  "return_lines.reason": FIXED_LIST,
  "returns.decline_reason": FIXED_LIST,
  "returns.status": FIXED_LIST,
  "shops.tax_mode": FIXED_LIST,
  "channel_publications.resource_type": FIXED_LIST,
  "channels.kind": FIXED_LIST,
  "shops.unit_system": FIXED_LIST,
  "shops.weight_unit": FIXED_LIST,
  "subscription_contracts.last_payment_status": FIXED_LIST,
  "tax_overrides.kind": FIXED_LIST,
  "tax_overrides.country_code": "ISO 3166-1 alpha-2 country code (^[A-Z]{2}$): cannot hold personal data",
  "variants.inventory_policy": FIXED_LIST,
};
// A column a CHECK ties to another (the default language is one of the market's languages) is planted together with it.
const HOLD_TIED = "hold_resolution = coalesce(hold_resolution, 'released'), hold_resolved_at = coalesce(hold_resolved_at, now())";
// A column whose CHECK allows letters, underscores and spaces and no digit (a status word) cannot hold CNRY<n>x. It is planted with n spelled in letters (0 is A, 1 is B and so on), which readCanaries reads back.
const spelled = (canary: string) => `CNRY${[...canary.slice(4, -1)].map((d) => "ABCDEFGHIJ"[Number(d)]).join("")}x`;
const TIED_PLANTS: Readonly<Record<string, (canary: string) => string>> = {
  "reconcile_findings.payment_provider": canary => `update base.cm__reconcile_findings set payment_provider = '${canary}', provider_account_id = gen_random_uuid(), merchant_account_id = gen_random_uuid()`,
  "subscription_drafts.payment_provider": canary => `update base.cm__subscription_drafts set payment_provider = '${canary}', provider_account_id = gen_random_uuid(), merchant_account_id = gen_random_uuid()`,
  "shops.tax_provider": canary => `update base.cm__shops set tax_provider = '${canary}', tax_account_id = gen_random_uuid()`,
  "fraud_evaluations.override_actor": (canary) => `update base.cm__fraud_evaluations set state = 'overridden', overridden_at = coalesce(overridden_at, now()), override_reason = coalesce(override_reason, 'seed'), override_actor = '${canary}' || md5(ctid::text)`,
  "fraud_evaluations.override_reason": (canary) => `update base.cm__fraud_evaluations set state = 'overridden', overridden_at = coalesce(overridden_at, now()), override_actor = coalesce(override_actor, 'seed'), override_reason = '${canary}' || md5(ctid::text)`,
  "shops.wallet_payment_provider": canary => `update base.cm__shops set wallet_payment_provider = '${canary}', wallet_payment_account_id = gen_random_uuid()`,
  "shops.default_payment_provider": canary => `update base.cm__shops set default_payment_provider = '${canary}', default_payment_account_id = gen_random_uuid()`,
  "shops.landed_cost_provider": canary => `update base.cm__shops set landed_cost_provider = '${canary}', landed_cost_account_id = gen_random_uuid()`,
  "checkouts.landed_cost_provider": canary => `update base.cm__checkouts set landed_cost_provider = '${canary}', landed_cost_account_id = gen_random_uuid()`,
  "orders.landed_cost_provider": canary => `update base.cm__orders set landed_cost_provider = '${canary}', landed_cost_account_id = gen_random_uuid()`,
  "landed_cost_operations.waived_by": canary => `insert into base.cm__landed_cost_operations (org_id, landed_cost_provider, landed_cost_account_id, operation_key, operation, request_digest, state, order_id, waived_by, waive_reason, waive_refund_id, dap_disclosed_at)
    select org_id, landed_cost_provider, landed_cost_account_id, 'waive:' || gen_random_uuid(), 'waive', 'seed', 'confirmed', gen_random_uuid(), '${canary}' || md5(ctid::text), 'seed', gen_random_uuid(), now()
    from base.cm__landed_cost_operations where operation <> 'waive' limit 1`,
  "landed_cost_operations.waive_reason": canary => `insert into base.cm__landed_cost_operations (org_id, landed_cost_provider, landed_cost_account_id, operation_key, operation, request_digest, state, order_id, waived_by, waive_reason, waive_refund_id, dap_disclosed_at)
    select org_id, landed_cost_provider, landed_cost_account_id, 'waive:' || gen_random_uuid(), 'waive', 'seed', 'confirmed', gen_random_uuid(), 'seed', '${canary}' || md5(ctid::text), gen_random_uuid(), now()
    from base.cm__landed_cost_operations where operation <> 'waive' limit 1`,
  "consent_records.region": (canary) => `update base.cm__consent_records set region = '${canary}'`,
  "discount_codes.countries": (canary) => `update base.cm__discount_codes set countries = array_append(countries, '${canary}') where kind = 'free_shipping'`,
  "balance_transactions.stripe_balance_transaction_id": (canary) => `update base.cm__balance_transactions set stripe_balance_transaction_id = 'txn_${canary}' || md5(ctid::text)`,
  "payouts.stripe_payout_id": (canary) => `update base.cm__payouts set stripe_payout_id = 'po_${canary}' || md5(ctid::text)`,
  "notification_templates.handle": (canary) => `update base.cm__notification_templates set handle = '${canary}' where handle = 'unlisted_probe'`,
  "notification_template_versions.handle": (canary) => `update base.cm__notification_template_versions set handle = '${canary}' where handle = 'unlisted_probe'`,
  "notification_ops_notices.handle": (canary) => `update base.cm__notification_ops_notices set handle = '${canary}' where handle = 'unlisted_probe'`,
  "reconcile_findings.commerce_status": (canary) => `update base.cm__reconcile_findings set commerce_status = '${spelled(canary)}'`,
  "reconcile_findings.stripe_status": (canary) => `update base.cm__reconcile_findings set stripe_status = '${spelled(canary)}'`,
  "markets.default_language": (canary) => `update base.cm__markets set default_language = '${canary}', languages = array_append(languages, '${canary}')`,
  // An order's hold resolution, who resolved it and the note are all null or all set (a CHECK), so each is planted with the others filled.
  "orders.hold_resolved_by": (canary) => `update base.cm__orders set ${HOLD_TIED}, hold_resolution_note = coalesce(hold_resolution_note, 'seed'), hold_resolved_by = '${canary}' || md5(ctid::text)`,
  // A customer's locale is a BCP 47 tag (a CHECK: 2 to 35 letters, digits and hyphens), too short for the canary with its row hash: planted as the bare canary, which the CHECK accepts.
  // A shop's permanent domain is a lower-case DNS hostname (a CHECK), unique across shops: planted as the lower-cased canary and the row hash, under myshopify.com.
  "shops.myshopify_domain": (canary) => `update base.cm__shops set myshopify_domain = lower('${canary}') || md5(ctid::text) || '.myshopify.com'`,
  "customers.locale": (canary) => `update base.cm__customers set locale = '${canary}'`,
  "orders.hold_resolution_note": (canary) => `update base.cm__orders set ${HOLD_TIED}, hold_resolved_by = coalesce(hold_resolved_by, 'seed'), hold_resolution_note = '${canary}' || md5(ctid::text)`,
};
// Values for a table whose CHECKs tie columns to a format or to each other, so the plain seed row below is refused (the first value of a fixed list is taken without one).
const SEED_VALUES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  subscription_cycle_batches: { items: "'[]'::jsonb" },
  agent_checkouts: { protocol: "'ucp'", key_sha256: "repeat('a', 64)" },
  agent_idempotency: { request_hash: "repeat('a', 64)" },
  balance_transactions: { stripe_balance_transaction_id: "'txn_seed'", currency: "'CAD'" },
  digital_assets: { byte_size: "1" },
  staged_uploads: { resource: "'BULK_MUTATION_VARIABLES'" },
  disputes: { stripe_dispute_id: "'dp_seed'", kind: "'chargeback'", currency: "'CAD'" },
  functions: { api_type: "'discounts'", target: "'cart.lines.discounts.generate.run'", wasm_bytes: "decode('00', 'hex')", wasm_sha256: "repeat('a', 64)", wasm_size_bytes: "1" },
  payouts: { stripe_payout_id: "'po_seed'", currency: "'CAD'", transactions_synced_at: "now()" },
  consent_records: { schema: "'archway.consent_record.v1'" },
  content_previews: { page_id: "gen_random_uuid()" },
  customer_account_clients: { redirect_uris: "'[]'::jsonb" },
  customer_merges: { status: "'completed'", removed_email: "'seed'" },
  local_delivery_zones: { country: "'CA'", postcodes: "'{A1A}'" },
  customer_consents: { channel: "'email'", state: "'subscribed'" },
  exchange_rates: { base_currency: "'USD'", quote_currency: "'CAD'", rate: "1", source: "'seed'" },
  import_runs: { source: "'shopify'", format: "'csv'" },
  landed_cost_accounts: { landed_cost_provider: "'zonos'" },
  inventory_transfers: { destination_location_id: "gen_random_uuid()" },
  product_recommendations: { recommended_product_id: "gen_random_uuid()" },
  payment_attempts: { stripe_payment_intent_id: "'pi_seed'", status: "'failed'", currency: "'CAD'" },
  redacted_emails: { email_sha256: "repeat('a', 64)" },
  shipping_accounts: { provider: "'easypost_managed'" },
  shipping_label_ledger: { currency: "'CAD'" },
  shipping_rates: { kind: "'flat'", zone_id: "gen_random_uuid()" },
  shipping_zones: { countries: "'{CA}'" },
  subscription_contracts: { status: "'cancelled'", stripe_subscription_id: "'sub_seed'" },
  subscription_billing_attempts: { stripe_invoice_id: "'in_seed'", status: "'failure'", currency: "'CAD'" },
  customer_payment_methods: { stripe_payment_method_id: "'pm_seed'", stripe_customer_id: "'cus_seed'", last4: "'4242'", exp_month: "8", exp_year: "2031" },
  // A draft holds a contract or the proposal of a new one (db/0741's CHECK); a contract's discount takes something off (db/0742).
  subscription_drafts: { proposal: "'{}'::jsonb" },
  subscription_discounts: { status: "'pending'", amount_minor: "1" },
  tax_overrides: { kind: "'shipping'", country_code: "'US'", collection_id: "NULL", rate_bp: "500" },
  // A translation of the seeded product, so GET /translations lists it under its resource.
  translations: { locale: "'fr'", source_digest: "repeat('0', 64)", resource_id: "(select id from base.cm__products order by legacy_id limit 1)" },
  ucp_platforms: { profile_url: "'https://seed.example/'", keys: "'[{}]'::jsonb" },
  url_redirects: { path: "'/seed'" },
  // A signed-out Admin session's id is 16 to 100 URL-safe characters (db/0760's CHECK).
  admin_session_revocations: { session_id: "'seed-session-id-0001'" },
  fraud_evaluations: { checkout_id: "gen_random_uuid()", hold_until_decision: "true" },
  taxonomy_attributes: { values: "'[]'::jsonb" },
  // A subscription plan has its intervals (db/0895's CHECK; they are nullable for a pre-order's fixed terms).
  selling_plans: { billing_interval: "'MONTH'", billing_interval_count: "1", delivery_interval: "'MONTH'", delivery_interval_count: "1" },
};
// Tables the crawl plants no row into, because nothing in the seed below makes one. Each is listed with the reason; the test fails on an empty table that is not here, and on an entry that is not empty.
const EMPTY_TABLES: Readonly<Record<string, string>> = {
  money_commands: "order money ledger step 1: the tables exist and nothing writes them yet (db/0723); step 2 adds the writers and a read, and removes this entry",
  order_money_entries: "order money ledger step 1: the tables exist and nothing writes them yet (db/0723); step 2 adds the writers and a read, and removes this entry",
};
// Tables with a plantable column that no admin route or webhook body shows the owner in this seed, with the reason. Listed by what the crawl measured; the test fails on a table that is not here
// and on an entry whose table is now read.
const NOT_ON_V1 = "measured: no admin v1 GET route or webhook body showed a canary from it. This crawl reads admin v1 only; whether Admin GraphQL, the Shopify REST routes or a buyer-facing route shows its rows is judged by their own tests (agent-read-leaks.test.ts, the schema guard), not here";
const UNREAD_TABLES: Readonly<Record<string, string>> = {
  reverse_deliveries: "Admin GraphQL reads the shipping metadata. Webhooks use their outbox snapshot, which this crawl checks separately.",
  return_dispositions: "Only the checked disposition enum is text. Admin GraphQL reads the rows and the warehouse webhook reads a separate outbox snapshot.",
  subscription_cycle_batches: "Only Admin GraphQL exposes a job id and completion state to its requester. Tested in admin-graphql/bulk-cycles.test.ts.",
  saved_searches: "Admin GraphQL only. Resource-specific scope, shop isolation and protected order searches are tested in admin-graphql/saved-searches.test.ts.",
  // BULKCODE1: a discount's bulk creations are read through Admin GraphQL (discountRedeemCodeBulkCreation), whose scope guard needs read_discounts. Its codes are also listed by GET /discounts/:id/redeem-codes.
  discount_redeem_code_bulk_creations: NOT_ON_V1,
  back_in_stock_subscriptions: "a shopper's address is returned only by GET /inventory/waitlist?includeSubscribers=true, and only to a reader with customer_pii (src/inventory/waitlist.test.ts proves an agent without it gets counts alone); the plain demand summary holds counts",
  backup_schedules: "GET /backups returns the schedule to an owner only (an agent key is refused 403); tested in src/shop/billing-and-agentic-backups.test.ts",
  channel_publications: "ids and flags only (no text column to plant a canary in); read on /channels/:id/publications and /products/:id/channels",
  staged_uploads: "no route reads a staged upload: its one signed link takes the file (POST /bulk-operations/:orgId/uploads/:id), and only the bulk worker reads it back, as the operation's creator; proven in src/bulk-operations/bulk-operations.test.ts",
  digital_download_grants: "GET /orders/:id/digital-grants lists a grant through its order, asset and order line, which the crawl's planted row does not join to; the route and its columns are tested in src/digital/digital-downloads.test.ts",
  admin_session_revocations: "the engine only asks whether a signed-out Admin session's row exists (src/governance/auth.ts); no route returns its columns",
  agent_checkouts: "buyer and cart data live on authenticated agent checkout routes, outside the admin API",
  agent_idempotency: "the checkout protocol's replay rows are internal and have no admin read",
  config_apply_receipts: "declarative config apply idempotency replay rows are internal and have no admin GET read",
  agent_payment_attempts: "settlement context and provider bookkeeping are internal and have no admin read",
  delegated_payment_tokens: "the delegated payment vault has no admin read",
  platform_apps: "deployment-wide first-party app registrations, read only on /admin/v1/platform with the platform credential; a shop sees its installed copy in cm__apps",
  console_bindings: "the Console store a shop signs in through (db/0849), read only on /admin/v1/platform/shops/:orgId/console-binding with the platform credential",
  module_action_results: "the module runner keeps its replay body internally; no admin read returns the stored row",
  module_deliveries: "module subscription delivery bookkeeping has no admin read",
  money_commands: "order money ledger step 1 (db/0723): nothing writes or reads the ledger yet, so no admin route or webhook shows these rows; step 2 adds the writers and a read",
  money_flags: "order money ledger step 1 (db/0723): nothing writes or reads the ledger yet, so no admin route or webhook shows these rows; step 2 adds the writers and a read",
  order_money_entries: "order money ledger step 1 (db/0723): nothing writes or reads the ledger yet, so no admin route or webhook shows these rows; step 2 adds the writers and a read",
  subscription_cycle_charges: "a billing cycle claimed with subscriptionBillingAttemptCreate is read only through the Admin GraphQL API (subscriptionBillingAttempt and the subscription_billing_attempts webhooks), which this crawl of GET routes does not reach; it holds the caller's idempotency key, a Stripe invoice id, Stripe's decline and no personal data",
  subscription_cycle_charge_attempts: "a retry of a claimed billing cycle (subscriptionBillingAttemptCreate with a new key) is read only through the Admin GraphQL API and the subscription_billing_attempts webhooks, which this crawl of GET routes does not reach; it holds the caller's idempotency key and Stripe's decline, and no personal data",
  subscription_discounts: "a contract's discount code is read only through the Admin GraphQL API (SubscriptionContract.discounts, SubscriptionDraft.discounts), which this crawl of GET routes does not reach; it holds the code, its value and the Stripe coupon id, and no personal data",
  subscription_drafts: "a subscription contract's draft is read only through the Admin GraphQL API (subscriptionDraft), which this crawl of GET routes does not reach; its note and custom attributes are redacted there by field name, as the contract's are",
  shop_cron_schedule: "cron dispatch records shop attempts internally. No admin route or webhook reads them",
  refund_lines: "restock_type is the only plantable column and the database pins it to three values",
  // PR #39's Stripe Tax bookkeeping for edits (db/0726, db/0729): the engine reads it to record and reverse tax, and reads only its amounts for a balance; no admin route or webhook returns its rows.
  order_edit_tax_payments: "Stripe Tax bookkeeping of an edit's payment (references, calculation and transaction ids, the reconciliation error); no admin route or webhook returns its rows",
  edit_tax_transfers: "Stripe Tax bookkeeping of a credit moved between edits (credit id, line reference, reversal id, error); no admin route or webhook returns its rows",
  // Check these tables with the same agent credentials.
  customer_emails: NOT_ON_V1,
  customer_invites: NOT_ON_V1,
  fulfillment_events: NOT_ON_V1,
  fulfillment_order_moves: NOT_ON_V1,
  auth_codes: NOT_ON_V1,
  cart_lines: NOT_ON_V1,
  taxonomy_attributes: "The category picker reads names and IDs only. Choice lists are served by Admin GraphQL.",
  delivery_customizations: "Private delivery settings belong to the installing app through Admin GraphQL.",
  payment_customizations: "Private registration data is available only to the installing app through Admin GraphQL.",
  cart_validations: "Private validation settings belong to the installing app through Admin GraphQL.",
  cart_transforms: "Registration fields are scoped to the installing app in Admin GraphQL. The v1 functions endpoint returns module metadata only.",
  carts: NOT_ON_V1,
  checkouts: NOT_ON_V1,
  consent_records: "POST /api/consent only appends audit records. No admin read or webhook returns them.",
  content_previews: NOT_ON_V1,
  customer_account_settings: NOT_ON_V1,
  gift_card_guesses: NOT_ON_V1,
  gov_outcome_outbox: NOT_ON_V1,
  gov_receipts: NOT_ON_V1,
  inventory_reservations: NOT_ON_V1,
  login_codes: NOT_ON_V1,
  media: NOT_ON_V1,
  order_gift_cards: NOT_ON_V1,
  payment_attempts: NOT_ON_V1,
  product_recommendations: NOT_ON_V1,
  payment_accounts: NOT_ON_V1,
  shipping_accounts: "GET /shipping/managed gives the managed account's mode, status and wallet time and priority, never its id at the provider",
  stripe_connect_states: NOT_ON_V1,
  paypal_connect_states: NOT_ON_V1,
  payment_consents: NOT_ON_V1,
  payment_merchant_accounts: NOT_ON_V1,
  payment_snapshots: NOT_ON_V1,
  provider_balance_transactions: "this fixture uses legacy finance ownership, so the mirror is not the read source",
  provider_finance_state: "the legacy owner supplies this fixture's balance",
  provider_operations: NOT_ON_V1,
  store_credit_holds: "internal checkout store-credit tender holds (db/0873); no admin route or webhook returns its rows",
  provider_payouts: "this fixture reads payouts from the legacy finance owner",
  tax_accounts: NOT_ON_V1,
  tax_operations: NOT_ON_V1,
  landed_cost_accounts: NOT_ON_V1,
  landed_cost_quotes: NOT_ON_V1,
  landed_cost_operations: NOT_ON_V1,
  fraud_accounts: NOT_ON_V1,
  fraud_evaluations: NOT_ON_V1,
  fraud_operations: NOT_ON_V1,
  provider_events: NOT_ON_V1,
  publish_announcements: NOT_ON_V1,
  reconcile_runs: NOT_ON_V1,
  redacted_emails: NOT_ON_V1,
  refund_plans: NOT_ON_V1,
  server_event_deliveries: NOT_ON_V1,
  shipping_rates: NOT_ON_V1,
  shop_settings: NOT_ON_V1,
  shopify_import_records: NOT_ON_V1,
  staff_preferences: NOT_ON_V1,
  subscription_billing_attempts: NOT_ON_V1,
  subscription_skips: NOT_ON_V1,
  orgs: NOT_ON_V1,
  abandoned_checkout_ops: NOT_ON_V1,
};
// Topics the agent subscribes to that deliver no body in the seed below, with the reason.
const NOT_SEEDED = "no step of the seed below makes it happen: the test checks the outbox holds no row for it, so a body that failed to render is not hidden here";
const NO_BODY: Readonly<Record<string, string>> = {
  "disputes/create": NOT_SEEDED,
  "disputes/update": NOT_SEEDED,
  "customers/enable": NOT_SEEDED,
  // db/0884: notices a person asks for one at a time; the seed asks for none.
  "customers/contacted": NOT_SEEDED,
  "customers/email_changed": NOT_SEEDED,
  "orders/link_sent": NOT_SEEDED,
  "orders/payment_reminder": NOT_SEEDED,
  "gift_cards/receipt": NOT_SEEDED,
  "orders/status_links_revoked": NOT_SEEDED,
  "returns/receive": NOT_SEEDED,
  "returns/restock": NOT_SEEDED,
  "checkouts/payment_failed": NOT_SEEDED,
  "checkouts/abandoned": NOT_SEEDED,
  // Fulfilment order and customer topics: this seed does not move, hold, reschedule, merge, comment on or delete anything yet.
  // Their bodies are not read as an agent here until it does; each is a place to look for personal data (a merged-away address, a hold's notes), so this is a gap of the crawl, not a finding.
  // placed_on_hold is not on this list: the hold placed below sends it.
  "fulfillment_orders/hold_released": NOT_SEEDED,
  // T2 fulfilment: a cancellation request and a close come after a request the seed leaves accepted; their bodies are proven hidden in src/fulfillment/cancellation-and-adjustments.test.ts.
  "fulfillment_orders/cancellation_request_submitted": NOT_SEEDED,
  "fulfillment_orders/cancellation_request_accepted": NOT_SEEDED,
  "fulfillment_orders/cancellation_request_rejected": NOT_SEEDED,
  "fulfillment_orders/fulfillment_service_failed_to_complete": NOT_SEEDED,
  "fulfillment_orders/rescheduled": NOT_SEEDED,
  "customers/merge": NOT_SEEDED,
  "customers/comment_added": NOT_SEEDED,
  "customers/delete": NOT_SEEDED,
};
// The crawl must keep reaching the routes that leaked before; fewer answering routes means the setup broke, not that the data is safe.
const ROUTES_FLOOR = 90;
const MUST_CRAWL = ["/orders/:idOrNumber/invoice", "/finance/transactions", "/functions/:functionId/runs", "/notifications/:handle", "/orders/:idOrNumber", "/customers/:customerId", "/approvals", "/approvals/:id", "/orders/:idOrNumber/timeline", "/orders/:idOrNumber/comments", "/returns/:returnId"];

let t: Awaited<ReturnType<typeof testDatabase>>;
let app: Json; let orgId = ""; let owner = ""; let agent = "";
const agentTopics: string[] = [];

const call = async (key: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res: Response = await app.request(`/admin/v1/orgs/${orgId}${path}`, {
    method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "idempotency-key": randomUUID(), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, text: await res.text() };
};
const ok = async (label: string, r: Promise<{ status: number; text: string }>) => {
  const { status, text } = await r;
  assert.ok(status < 300, `setup ${label}: ${status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as Json;
};

before(async () => {
  setLogSink(() => {});
  t = await testDatabase("agentreads");
  const shop = await seedShop(t.db, { stockA: 50 });
  orgId = shop.orgId;
  const stripe = new FakeStripe();
  const finance = new FakeFinance();
  app = await createApp(t.db, fakeDeps(stripe), {
    admin: { ...adminDepsFromEnv({}), finance }, outbox: outboxDepsFromEnv({}), email: emailDepsFromEnv({}),
    events: { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false },
  } as Json);
  const staff = await createKey(t.db, { orgId, kind: "person", role: "staff", display: "Sam Staff" });
  owner = (await createKey(t.db, { orgId, kind: "person", role: "owner", display: "Olive Owner" })).key;
  const agentKey = await createKey(t.db, { orgId, kind: "agent", display: "Ops Agent", onBehalfOf: staff.id });
  agent = agentKey.key;
  await ok("finance permission", call(owner, "POST", `/keys/${agentKey.id}/scopes`, { scope: "finance" }));
  await t.pool.query("insert into base.cm__finance_state (org_id, synced_at, attempted_at, last_error) values ($1, now(), now(), 'provider diagnostic')", [orgId]);

  // Webhooks first, so every event below fans out to them: the owner's address gets one topic (proof that deliveries carry the canaries), the agent's address every topic that carries order,
  // draft, customer, refund, fulfilment, return, checkout, dispute or gift card data (each asked for by the agent and approved by a person), and a failing address one, for last_error.
  const subscribe = async (key: string, uri: string, topic: string) => {
    const asked = await call(key, "POST", "/webhooks", { topic, webhookSubscription: { uri } });
    if (asked.status === 202) assert.equal((await call(owner, "POST", `/approvals/${JSON.parse(asked.text).requestId}/approve`, {})).status, 200);
    else assert.equal(asked.status, 201, `subscribe ${topic}: ${asked.text.slice(0, 200)}`);
  };
  await subscribe(owner, "https://owner-sink.example/hook", "orders/create");
  for (const topic of TOPICS.filter((x) => /^(?:orders|draft_orders|customers|refunds|fulfillments|fulfillment_orders|returns|reverse_|checkouts|disputes|order_transactions|gift_cards|carts)/.test(x) && !/^customers\/(?:data_request|redact)$/.test(x))) { await subscribe(agent, "https://agent-sink.example/hook", topic); agentTopics.push(topic); }
  await subscribe(agent, "https://failing-sink.example/hook", "orders/create");

  // Give the warehouse its own order so the open return cannot block the edit session on o2.
  const placed: Json[] = [];
  for (let i = 1; i <= 5; i++) {
    const email = `buyer${i}@example.com`;
    const co = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 3 }, { variant: shop.B, quantity: 1 }], [], email);
    const event = stripeEvent("checkout.session.completed", sessionObject({ checkoutId: co.checkout.id, orgId, sessionId: co.sessionId, amountTotal: Number(co.checkout.totalMinor), email, paymentIntent: `pi_agentreads_${i}` }));
    assert.equal((await deliver(app, orgId, event)).status, 200);
    placed.push((await t.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.stripeCheckoutSessionId, co.sessionId))))[0]);
  }
  const [o1, o2, o3, o4, warehouse] = placed;
  // Another order buys a gift card product, so order_gift_cards holds a row (the code the buyer is sent). A moves to a product of its own; B's is the gift card.
  const hat = randomUUID();
  await t.pool.query("insert into base.cm__products (org_id, id, legacy_id, handle, title) values ($1, $2, 101, 'hat', 'Hat')", [orgId, hat]);
  await t.pool.query("update base.cm__variants set product_id = $3 where org_id = $1 and id = $2", [orgId, shop.A.id, hat]);
  await t.pool.query("update base.cm__products set is_gift_card = true where org_id = $1 and id = (select product_id from base.cm__variants where org_id = $1 and id = $2)", [orgId, shop.B.id]);
  {
    const co = await beginCheckout(app, shop, stripe, [{ variant: shop.B, quantity: 1 }], [], "gift.buyer@example.com");
    assert.equal((await deliver(app, orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: co.checkout.id, orgId, sessionId: co.sessionId, amountTotal: Number(co.checkout.totalMinor), email: "gift.buyer@example.com", paymentIntent: "pi_agentreads_gift" })))).status, 200);
  }
  const line = async (o: Json) => (await t.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, o.id))))[0];
  const [c1] = await t.db.select().from(customers).where(and(eq(customers.orgId, orgId), eq(customers.id, o1.customerId)));
  const address = { firstName: "Ada", lastName: "Lovelace", address1: "12 Analytical Row", city: "Toronto", provinceCode: "ON", countryCode: "CA", zip: "M5V 2T6", phone: "+15550001111" };

  // A row in every table a person or an agent writes to in ordinary work. Free text has a space in it: the canary replaces text with a space, not enums.
  await ok("refund", call(owner, "POST", `/orders/${o1.number}/refunds`, { amountMinor: 100, reason: "customer said it arrived late" }));
  await ok("data request", call(owner, "POST", `/customers/${c1.id}/privacy/data-request`, { by: "Olive at the desk", reason: "asked by email for a copy" }));
  await ok("order note", call(owner, "PATCH", `/orders/${o1.number}`, { note: "leave at the side door", tags: ["vip customer"] }));
  await ok("comment", call(owner, "POST", `/orders/${o1.number}/comments`, { message: "called the buyer about the delay" }));
  const ret = await ok("return", call(owner, "POST", `/orders/${o3.number}/returns`, { returnLineItems: [{ lineItemId: (await line(o3)).id, quantity: 1, returnReason: "OTHER", customerNote: "the box was crushed", returnReasonNote: "crushed in transit" }] }));
  await ok("return decline", call(owner, "POST", `/returns/${ret.return?.id ?? ret.id}/decline`, { declineReason: "OTHER", declineNote: "outside the return window" }));
  const asked = await ok("return request", call(owner, "POST", `/orders/${o1.number}/returns`, { returnLineItems: [{ lineItemId: (await line(o1)).id, quantity: 1, returnReason: "OTHER", customerNote: "wrong colour sent" }] }));
  await ok("cancel", call(owner, "POST", `/orders/${o4.number}/cancel`, { reason: "customer", restock: true, by: "Olive at the desk", note: "buyer changed their mind" }));
  const draft = await ok("draft", call(owner, "POST", `/draft-orders`, { email: "draft.buyer@example.com", note: "phone order from Ada", shippingAddress: address, billingAddress: address, lineItems: [{ variantId: shop.A.id, quantity: 1 }, { title: "gift wrap by hand", originalUnitPrice: "5.00", quantity: 1 }] }));
  const card = await ok("gift card", call(owner, "POST", `/gift-cards`, { initialValue: "25.00", note: "for Ada's birthday" }));
  await ok("free shipping discount", call(owner, "POST", "/discounts", { method: "automatic", title: "Free to CA", kind: "free_shipping", countries: ["CA"], maxShippingMinor: 2000 }));
  const codes = await ok("code discount", call(owner, "POST", "/discounts", { code: "AGENTS", kind: "percentage", percentOff: 5 }));
  await ok("bulk codes", call(owner, "POST", `/discounts/${codes.id}/redeem-codes`, { codes: ["AGENTS-ONE", "AGENTS-TWO"] }));
  const grace = await ok("customer", call(owner, "POST", `/customers`, { firstName: "Grace", lastName: "Hopper", email: "grace@example.com", phone: "+15550002222",
    smsMarketingConsent: { marketingState: "SUBSCRIBED", marketingOptInLevel: "SINGLE_OPT_IN" }, note: "prefers phone calls", tags: ["wholesale buyer"], addresses: [address] }));
  const tryCall = (method: string, path: string, body: unknown) => call(owner, method, path, body).catch(() => undefined);
  // A fulfilment in two steps (partial, then the rest) and a return taken through approve, receive and close, so the topics they emit send the agent a body too.
  {
    const lines: Json[] = await t.db.select().from(orderLines).where(and(eq(orderLines.orgId, orgId), eq(orderLines.orderId, o2.id)));
    const first = lines[0]!;
    const part = await tryCall("POST", `/orders/${o2.number}/fulfillments`, { lineItems: [{ lineItemId: first.id, quantity: 1 }], trackingNumber: "TRK-1", trackingCompany: "UPS" }).then((r) => r && JSON.parse(r.text)).catch(() => undefined);
    const fid = part?.fulfillment?.id ?? part?.id;
    if (fid) await tryCall("PATCH", `/fulfillments/${fid}`, { trackingNumber: "TRK-2", expectedVersion: part?.fulfillment?.version ?? part?.version ?? 1 });
    await tryCall("POST", `/orders/${o2.number}/fulfillments`, { lineItems: lines.map((l) => ({ lineItemId: l.id, quantity: l === first ? l.quantity - 1 : l.quantity })).filter((l) => l.quantity > 0) });
    const opened = await ok("open return", call(owner, "POST", `/orders/${o2.number}/returns/create`, {
      returnLineItems: [{ lineItemId: first.id, quantity: 1, returnReason: "OTHER", customerNote: "no longer needed" }],
    }));
    await ok("cancel return", call(owner, "POST", `/returns/${opened.return.id}/cancel`, {}));
  }
  {
    await ok("ship to buyer", call(owner, "POST", `/orders/${warehouse.number}/fulfillments`, {}));
    const { dispose, ship, remove } = await openReverseFulfillment(app, owner, `gid://shopify/Order/${warehouse.legacyId}`, 2, { restockingPercent: 10, shipping: "1.25" });
    assert.equal(await remove(1), 1);
    await ship({ number: "1Z999AA10123456784", url: "https://returns.example.com/tracking/1Z999AA10123456784" }, "https://returns.example.com/label.pdf");
    await dispose({ dispositionType: "MISSING", quantity: 1 });
  }
  {
    const rid = asked.return?.id ?? asked.id;
    for (const step of ["approve", "receive", "restock", "close"]) await tryCall("POST", `/returns/${rid}/${step}`, {});
    await ok("reopen return", call(owner, "POST", `/returns/${rid}/reopen`, {}));
    await ok("close reopened return", call(owner, "POST", `/returns/${rid}/close`, {}));
  }
  // A charge started before the exchange fence can still finish. Seed that historical state without bypassing any write route.
  {
    const returnId = asked.return?.id ?? asked.id;
    const original = await line(o1);
    const settlementId = randomUUID();
    const sessionId = "cs_test_existing_exchange";
    await t.pool.query(`insert into base.cm__return_exchange_lines
      (org_id, id, return_id, order_id, variant_id, product_id, product_title, variant_title, sku, quantity, unit_price_minor, discount_description, currency)
      values ($1, gen_random_uuid(), $2, $3, $4, $5, 'Exchange product', 'Exchange variant', 'EXCHANGE', 1, 1000, 'Courtesy to buyer', 'CAD')`,
    [orgId, returnId, o1.id, original.variantId, original.productId]);
    await t.pool.query(`insert into base.cm__return_settlements
      (org_id, id, return_id, order_id, direction, method, status, amount_minor, currency, stripe_checkout_session_id, payment_url, error_message)
      values ($1, $2, $3, $4, 'charge', 'payment_link', 'pending', 100, 'CAD', $5, 'https://pay.example.test/exchange', 'Provider diagnostic for the buyer')`,
    [orgId, settlementId, returnId, o1.id, sessionId]);
    const paid = stripeEvent("checkout.session.completed", {
      id: sessionId, object: "checkout.session", payment_status: "paid", amount_total: 100, currency: "cad", payment_intent: "pi_existing_exchange",
      metadata: { org_id: orgId, order_id: o1.id, return_id: returnId, return_settlement_id: settlementId, env: "test", host: "archway.test" },
    });
    assert.equal((await deliver(app, orgId, paid)).status, 200);
  }
  // A line whose original tax could not be matched (PR #39: a renewal invoice that lists no lines puts it in review), cleared by a person with a reason, so
  // orders/line_tax_review_cleared sends the agent a body with that reason in it. The review state is seeded; the clear goes through the route.
  {
    const reviewed = await line(o2);
    await t.pool.query("update base.cm__order_lines set tax_recovery_state = 'review' where org_id = $1 and id = $2", [orgId, reviewed.id]);
    await ok("clear line tax review", call(owner, "POST", `/orders/${o2.id}/lines/${reviewed.id}/clear-tax-review`, { taxMinor: 0, reason: "read the tax off the paper invoice" }));
  }
  // A few more owner actions, so the topics they emit send the agent a body too. Each is tried and not asserted: NO_BODY says which topic the seed still does not reach.
  const idOf = (r: Json, key: string): { id: string; version: number } => { const x = r[key] ?? r; return { id: x.id ?? x.uuid, version: x.version ?? 1 }; };
  { const g = idOf(card, "giftCard"); await tryCall("PATCH", `/gift-cards/${g.id}`, { note: "for Ada, updated", expectedVersion: g.version }); await tryCall("POST", `/gift-cards/${g.id}/disable`, { expectedVersion: g.version + 1 }); }
  { const cu = idOf(grace, "customer"); await tryCall("PATCH", `/customers/${cu.id}`, { tags: ["wholesale buyer", "returning"], expectedVersion: cu.version }); await tryCall("POST", `/customers/${cu.id}/marketing-consent`, { state: "subscribed" }); }
  { const dr = idOf(draft, "draftOrder"); await tryCall("PATCH", `/draft-orders/${dr.id}`, { note: "phone order from Ada, updated", expectedVersion: dr.version }); }
  { const spare = idOf(await call(owner, "POST", `/draft-orders`, { email: "spare@example.com", lineItems: [{ title: "spare item", originalUnitPrice: "1.00", quantity: 1 }] }).then((r) => JSON.parse(r.text)).catch(() => ({})), "draftOrder"); if (spare.id) await tryCall("DELETE", `/draft-orders/${spare.id}`, { expectedVersion: spare.version }); }
  await ok("import", call(owner, "POST", `/orders/import`, { sourceIdentifier: "legacy shop 1", name: "#9911", email: "imported@example.com", currency: "CAD", processedAt: "2026-11-01T00:00:00Z", financialStatus: "PAID", note: "imported from the old shop", totalMinor: 1000, shippingAddress: address, lineItems: [{ title: "old shop item", quantity: 1, priceMinor: 1000 }] }));
  // A hold placed through the real route and left open, so fulfillment_holds holds a row the routes list and fulfillment_orders/placed_on_hold sends a body. The hold's handle and external id are
  // strings the caller types and heldBy is the requester's display name: an agent without customer_pii must read none of them.
  {
    const fos = await ok("fulfilment orders", call(owner, "GET", `/orders/${o3.number}/fulfillment-orders`));
    await ok("hold", call(owner, "POST", `/fulfillment-orders/${fos.fulfillmentOrders[0].id}/hold`, { reason: "OTHER", reasonNotes: "the buyer asked us to wait", handle: "hold-for-the-buyer", externalId: "ext-hold-1" }));
  }
  // A fulfilment service with a token in its callback URL, and an order's fulfilment order moved to it and taken through submit, reject, submit and
  // accept, each with words a person typed: the crawl reads the service routes and the fulfillment_orders/moved and fulfillment_request_* bodies as the
  // agent (GATE-SHIPPING-S2B M1, M2).
  {
    const service = (await ok("fulfilment service", call(owner, "POST", "/fulfillment-services", { name: "Crawl 3PL", callbackUrl: "https://3pl-sink.example/hook?token=crawl secret token" }))).fulfillmentService;
    const co = await beginCheckout(app, shop, stripe, [{ variant: shop.A, quantity: 1 }], [], "threepl.buyer@example.com");
    assert.equal((await deliver(app, orgId, stripeEvent("checkout.session.completed", sessionObject({ checkoutId: co.checkout.id, orgId, sessionId: co.sessionId, amountTotal: Number(co.checkout.totalMinor), email: "threepl.buyer@example.com", paymentIntent: "pi_agentreads_3pl" })))).status, 200);
    const [o6] = await t.db.select().from(orders).where(and(eq(orders.orgId, orgId), eq(orders.stripeCheckoutSessionId, co.sessionId)));
    const [fo] = (await ok("3pl fulfilment orders", call(owner, "GET", `/orders/${o6.number}/fulfillment-orders`))).fulfillmentOrders;
    const moved = (await ok("move to 3pl", call(owner, "POST", `/fulfillment-orders/${fo.id}/move`, { newLocationId: service.locationId, force: true }))).movedFulfillmentOrder;
    const request = `/fulfillment-orders/${moved.id}/fulfillment-request`;
    await ok("submit request", call(owner, "POST", request, { message: "please gift wrap for the buyer", notifyCustomer: false }));
    await ok("reject request", call(owner, "POST", `${request}/reject`, { reason: "OTHER", message: "the buyer's street is not on our map" }));
    await ok("resubmit request", call(owner, "POST", request, { message: "the buyer confirmed the street by phone" }));
    await ok("accept request", call(owner, "POST", `${request}/accept`, { message: "packing it for the buyer today" }));
  }
  const session = await ok("edit session", call(owner, "POST", `/orders/${o2.number}/edit-sessions`, {}));
  const sessionId = session.calculatedOrder?.id ?? session.id ?? session.session?.id;
  await ok("edit item", call(owner, "POST", `/edit-sessions/${sessionId}/custom-items`, { title: "engraving by hand", price: { amount: "5.00", currencyCode: "CAD" }, quantity: 1, requiresShipping: false, taxable: false }));
  await ok("edit commit", call(owner, "POST", `/edit-sessions/${sessionId}/commit`, { staffNote: "buyer asked to change it", notifyCustomer: false }));
  // The Payments check, through its real routes: Stripe lists two payments that no order owns, so the run makes two findings. An owner then closes one by hand with a reason, so the table holds
  // an open finding (the list shows it), a dismissed one (who closed it, their name and their words) and a run row (who started it). The dismissal's words and name are what the crawl looks for below.
  for (const n of [1, 2]) {
    const paid = sessionObject({ checkoutId: randomUUID(), orgId, sessionId: `cs_nobody_${n}`, amountTotal: 900 * n, paymentIntent: `pi_nobody_${n}` });
    stripe.listedSessions.push({ ...paid, metadata: { ...paid.metadata, archway_env: "test", archway_host: "archway.test" }, status: "complete", created: Math.floor(Date.now() / 1000) });
  }
  await ok("payments check run", call(owner, "POST", "/payments-check/run", {}));
  {
    const found = (await ok("payments check", call(owner, "GET", "/payments-check"))).findings as Json[];
    assert.ok(found.length >= 2, `the Payments check made ${found.length} findings; the crawl needs an open one and one to dismiss`);
    await ok("dismiss", call(owner, "POST", `/payments-check/findings/${found[0].id}/dismiss`, { reason: "checked in the Stripe dashboard with the buyer" }));
  }
  // A custom pixel, so the crawl plants its columns.
  await ok("custom pixel", call(owner, "POST", "/custom-pixels", { name: "Crawl pixel", code: "analytics.subscribe('all_events', function () {});", allowedDomains: ["collect.example.com"], cookieNames: ["_crawl"] }));
  // A named checkout link, so the crawl plants its columns and the list and single reads return them.
  await ok("checkout link", call(owner, "POST", "/checkout-links", { slug: "crawl-link", title: "Crawl link", lines: [{ variantLegacyId: "1", quantity: 1 }], discountCode: "CRAWL", note: "crawl note", attributes: [{ key: "creator", value: "crawl" }], tags: ["crawl"] }));
  // A synonym group and a boost rule, so the crawl plants their columns and the list reads return them.
  await ok("search synonym", call(owner, "POST", "/search/synonyms", { name: "Crawl synonyms", terms: ["crawlone", "crawltwo"] }));
  const [{ id: pinnedProduct }] = (await t.pool.query("select id from base.cm__products where org_id = $1 order by legacy_id limit 1", [orgId])).rows;
  await ok("search boost", call(owner, "POST", "/search/boosts", { query: "crawl query", productIds: [pinnedProduct] }));
  // Keep a catalogued handle reachable while separately planting each table's unconstrained handle column.
  for (const handle of ["order_confirmation", "unlisted_probe"]) {
    await t.pool.query("insert into base.cm__notification_templates (org_id, handle, subject, body, updated_by) values ($1, $2, 'custom subject', 'retained body', 'template author')", [orgId, handle]);
    await t.pool.query("insert into base.cm__notification_template_versions (org_id, id, handle, version, action, enabled, subject, body, changed_by) values ($1, gen_random_uuid(), $2, 1, 'update', true, 'saved subject', 'saved body', 'template author')", [orgId, handle]);
    await t.pool.query("insert into base.cm__notification_ops_notices (org_id, id, handle, outbox_id, error_message) select $1, gen_random_uuid(), $2, id, 'RENDER_ERROR: fixed notice' from base.cm__outbox where org_id = $1 limit 1", [orgId, handle]);
  }
  // Requests an agent asks for and a person has not decided: the approvals routes echo their params.
  for (const [path, body] of [[`/orders/${o2.number}/refunds`, { amountMinor: 50, reason: "agent thinks it was damaged" }], [`/orders/${o2.number}/comments`, { message: "agent spoke to the buyer" }]] as const) {
    assert.equal((await call(agent, "POST", path, body, { "x-archway-approval": "required" })).status, 202);
  }
});
after(async () => { await t?.drop(); });

test("finance read scope does not permit final evidence or Connect verification", async () => {
  for (const path of ["/finance/disputes/dp_seed/evidence", "/payments/stripe-connect/verify", "/payments/paypal-connect/verify"]) {
    assert.equal((await call(agent, "POST", path, {})).status, 403);
  }
});

test("an agent without customer_pii reads only the columns agent-readable.ts lists", async () => {
  // A canary per column: CNRY<n>x, where n is the column's place in this list. A text column holds it with the row's ctid hash after it; a JSON column holds
  // CNRY<n>x<path>~ at each string inside it, the path written like draft_orders.lines[].title's `lines[].title`.
  const columns: { table: string; column: string; type: string }[] = (await t.pool.query(`
    select c.table_name as table, c.column_name as column, c.udt_name as type from information_schema.columns c
    join information_schema.tables tb on tb.table_schema = c.table_schema and tb.table_name = c.table_name and tb.table_type = 'BASE TABLE'
    where c.table_schema = 'base' and c.is_generated = 'NEVER' and c.udt_name = any($1) order by 1, 2`, [PLANTED_TYPES])).rows;
  const refused: string[] = [];
  const named = (n: number) => { const c = columns[n]; return `${c.table.replace(/^cm__/, "")}.${c.column}`; };
  const KEYISH = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-|\d{4}-\d{2}-\d{2}|-?\d+(?:\.\d+)?$)/i;
  const deep = (value: unknown, n: number, path: string): unknown => {
    if (typeof value === "string") return KEYISH.test(value) ? value : `CNRY${n}x${path}~`;
    if (Array.isArray(value)) return value.map((v) => deep(v, n, `${path}[]`));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deep(v, n, `${path ? `${path}.` : ""}${k.replace(/[^A-Za-z0-9_-]/g, "_")}`)]));
    return value;
  };
  // Triggers off for the planting: the ledgers' append-only and immutable-column guards would refuse a canary in their free text (an edit's note, a receipt's note).
  // Two phases: the columns that route a webhook (its topic, address, filter and fields, the delivery rows) are planted after the webhooks are sent, or nothing would be sent.
  const routing = (c: { table: string; column: string }) => /^(?:cm__)?(?:webhook_subscriptions|webhook_deliveries)$/.test(c.table) || (/^(?:cm__)?outbox$/.test(c.table) && c.column === "topic");
  const plant = async (later: boolean) => {
    const planter = await t.pool.connect();
    try {
      await planter.query("set session_replication_role = replica");
      for (const [n, c] of columns.entries()) {
        // Planted by type, whatever the column is called: the key columns are uuid or bigint and are not in this list. Only the tables that hold credentials are left out.
        if (NOT_PLANTED.test(c.table) || routing(c) !== later) continue;
        const at = `base."${c.table}"`, col = `"${c.column}"`, canary = `CNRY${n}x`;
        let last: Error | undefined;
        // A plant that changes no row planted nothing: the column is as unseen as if the database had refused it. Only a fill of the nulls (`rowsOptional`) may find none to fill.
        const attempt = async (sql: string, params: unknown[] = [], rowsOptional = false) => {
          last = await planter.query(sql, params).then((done) => (done.rowCount === 0 && !rowsOptional ? new Error("the plant changed no row") : undefined), (error: Error) => error);
          return !last;
        };
        if (named(n) === "orders.checkout_experiments" || named(n) === "checkouts.checkout_experiments") {
          // Experiment values are identifiers. The ordinary JSON path suffix contains a forbidden tilde.
          await attempt(`update ${at} set ${col} = $1::jsonb`, [JSON.stringify({ example: canary })]);
        } else if (named(n) === "checkout_blocks.blocks") {
          // The configuration reader expects valid placements, even for a test shop.
          const block = {
            id: "sample", slot: "before_pay_button", order: 1, enabled: true, type: "quote_card",
            quote: `${canary}[].quote~`, attribution: `${canary}[].attribution~`,
          };
          await attempt(`update ${at} set ${col} = $1::jsonb`, [JSON.stringify([block])]);
        } else if (c.type === "jsonb") {
          // Every string inside the value, then one new top-level key on each object and each object of an array, to see a shape rule that lets an unknown key through.
          const rows: { ctid: string; v: unknown }[] = (await planter.query(`select ctid::text as ctid, ${col} as v from ${at} where ${col} is not null`)).rows;
          for (const r of rows) await planter.query(`update ${at} set ${col} = $1::jsonb where ctid = $2::tid`, [JSON.stringify(deep(r.v, n, "")), r.ctid]);
          // A column that is null on every row holds nothing to label, so a canary object goes in (an array, when the column's CHECK wants one): a null column is a column a route can still be made to fill.
          if (!(await attempt(`update ${at} set ${col} = $1::jsonb where ${col} is null`, [JSON.stringify({ cnryText: `${canary}cnryText~` })], true))) await attempt(`update ${at} set ${col} = $1::jsonb where ${col} is null`, [JSON.stringify([`${canary}~`])], true);
          await attempt(`update ${at} set ${col} = case jsonb_typeof(${col}) when 'object' then ${col} || $1::jsonb
               when 'array' then (select coalesce(jsonb_agg(case jsonb_typeof(e) when 'object' then e || $1::jsonb else e end), '[]') from jsonb_array_elements(${col}) e) else ${col} end where ${col} is not null`, [JSON.stringify({ cnryText: `${canary}~` })], true);
        } else if (TIED_PLANTS[`${c.table.replace(/^cm__/, "")}.${c.column}`]) await attempt(TIED_PLANTS[`${c.table.replace(/^cm__/, "")}.${c.column}`]!(canary));
        else if (c.type === "_text") await attempt(`update ${at} set ${col} = array_append(coalesce(${col}, '{}'), '${canary}')`);
        else {
          // As written, then on the rows that hold a value (a CHECK may tie a note to its status), then in lower case and in upper case (an email's CHECK, a discount code's).
          // Then behind a prefix a format CHECK wants (a path, an https address), so a column held to a format and not to a list is planted too.
          const variants = ["", "/", "https://"].flatMap((prefix) => [canary, canary.toLowerCase(), canary.toUpperCase()].flatMap((v) => [`update ${at} set ${col} = '${prefix}${v}' || md5(ctid::text)`, `update ${at} set ${col} = '${prefix}${v}' || md5(ctid::text) where ${col} is not null`, `update ${at} set ${col} = '${prefix}${v}' || upper(md5(ctid::text)) where ${col} is not null`]));
          for (const sql of variants) if (await attempt(sql)) break;
        }
        if (last) refused.push(`${named(n)}: ${last.message}`);
      }
    } finally {
      await planter.query("reset session_replication_role").finally(() => planter.release());
    }
  };
  // A table the seed above never wrote a row to gets one now, of the plainest values its NOT NULL columns take, so the crawl plants into it and the routes can be made to read it. The row
  // is written the way the planting is (triggers off), because it is not a business row: it is a place for a canary. A table whose constraints refuse even that stays empty, and is listed
  // in EMPTY_TABLES with the reason.
  const seeded: string[] = [];
  {
    const seeder = await t.pool.connect();
    await seeder.query("set session_replication_role = replica");
    const plantable = [...new Set(columns.filter((c) => !NOT_PLANTED.test(c.table)).map((c) => c.table))];
    // Two passes, so a child can point at a parent the first pass made.
    for (const table of [...plantable, ...plantable]) {
      if ((await seeder.query(`select 1 from base."${table}" limit 1`)).rowCount) continue;
      const cols: { name: string; type: string; mod: number }[] = (await seeder.query(`
        select a.attname as name, t.typname as type, a.atttypmod as mod from pg_attribute a join pg_type t on t.oid = a.atttypid
        where a.attrelid = ('base."' || $1 || '"')::regclass and a.attnum > 0 and not a.attisdropped and a.attnotnull and not a.atthasdef and a.attgenerated = '' and a.attidentity = ''`, [table])).rows;
      // A column a CHECK pins to a fixed list takes the list's first value.
      const listed = new Map<string, string>((await seeder.query(`select a.attname as name, (regexp_match(pg_get_constraintdef(k.oid), 'ANY \\(+ARRAY\\[''([^'']*)''')) [1] as first
        from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1] where k.conrelid = ('base."' || $1 || '"')::regclass and k.contype = 'c' and cardinality(k.conkey) = 1`, [table])).rows
        .filter((r: { first: string | null }) => r.first !== null).map((r: { name: string; first: string }) => [r.name, r.first]));
      // A column that is a foreign key to one other column points at a row that exists, so the routes that list the child under its parent can reach it.
      const parents = new Map<string, string>((await seeder.query(`select a.attname as name, 'select "' || pa.attname || '" from base."' || pc.relname || '" where org_id = ''${orgId}'' limit 1' as sub
        from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and a.attnum = any(k.conkey) join pg_class pc on pc.oid = k.confrelid
        join pg_attribute pa on pa.attrelid = k.confrelid and pa.attnum = k.confkey[array_position(k.conkey, a.attnum)]
        where k.conrelid = ('base."' || $1 || '"')::regclass and k.contype = 'f' and a.attname <> 'org_id' and cardinality(k.conkey) <= 2`, [table])).rows.map((r: { name: string; sub: string }) => [r.name, r.sub]));
      const value = (c: { name: string; type: string; mod: number }, one = false) => c.name === "org_id" ? `'${orgId}'` : c.name in (SEED_VALUES[table.replace(/^cm__/, "")] ?? {}) ? SEED_VALUES[table.replace(/^cm__/, "")]![c.name]! : parents.has(c.name) ? `(${parents.get(c.name)})` : listed.has(c.name) ? `'${listed.get(c.name)}'` : ({
        uuid: "gen_random_uuid()", text: "'seed'", varchar: "'seed'", citext: "'seed'", jsonb: "'{}'::jsonb", bool: "false", timestamptz: "now()", date: "current_date", numeric: one ? "1" : "0", _text: "'{}'",
        bpchar: `repeat('A', ${Math.max(1, c.mod - 4)})`, _uuid: "'{}'", _timestamptz: "'{}'", tsvector: "''::tsvector",
      } as Record<string, string>)[c.type] ?? (one ? "1" : "0");
      // An override can also name a nullable column the table's CHECK needs a value in.
      const extra = Object.entries(SEED_VALUES[table.replace(/^cm__/, "")] ?? {}).filter(([name]) => !cols.some((c) => c.name === name));
      const names = [...cols.map((c) => `"${c.name}"`), ...extra.map(([name]) => `"${name}"`)];
      const insert = (one: boolean) => seeder.query(`insert into base."${table}" (${names.join(", ")}) values (${[...cols.map((c) => value(c, one)), ...extra.map(([, v]) => v)].join(", ")})`);
      const done = await insert(false).catch(() => insert(true)).then(() => true, () => false);
      if (done) seeded.push(table);
    }
    await seeder.query("reset session_replication_role");
    seeder.release();
  }
  await plant(false);

  // The webhooks: the bodies sent to the address the agent subscribed (with the owner's address as the control that deliveries carry the canaries at all). The failing address gives
  // webhook_deliveries.last_error a row.
  const sent: { url: string; topic: string; body: string }[] = [];
  const sink = (async (url: unknown, init: { body?: unknown; headers?: HeadersInit }) => {
    sent.push({ url: String(url), topic: String(new Headers(init.headers).get("x-shopify-topic")), body: String(init.body) });
    return new Response("", { status: String(url).startsWith("https://failing-sink") ? 500 : 200 });
  }) as unknown as typeof fetch;
  const events = { key: "test-webhook-key-not-a-secret", allowInsecure: false, shopDomain: "mock.example", inline: false };
  for (let i = 0; i < 4; i++) await deliverWebhooks(t.db, events as Json, { fetch: sink, now: new Date(Date.now() + 1000 * (i + 1)) });
  await plant(true);

  // A table with a column the crawl plants into and no row to plant it in is a table the crawl cannot see: it fails unless it is listed here with the reason, so a new table, or a seed that
  // stopped reaching one, does not pass by being empty.
  const plantedTables = [...new Set(columns.filter((c) => !NOT_PLANTED.test(c.table)).map((c) => c.table))];
  const emptyNow: string[] = [];
  for (const table of plantedTables) if ((await t.pool.query(`select 1 from base."${table}" limit 1`)).rowCount === 0) emptyNow.push(table.replace(/^cm__/, ""));
  assert.deepEqual(emptyNow.filter((x) => !(x in EMPTY_TABLES)), [], "a table with a plantable column has no row, so the crawl plants nothing in it: seed a row in before() or list the table in EMPTY_TABLES with the reason");
  assert.deepEqual(Object.keys(EMPTY_TABLES).filter((x) => !emptyNow.includes(x)), [], "EMPTY_TABLES lists a table that now has a row: remove the entry");

  // A refusal is excused only for a column in CHECK_PINNED whose CHECK pins it to a list or a format, and every listed column must still refuse.
  const checks: { name: string; def: string }[] = (await t.pool.query(`select regexp_replace(cl.relname, '^cm__', '') || '.' || a.attname as name, regexp_replace(pg_get_constraintdef(k.oid), '[[:space:]]+', ' ', 'g') as def
    from pg_constraint k join pg_class cl on cl.oid = k.conrelid join pg_namespace ns on ns.oid = cl.relnamespace
    join pg_attribute a on a.attrelid = cl.oid and a.attnum = any(k.conkey) where ns.nspname = 'base' and k.contype = 'c'`)).rows;
  const pins = (name: string) => {
    if (name === "checkout_settings.order_actions") {
      const keys = ["buyAgain", "return", "cancel"];
      const array = `ARRAY[${keys.map((key) => `'${key}'::text`).join(", ")}]`;
      return checks.some((k) => k.name === name
        && k.def.includes(`order_actions ?& ${array}`)
        && k.def.includes(`(order_actions - ${array}) = '{}'::jsonb`)
        && keys.every((key) => k.def.includes(`jsonb_typeof((order_actions -> '${key}'::text)) = 'boolean'::text`)));
    }
    const col = name.slice(name.indexOf(".") + 1);
    return checks.some((k) => k.name === name && (k.def.includes(`${col} = ANY (ARRAY[`) || k.def.includes(`(${col} = '`) || k.def.includes(`${col} ~ '^[0-9a-f]{64}$'`) || k.def.includes(`${col} ~ '^[0-9a-f]{40}$'`) || k.def.includes(`length(${col}) = 4`) || k.def.includes(`${col} <@ ARRAY[`) || k.def.includes(`${col} ~ '^[A-Z]{2}$'`) || k.def.includes(`${col} ~ '^[A-Z]{3}$'`) || k.def.includes(`${col} ~ '^[A-Za-z0-9_.:-]+$'`) || k.def.includes(`${col} ~ '^(sale|`) || k.def.includes(`${col} ~ '^[0-9]{4,12}(\\.[0-9]{1,4})*$'`)
      || k.def.includes(`${col} ~ '^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?$'`)));
  };
  const refusedNames = refused.map((r) => r.slice(0, r.indexOf(":")));
  assert.deepEqual(refusedNames.filter((r) => !(r in CHECK_PINNED)), [], "a column refused its canary and CHECK_PINNED does not list it, so the crawl cannot see it: plant a value its CHECK accepts, or list it with the reason");
  assert.deepEqual(Object.keys(CHECK_PINNED).filter((r) => !refusedNames.includes(r)), [], "CHECK_PINNED lists a column that took its canary: remove the entry");
  assert.deepEqual(Object.keys(CHECK_PINNED).filter((r) => !pins(r)), [], "CHECK_PINNED lists a column whose CHECK does not pin it to a fixed list or format");
  const readCanaries = (text: string) => [...text.matchAll(/CNRY(?:(\d+)|([A-J]+))x(?:([A-Za-z0-9_.\[\]-]*)~)?/gi)]
    .map((m) => ({ column: named(m[1] !== undefined ? Number(m[1]) : Number([...m[2]!.toUpperCase()].map((l) => "ABCDEFGHIJ".indexOf(l)).join(""))), path: m[3] ?? "" }));
  const readable = new Set(Object.keys(AGENT_READABLE));
  // A column named whole is readable at every path; otherwise a path must be named: `table.column.path`.
  const isReadable = ({ column, path }: { column: string; path: string }) => readable.has(column) || (path !== "" && readable.has(path.startsWith("[") ? `${column}${path}` : `${column}.${path}`));
  const keyOf = ({ column, path }: { column: string; path: string }) => (path ? (path.startsWith("[") ? `${column}${path}` : `${column}.${path}`) : column);
  const leaks = new Map<string, Set<string>>();
  const note = (key: string, where: string) => (leaks.get(key) ?? leaks.set(key, new Set()).get(key)!).add(where);

  // Every admin GET route, filled with every id the owner can open there.
  const ids = new Set<string>();
  const keyCols: { table: string; key: string }[] = (await t.pool.query(`
    select c.table_name as table, c.column_name as key from information_schema.columns c
    join information_schema.tables tb on tb.table_schema = c.table_schema and tb.table_name = c.table_name and tb.table_type = 'BASE TABLE'
    where c.table_schema = 'base' and c.column_name = any(array['id', 'number', 'handle'])
      and exists (select 1 from information_schema.columns o where o.table_schema = 'base' and o.table_name = c.table_name and o.column_name = 'org_id')
    order by 1, 2`)).rows;
  for (const { table, key } of keyCols) {
    // High-row bookkeeping/subscription tables share identical row shapes; taking the earliest and latest rows keeps every distinct state without flooding 404 probes.
    const rows = (await t.pool.query(`
      with numbered as (
        select "${key}"::text as v, row_number() over (order by ctid asc) as rn_asc, row_number() over (order by ctid desc) as rn_desc, count(*) over () as total
        from base."${table}" where org_id = $1
      )
      select v from numbered where total <= 20 or rn_asc <= 6 or rn_desc <= 6`, [orgId])).rows;
    for (const r of rows) if (r.v && !/cnry/i.test(r.v)) ids.add(r.v);
  }
  const patterns = [...new Set((app.routes as { method: string; path: string }[]).filter((r) => r.method === "GET" && r.path.startsWith("/admin/v1/orgs/:orgId/")).map((r) => r.path.slice("/admin/v1/orgs/:orgId".length)))];
  const PARAM = /:[A-Za-z]+\??(?:\{[^}]*\})?/g;
  const urls: { pattern: string; url: string }[] = [];
  // What the owner can read, for the table check below: the crawl is only as wide as the tables some route shows.
  const ownerSeen = new Set<string>();
  const seeing = (text: string) => { const found = readCanaries(text); for (const c of found) ownerSeen.add(c.column.slice(0, c.column.indexOf("."))); return found.length; };
  // Bound independent owner reads below the ten-connection pool limit. Keep
  // discovery order and finish the owner crawl before testing agent access.
  const candidates = [...ids];
  const batchSize = 6;
  const staticPatterns = patterns.filter((pattern) => (pattern.match(PARAM) ?? []).length === 0);
  for (let i = 0; i < staticPatterns.length; i += batchSize) {
    const chunk = staticPatterns.slice(i, i + batchSize);
    const responses = await Promise.all(chunk.map((pattern) => call(owner, "GET", pattern)));
    for (const [j, r] of responses.entries()) {
      const pattern = chunk[j]!;
      urls.push({ pattern, url: pattern }, { pattern, url: `${pattern}?status=all` });
      seeing(r.text);
    }
  }
  for (const pattern of patterns) {
    const params = pattern.match(PARAM) ?? [];
    if (params.length !== 1) continue;
    let keptEmpty = false;
    for (let i = 0; i < candidates.length; i += batchSize) {
      const batch = candidates.slice(i, i + batchSize).map(id => pattern.replace(PARAM, encodeURIComponent(id)));
      const responses = await Promise.all(batch.map(url => call(owner, "GET", url)));
      for (const [j, r] of responses.entries()) {
        if (r.status === 200) {
          const canaryCount = seeing(r.text);
          if (canaryCount > 0 || !keptEmpty) {
            urls.push({ pattern, url: batch[j]! });
            if (canaryCount === 0) keptEmpty = true;
          }
        }
      }
    }
  }
  // Print views require PII access. Crawl the redacted representation separately.
  for (const { pattern, url } of urls.filter(u => u.pattern === "/orders/:idOrNumber/invoice")) {
    urls.push({ pattern, url: url + "?format=json" });
  }
  const crawled = new Set(urls.map((u) => u.pattern));

  assert.deepEqual(MUST_CRAWL.filter((p) => !crawled.has(p)), [], "the crawl no longer reaches a route that leaked before: fix the setup above");
  assert.ok(crawled.size >= ROUTES_FLOOR, `only ${crawled.size} GET routes answered the owner; the setup above broke`);

  for (let i = 0; i < urls.length; i += batchSize) {
    const chunk = urls.slice(i, i + batchSize);
    const responses = await Promise.all(chunk.map(({ url }) => call(agent, "GET", url)));
    for (const [j, { status, text }] of responses.entries()) {
      if (status !== 200) continue;
      const pattern = chunk[j]!.pattern;
      for (const c of readCanaries(text)) if (!isReadable(c)) note(keyOf(c), `GET ${pattern}`);
    }
  }

  const toAgent = sent.filter((m) => m.url.startsWith("https://agent-sink.example"));
  assert.ok(toAgent.length >= 20, `only ${toAgent.length} webhook bodies reached the agent's address; the subscriptions above broke`);
  // Every topic the agent subscribed to must have sent it a body, or the crawl read no webhook for that topic; a topic no seed here reaches is listed with the reason.
  const bodiedTopics = new Set(toAgent.map((m) => m.topic));
  const silent = agentTopics.filter((x) => !bodiedTopics.has(shopifyTopicName(x)));
  // A silent topic is excused only when the seed never wrote an outbox row for it (NO_BODY says so); one that has a row and still sent nothing has a body that failed to render, which is the finding.
  const emitted = new Set((await t.pool.query("select distinct topic from base.cm__outbox where org_id = $1", [orgId])).rows.map((r: { topic: string }) => r.topic));
  assert.deepEqual(silent.filter((x) => emitted.has(x)), [], "a topic was emitted (it has an outbox row) and the agent's subscription was sent no body for it: the body failed to render or was filtered");
  assert.deepEqual(silent.filter((x) => !(x in NO_BODY)), [], "an agent-subscribed topic delivered no body to the crawl: make the setup produce one, or list the topic in NO_BODY with the reason");
  assert.deepEqual(Object.keys(NO_BODY).filter((x) => !silent.includes(x)), [], "NO_BODY lists a topic that now delivers a body: remove the entry");
  const toOwner = sent.filter((m) => m.url.startsWith("https://owner-sink.example"));
  assert.ok(new Set(toOwner.flatMap((m) => readCanaries(m.body).map(keyOf))).size >= 15, "the owner's webhook carries the canaries, so a body with none means a body that was emptied");
  for (const m of toOwner) seeing(m.body);
  // Every table the crawl planted into must show a canary to the owner somewhere (a route, or a webhook body): a table no route reads is a table the crawl cannot judge. A table nothing reads is
  // listed in UNREAD_TABLES with the reason.
  const unread = plantedTables.map((x) => x.replace(/^cm__/, "")).filter((x) => !ownerSeen.has(x));
  assert.deepEqual(unread.filter((x) => !(x in UNREAD_TABLES)), [], "a planted table shows no canary on any route or webhook the owner reads, so the crawl judged nothing of it: make a route reach its rows (seed a parent row it joins to), or list it in UNREAD_TABLES with the reason");
  assert.deepEqual(Object.keys(UNREAD_TABLES).filter((x) => !unread.includes(x)), [], "UNREAD_TABLES lists a table whose canaries a route now shows: remove the entry");
  for (const m of toAgent) {
    for (const c of readCanaries(m.body)) {
      const key = keyOf(c);
      if (!isReadable(c) && !AGENT_WEBHOOK_READABLE[m.topic]?.[key]) note(key, `webhook ${m.topic}`);
    }
  }

  // The search filters: each hidden column's own value sent as ?email=, ?query= and ?q= to every list route that reacts to them. A route that answers with rows for one is matching on that column.
  const listRoutes = urls.filter((u) => !u.url.includes("?") && !(u.pattern.match(PARAM) ?? []).length).map((u) => u.pattern);
  const hasRows = (text: string) => { try { return Object.entries(JSON.parse(text)).some(([k, v]) => k !== "pageInfo" && ((Array.isArray(v) && v.length > 0) || (k === "customer" && v !== null))); } catch { return false; } };
  const probed = ["customers", "customer_addresses", "orders", "order_lines", "draft_orders"];
  const terms: { column: string; value: string }[] = [];
  for (const [n, c] of columns.entries()) {
    if (c.type === "jsonb" || c.type === "_text" || !probed.includes(c.table.replace(/^cm__/, "")) || isReadable({ column: named(n), path: "" })) continue;
    const row = (await t.pool.query(`select "${c.column}" as v from base."${c.table}" where org_id = $1 and "${c.column}" ilike 'CNRY%' limit 1`, [orgId])).rows[0];
    if (row?.v) terms.push({ column: named(n), value: row.v });
  }
  assert.ok(terms.length >= 10, `only ${terms.length} hidden columns had a value to search for`);
  let reacting = 0;
  const reactingChecks: { pattern: string; param: string }[] = [];
  for (let i = 0; i < listRoutes.length; i += batchSize) {
    const chunk = listRoutes.slice(i, i + batchSize);
    const bases = await Promise.all(chunk.map((pattern) => call(agent, "GET", pattern)));
    for (const [j, base] of bases.entries()) {
      const pattern = chunk[j]!;
      if (base.status !== 200 || !hasRows(base.text)) continue;
      // A route searches by a parameter when an answer for a value nothing holds has no rows while the route has some (/metrics, and a route that ignores the parameter, answer the same either way).
      const probeParams = ["email", "query", "q"] as const;
      const probeRes = await Promise.all(probeParams.map((p) => call(agent, "GET", `${pattern}?${p}=no-such-value-zq`)));
      const matchedParams = probeParams.filter((_, idx) => probeRes[idx]!.status === 200 && !hasRows(probeRes[idx]!.text));
      if (matchedParams.length === 0) continue;
      reacting++;
      for (const param of matchedParams) reactingChecks.push({ pattern, param });
    }
  }
  const filterProbes = reactingChecks.flatMap(({ pattern, param }) => terms.map((term) => ({ pattern, param, term })));
  for (let i = 0; i < filterProbes.length; i += batchSize) {
    const chunk = filterProbes.slice(i, i + batchSize);
    const responses = await Promise.all(chunk.map(({ pattern, param, term }) => call(agent, "GET", `${pattern}?${param}=${encodeURIComponent(term.value)}`)));
    for (const [j, r] of responses.entries()) {
      const { pattern, param, term } = chunk[j]!;
      if (r.status === 200 && hasRows(r.text)) note(`${term.column} (a filter)`, `GET ${pattern}?${param}=`);
    }
  }
  assert.ok(reacting >= 2, "the probe reached fewer than two list routes that search: /orders and /customers did");
  // Control: the owner's filter does find an order by its email, so a probe that finds nothing means the agent was refused, not that the probe cannot see.
  const emailTerm = terms.find((x) => x.column === "orders.email");
  assert.ok(emailTerm && hasRows((await call(owner, "GET", `/orders?email=${encodeURIComponent(emailTerm.value)}`)).text), "the owner's email filter finds the order, which is what the probe is looking for");

  const lines = [...leaks].sort().map(([column, at]) => `  ${column}  on ${[...at].slice(0, 3).join(", ")}`);
  assert.equal(lines.length, 0, [
    "An agent key without customer_pii reads columns that src/governance/agent-readable.ts does not list:", ...lines,
    "If a column holds words a person wrote or anything about a customer, hide it in src/governance/pii.ts (PERSONAL, PERSONAL_UNDER, or the request's own words).",
    "Otherwise add it to AGENT_READABLE in src/governance/agent-readable.ts with the reason it is not personal (a path inside a JSON column: table.column.path).",
  ].join("\n"));
});
