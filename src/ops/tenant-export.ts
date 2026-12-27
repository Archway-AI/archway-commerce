// One shop's business data as deterministic NDJSON (format archway.commerce.tenant_export.v1), for an operator or a merchant moving a shop.
//
// What leaves the database is decided here, statically: every tenant table (a base.cm__ table with an `org_id` uuid column) is either exported
// (EXPORT_TABLES) or excluded with a reason (EXCLUDED_TABLES), and on an exported table every column whose name looks like a credential is
// either redacted (REDACTED_COLUMNS) or reviewed as not one (REVIEWED_COLUMNS). The live database is checked against that before anything is
// written: an unclassified tenant table or an unreviewed credential-like column stops the export (fail closed), so a later migration can neither
// leak a secret nor be left out silently. src/ops/tenant-export.test.ts holds the same rule against src/db/schema.ts.
//
// The export reads in one REPEATABLE READ READ ONLY transaction bound to the shop (withTx), so the files are one point in time and the reads
// pass forced row-level security on a NOSUPERUSER NOBYPASSRLS login exactly as on the owner. Every query also names the org explicitly.
// Rows are rendered by Postgres (to_jsonb, with the session's time zone and output formats pinned) and re-serialized with sorted keys and the
// exact number text, so an unchanged shop exports byte-identical files. Every string value, at any depth, then passes scrubValue (URL credentials,
// Stripe Checkout Session ids, cart capabilities). Files are written completely and fsynced in a private staging directory beside the target and
// published only when the whole export has succeeded; publishing an export over an earlier one is rolled back if any step fails.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, rmdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { SECRET_FIELDS } from "../shop/settings.ts";

export const EXPORT_FORMAT = "archway.commerce.tenant_export.v1";

/** Why a tenant table is left out of every export. */
export type ExclusionReason =
  | "credentials_and_secrets" // sealed secrets, API and staff credentials, payment tokens
  | "authentication_state" // sign-in codes, OAuth codes, customer and admin sessions, preview capabilities
  | "delivery_queue" // outbound events and their rendered bodies (email envelopes can carry sign-in codes)
  | "provider_payload" // third-party payloads stored verbatim, which can carry provider credentials such as client secrets
  | "transient_state" // idempotency caches, rate-limit counters and write coordination, rebuilt by the engine
  | "deployment_scheduler"; // cross-shop job rotation owned by the deployment, not the shop

/** Tenant tables of src/db/schema.ts that are exported. Each becomes `<name>.ndjson`. */
export const EXPORT_TABLES = [
  "cm__abandoned_checkout_ops", "cm__agent_checkouts", "cm__agent_payment_attempts", "cm__app_installations", "cm__apps", "cm__articles", "cm__balance_transactions",
  "cm__back_in_stock_subscriptions", "cm__blogs", "cm__bundle_components", "cm__cart_lines", "cm__cart_transforms", "cm__cart_validations", "cm__carts", "cm__channel_publications", "cm__channels", "cm__checkout_blocks", "cm__checkout_links", "cm__checkout_settings",
  "cm__checkouts", "cm__collection_products", "cm__collections", "cm__consent_records", "cm__custom_pixels", "cm__custom_reports", "cm__customer_account_clients",
  "cm__customer_account_settings", "cm__customer_addresses", "cm__customer_comments", "cm__customer_consents", "cm__customer_emails",
  "cm__customer_invites", "cm__customer_merges", "cm__customer_payment_methods", "cm__customer_segments", "cm__customers", "cm__delivery_customizations", "cm__digital_assets", "cm__digital_download_grants", "cm__discount_code_use_shards", "cm__discount_codes",
  "cm__discount_redeem_code_bulk_creations", "cm__discount_redeem_codes", "cm__disputes", "cm__domains", "cm__draft_orders",
  "cm__edit_tax_transfers", "cm__email_suppressions", "cm__events", "cm__exchange_rates", "cm__files", "cm__filter_settings", "cm__finance_state", "cm__fraud_accounts", "cm__fraud_evaluations",
  "cm__fulfillment_events", "cm__fulfillment_holds", "cm__fulfillment_lines", "cm__fulfillment_order_lines", "cm__fulfillment_order_moves",
  "cm__fulfillment_orders", "cm__fulfillment_services", "cm__fulfillments", "cm__function_runs", "cm__functions", "cm__gift_card_ledger",
  "cm__gift_cards", "cm__gov_policy", "cm__gov_receipts", "cm__gov_requests", "cm__import_jobs", "cm__import_runs",
  "cm__inventory_adjustments", "cm__inventory_levels", "cm__inventory_reservations", "cm__inventory_shipment_lines", "cm__inventory_shipments", "cm__inventory_transfer_lines",
  "cm__inventory_transfers", "cm__landed_cost_accounts", "cm__landed_cost_operations",
  "cm__landed_cost_quotes", "cm__local_delivery_settings", "cm__local_delivery_zones", "cm__locations", "cm__market_catalog_exclusions", "cm__market_countries",
  "cm__market_prices", "cm__markets", "cm__media", "cm__menu_items", "cm__menus", "cm__metafield_definitions", "cm__metafields",
  "cm__metaobject_definitions", "cm__metaobjects", "cm__module_action_results", "cm__money_commands", "cm__money_flags",
  "cm__notification_ops_notices", "cm__notification_template_versions", "cm__notification_templates", "cm__order_comments",
  "cm__order_discounts", "cm__order_edit_sessions", "cm__order_edit_tax_payments", "cm__order_edits", "cm__order_gift_cards",
  "cm__order_lines", "cm__order_money_entries", "cm__order_payment_schedules", "cm__order_risk_assessments", "cm__order_shipping_lines", "cm__orders", "cm__packages", "cm__packing_slip_templates",
  "cm__pages", "cm__payment_accounts", "cm__payment_attempts", "cm__payment_consents", "cm__payment_customizations", "cm__payment_merchant_accounts",
  "cm__payment_routing_fallbacks", "cm__payment_routing_rules",
  "cm__payment_snapshots", "cm__payment_transactions", "cm__payouts", "cm__post_purchase_offers", "cm__privacy_requests", "cm__privacy_settings", "cm__product_option_values",
  "cm__product_options", "cm__product_recommendations", "cm__products", "cm__provider_balance_transactions", "cm__provider_finance_state",
  "cm__provider_payouts", "cm__publish_announcements", "cm__purchase_order_lines", "cm__purchase_orders", "cm__reconcile_findings",
  "cm__reconcile_runs", "cm__redacted_emails", "cm__refund_lines", "cm__refund_plans", "cm__refunds", "cm__return_dispositions", "cm__return_exchange_lines",
  "cm__return_lines", "cm__return_policies", "cm__return_settlements", "cm__returns", "cm__reverse_deliveries", "cm__reverse_delivery_lines", "cm__saved_searches",
  "cm__scheduled_prices", "cm__search_boosts", "cm__search_synonyms",
  "cm__selling_plan_group_products", "cm__selling_plan_group_variants", "cm__selling_plan_groups", "cm__selling_plans",
  "cm__shipping_accounts", "cm__shipping_label_ledger", "cm__shipping_labels", "cm__shipping_profile_products", "cm__shipping_profiles", "cm__shipping_rates", "cm__shipping_zones",
  "cm__shop_counters", "cm__shop_policies", "cm__shop_settings", "cm__shopify_import_records", "cm__shops", "cm__staff_preferences",
  "cm__store_credit_entries", "cm__store_credit_holds", "cm__subscription_billing_attempts", "cm__subscription_contracts", "cm__subscription_cycle_charge_attempts",
  "cm__subscription_cycle_charges", "cm__subscription_discounts", "cm__subscription_drafts", "cm__subscription_skips", "cm__tax_accounts", "cm__tax_overrides",
  "cm__taxonomy_attributes", "cm__taxonomy_categories", "cm__translations", "cm__ucp_cart_origins", "cm__ucp_platforms", "cm__url_redirects", "cm__variant_option_values", "cm__variants",
  "cm__webhook_subscriptions",
] as const;

/**
 * Tenant tables created by installed modules (src/modules/installed-migrations.ts), not by src/db/schema.ts. They are exported when the
 * database has them; a deployment without the module simply has no file for them.
 */
export const MODULE_EXPORT_TABLES = ["cm__mod_loyalty_balances", "cm__mod_loyalty_earned_orders"] as const;

/** Tenant tables never exported, with the reason. */
export const EXCLUDED_TABLES: Readonly<Record<string, ExclusionReason>> = {
  cm__shop_secrets: "credentials_and_secrets",
  cm__shop_secret_proposals: "credentials_and_secrets",
  cm__app_tokens: "credentials_and_secrets",
  cm__gov_keys: "credentials_and_secrets",
  // A shop's wrapped data encryption keys (db/0850): key material, and useless to any other deployment's key.
  cm__shop_keys: "credentials_and_secrets",
  cm__delegated_payment_tokens: "credentials_and_secrets",
  cm__paypal_connect_states: "authentication_state",
  cm__stripe_connect_states: "authentication_state",
  cm__app_auth_codes: "authentication_state",
  cm__auth_codes: "authentication_state",
  cm__login_codes: "authentication_state",
  cm__customer_tokens: "authentication_state",
  cm__admin_session_revocations: "authentication_state",
  // Which Console store signs in to the shop (db/0849): the deployment's sign-in configuration, not the shop's data.
  cm__console_bindings: "authentication_state",
  cm__content_previews: "authentication_state",
  cm__outbox: "delivery_queue",
  cm__webhook_deliveries: "delivery_queue",
  cm__module_deliveries: "delivery_queue",
  cm__server_event_deliveries: "delivery_queue",
  cm__gov_outcome_outbox: "delivery_queue",
  cm__provider_events: "provider_payload",
  cm__agent_idempotency: "transient_state",
  cm__subscription_cycle_batches: "transient_state",
  // Declarative config apply idempotency receipts (db/0901): request fingerprints and replay snapshots for this deployment.
  cm__config_apply_receipts: "transient_state",
  // Provider write coordination (db/0835, db/0836): an operation key, request digest, lease and fence per call to a payment or tax provider.
  cm__provider_operations: "transient_state",
  cm__tax_operations: "transient_state",
  cm__fraud_operations: "transient_state",
  cm__gift_card_guesses: "transient_state",
  cm__catalog_versions: "transient_state",
  cm__catalog_version_shards: "transient_state",
  // Bulk operations and their staged uploads (db/0894): a queue the worker drains and result files whose links expire after seven days.
  cm__bulk_operations: "transient_state",
  cm__staged_uploads: "transient_state",
  // Store backups (db/0897): an export must not snapshot the earlier snapshots (their bytes, storage keys and download-token digests).
  cm__backup_snapshots: "transient_state",
  cm__backup_schedules: "transient_state",
  cm__reconcile_schedule: "deployment_scheduler",
  cm__shop_cron_schedule: "deployment_scheduler",
};

/**
 * Columns of exported tables that are left out of every row: credential hashes, raw capabilities and bearer codes; Stripe Checkout Session ids and
 * payment links, which open the buyer's receipt or payment page (src/governance/pii.ts), with `stripe_object_id`, which holds a session id for an
 * order settled without a payment intent, and their provider-neutral twins (`provider_session_id`, `provider_object_id`, db/0835-0843); and the governance payloads, whose parameters, outcomes and results carry whatever the action was given
 * (a gift card's code digest and sealed code, a webhook destination with its credentials, a payment link).
 */
export const REDACTED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  cm__shops: ["private_storefront_token_sha256", "storefront_token_sha256"],
  cm__carts: ["completion_attempt_sha256", "key_sha256", "token", "verified_session_id"],
  cm__agent_checkouts: ["key_sha256"],
  cm__checkouts: ["checkout_handle", "provider_session_id", "stripe_session_id"],
  cm__customer_payment_methods: ["network_tx_id", "provider_mandate_ref", "provider_payment_method_id", "scheme_ref", "stripe_payment_method_id"],
  cm__subscription_contracts: ["provider_payment_method_id", "stripe_payment_method_id"],
  cm__customer_account_clients: ["client_secret_sha256"],
  // The sha256 of a buyer's download token (db/0890): a bearer-capability digest.
  cm__digital_download_grants: ["token_sha256"],
  // The key of a private object in this deployment's storage (db/0890): meaningless elsewhere, and it names a file only the signed download route may read.
  cm__digital_assets: ["storage_key"],
  cm__draft_orders: ["payment_url", "provider_session_id", "stripe_checkout_session_id"],
  cm__gift_cards: ["code_sha256"],
  cm__gov_receipts: ["detail"],
  cm__gov_requests: ["execution_result", "outcome", "params"],
  cm__order_edits: ["payment_session_id", "payment_url"],
  cm__order_gift_cards: ["code"],
  // A pre-order balance's saved card and payment link (db/0895), and the card error, which can quote the bank.
  cm__order_payment_schedules: ["last_error", "payment_session_id", "payment_url", "stripe_customer_id", "stripe_payment_method_id"],
  cm__orders: ["provider_session_id", "stripe_checkout_session_id"],
  cm__payment_snapshots: ["customer_details_ciphertext"],
  cm__payment_transactions: ["provider_object_id", "provider_session_id", "stripe_object_id", "stripe_session_id"],
  cm__return_settlements: ["payment_url", "provider_session_id", "stripe_checkout_session_id"],
};

/** JSON object columns whose credential keys are removed (flat `a.b` keys and nested paths). Secrets live in cm__shop_secrets; this is defence in depth. */
export const REDACTED_JSON_KEYS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  cm__refund_plans: { result: ["processedReturn.deliveries"] },
  cm__shop_settings: { settings: [...SECRET_FIELDS].sort() },
};

/**
 * Delivery destinations: columns whose URLs (a string, or every string inside an array or JSON value) are exported as their origin only
 * (`scheme://host[:port]/`). A receiver's credential can sit in the userinfo, the query, the fragment or the path itself (`/services/T0/B0/<secret>`,
 * `/hooks/<secret>`), so only the origin is safe. A value that does not parse as a URL is exported as null.
 */
export const REDACTED_URL_PARTS: Readonly<Record<string, readonly string[]>> = {
  cm__apps: ["compliance_urls"],
  cm__fulfillment_services: ["callback_url"],
  // A carrier label is fetched from the provider by URL, which can be signed: only its origin leaves.
  cm__shipping_labels: ["label_url"],
  cm__reverse_deliveries: ["label_url", "tracking_url"],
  cm__webhook_subscriptions: ["callback_url"],
};

/** Delivery destinations inside JSON object columns (flat `a.b` keys and nested paths), exported as their origin only, as REDACTED_URL_PARTS. */
export const DESTINATION_JSON_KEYS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  cm__checkout_blocks: { blocks: ["endpointUrl"] },
  cm__shop_settings: { settings: ["webhooks.storefrontUrl"] },
};

/** The URL policy, as the manifest states it. */
export const URL_POLICY = {
  destinations: "origin only (scheme, host and port); userinfo, path, query and fragment removed; a value that is not a URL is null",
  everyOtherValue: "in every string at any depth, each URL (absolute, scheme-relative `//host/...` including any run of two or more leading "
    + "slashes or backslashes such as `///host` or `/\\host`, which browsers also read as a host, or root-relative `/path` with a query or "
    + "fragment, whose path is kept as written) loses its userinfo, every query parameter whose name looks like a credential "
    + "(token, secret, key, code, sig, auth, session, password, cart, hmac, nonce, bypass, X-Amz-*, X-Goog-*) and any fragment holding `=`; "
    + "a Stripe-hosted Checkout or payment page URL and a cart gid's token are replaced; a Stripe Checkout Session id (cs_test_*, cs_live_*) is "
    + "replaced with [redacted], and a value that is only such an id or URL is null",
} as const;

/** A column name that looks like a credential or a bearer reference. On an exported table it must be redacted or reviewed. */
export const CREDENTIAL_LIKE = /secret|token|passw|cipher|private|credential|nonce|salt|challenge|sha256|hash|session|(?:^|_)keys?(?:_|$)|^code$|payment_url|invoice_url|checkout_url|object_id|_handle$|payment_method_id|mandate_ref|scheme_ref|network_tx_id/;

/** Credential-like column names on exported tables that hold no credential, each with what it is. */
export const REVIEWED_COLUMNS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  cm__order_payment_schedules: { payment_session_expires_at: "expiry timestamp for the redacted payment session" },
  cm__subscription_contracts: { customer_payment_method_id: "Local UUID linking the contract to the exported card summary" },
  cm__fraud_evaluations: { idempotency_key: "Archway's own dedupe key (`post_auth:<order id>` / `pre_auth:<checkout id>`), not a credential" },
  cm__agent_payment_attempts: { provider_key: "the payment provider's name" },
  cm__app_installations: { installed_by_key: "the id of the staff key that installed the app, not the key" },
  cm__apps: {
    secret_version: "a counter of client secret rotations; the secret is derived, never stored",
    source_manifest_sha256: "the sha-256 digest of the installed archway.app.v1 manifest bytes",
  },
  cm__custom_pixels: { code: "the merchant's own pixel script" },
  cm__digital_assets: { sha256: "the digest of the merchant's own file bytes" },
  cm__fulfillment_orders: { shipment_group_key: "the shipment the fulfilment order ships: a shipping profile id or a fixed word (db/0893)" },
  cm__order_lines: { shipment_group_key: "the shipment the line ships in: a shipping profile id or a fixed word (db/0893)" },
  cm__order_shipping_lines: { group_key: "the shipment's key: a shipping profile id or a fixed word (db/0893)" },
  cm__discount_codes: { code: "a merchant discount code" },
  cm__discount_redeem_codes: { code: "a merchant discount code" },
  cm__domains: { verification_token: "public DNS TXT verification token published at _archway-verify.<host>" },
  cm__events: { session_id: "an analytics visit id from the storefront pixel, not a sign-in session" },
  cm__filter_settings: { key: "a storefront filter name" },
  cm__functions: { wasm_sha256: "the digest of the function's own module bytes" },
  cm__gift_cards: { application_key: "the card's ordering key, a uuid that defaults to the card id" },
  cm__gov_receipts: { params_sha256: "the digest of an audited request's parameters" },
  cm__gov_requests: { params_sha256: "the digest of the request's parameters", idempotency_key: "the caller's replay key for the request" },
  cm__landed_cost_operations: { operation_key: "a landed-cost provider call's replay name, or waive:<order id>" },
  cm__metafield_definitions: { key: "a metafield name" },
  cm__metafields: { key: "a metafield name" },
  cm__metaobject_definitions: { display_name_key: "the field shown as a metaobject's name" },
  cm__money_commands: { group_key: "a money command's grouping name", command_hash: "the digest of a money command" },
  cm__order_discounts: { code: "the discount code applied to the order" },
  cm__order_edits: { session_id: "an order edit session id" },
  cm__order_money_entries: { group_key: "a money command's grouping name", command_hash: "the digest of a money command", replay_key: "a ledger replay name" },
  cm__payment_consents: { text_hash: "the digest of the consent text the customer accepted" },
  cm__translations: { key: "the name of the translated field (title, body_html, meta_title)" },
  cm__reconcile_runs: { sessions: "how many checkout sessions a reconciliation run counted" },
  cm__email_suppressions: { email_hash: "a per-shop HMAC of a bounced or complaining address, never the address, kept so the shop keeps suppressing it" },
  cm__redacted_emails: { email_sha256: "the erasure record of a customer email, kept so the shop honours the erasure" },
  cm__staff_preferences: { key: "a preference name" },
  cm__post_purchase_offers: { idempotency_key: "the browser's replay name for one accept of a thank-you offer (or a digest of its signed proof): it opens nothing" },
  cm__subscription_cycle_charge_attempts: { idempotency_key: "the Stripe idempotency key of a charge, a replay name" },
  cm__subscription_cycle_charges: { idempotency_key: "the Stripe idempotency key of a charge, a replay name" },
  cm__subscription_discounts: { code: "the discount code applied to the subscription" },
  cm__ucp_platforms: { keys: "the agent platform's public verification keys" },
};

export type ExportedTable = { name: string; file: string; rowCount: number; sha256: string };
export type Manifest = {
  format: typeof EXPORT_FORMAT;
  orgId: string;
  myshopifyDomain: string | null;
  handle: string | null;
  disabled: boolean;
  exportedAt: string;
  schemaVersion: string | null;
  tables: ExportedTable[];
  excludedTables: { name: string; reason: ExclusionReason }[];
  redactedColumns: Record<string, string[]>;
  redactedJsonKeys: Record<string, string[]>;
  redactedUrlParts: Record<string, string[]>;
  destinationJsonKeys: Record<string, string[]>;
  urlPolicy: typeof URL_POLICY;
};

export type TenantExportCode =
  | "invalid_org" | "unsafe_output" | "output_not_empty" | "output_not_export" | "shop_not_found" | "shop_disabled" | "unclassified_schema";
export class TenantExportError extends Error {
  readonly code: TenantExportCode;
  constructor(code: TenantExportCode, message: string) {
    super(message);
    this.name = "TenantExportError";
    this.code = code;
  }
}

export type TenantExportOptions = {
  orgId: string;
  outDir: string;
  includeDisabled?: boolean;
  force?: boolean;
  /** Rows fetched per round trip. */
  batchSize?: number;
  now?: () => Date;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IDENT = /^[a-z_][a-z0-9_]*$/;
const REPO_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const CURSOR = "cm_tenant_export";

/** Every table a live tenant table may be: exported (core or module) or excluded. */
export function classificationOf(name: string): "export" | "module" | ExclusionReason | undefined {
  if ((EXPORT_TABLES as readonly string[]).includes(name)) return "export";
  if ((MODULE_EXPORT_TABLES as readonly string[]).includes(name)) return "module";
  return EXCLUDED_TABLES[name];
}

/** The credential-like columns of `table` that are neither redacted nor reviewed. Empty when the table is safe to export. */
export function unreviewedColumns(table: string, columns: readonly string[]): string[] {
  const redacted = new Set(REDACTED_COLUMNS[table] ?? []);
  const reviewed = REVIEWED_COLUMNS[table] ?? {};
  return columns.filter((c) => CREDENTIAL_LIKE.test(c) && !redacted.has(c) && !Object.hasOwn(reviewed, c));
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Canonical JSON: keys sorted by UTF-16 code units at every depth, numbers in the exact text Postgres wrote (no float rounding of int8 or numeric).

class RawNumber {
  readonly text: string;
  constructor(text: string) { this.text = text; }
}
type Json = null | boolean | string | RawNumber | Json[] | { [key: string]: Json };
type Reviver = (this: unknown, key: string, value: unknown, context: { source?: string }) => unknown;

/** Parses JSON keeping each number's source text. */
export function parseExact(text: string): Json {
  const reviver: Reviver = (_key, value, context) => (typeof value === "number" ? new RawNumber(context.source ?? String(value)) : value);
  return JSON.parse(text, reviver as (this: unknown, key: string, value: unknown) => unknown) as Json;
}

/** One value as canonical JSON text. */
export function canonicalJson(value: Json): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (value instanceof RawNumber) return value.text;
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Value scrubbing: URL credentials, Stripe Checkout Session ids and cart capabilities, wherever a string holds them.

const REDACTED = "[redacted]";
/** A Stripe Checkout Session id, by its whole shape (src/governance/pii.ts isCheckoutSessionId). */
const CHECKOUT_SESSION_ID = /(?<![A-Za-z0-9])cs_(?:test|live)_[A-Za-z0-9_]{8,}/g;
const CHECKOUT_SESSION_ONLY = /^cs_(?:test|live)_[A-Za-z0-9_]{8,}$/;
/**
 * A URL inside text, in one of three forms, each up to whitespace, a quote, a backtick or an angle bracket:
 * an absolute URL (`scheme://...`); a scheme-relative URL, which is any run of two or more slashes or backslashes before a host (`//host`,
 * `///host`, `/\host`, `\/host`, `\\host`: a browser reads them all as `//host`); and a root-relative URL with a query or fragment (`/path?...`).
 * The two relative forms count only at the start of the text or after a delimiter, so `a/b?c` and the `//` of an absolute URL are not matched.
 */
const URL_IN_TEXT = new RegExp([
  String.raw`[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s"'<>\x60]+`,
  String.raw`(?<=^|[\s"'<>\x60(\[{=,;:])[\/\\]{2,}[^\s"'<>\x60\/\\][^\s"'<>\x60]*`,
  String.raw`(?<=^|[\s"'<>\x60(\[{=,;:])\/[^\s"'<>\x60?#]*[?#][^\s"'<>\x60]*`,
].join("|"), "g");
/** Two or more leading slashes or backslashes: the start of a scheme-relative URL. */
const AUTHORITY_PREFIX = /^[\/\\]{2,}/;
/** A query parameter name that commonly carries a credential or a capability. */
const CREDENTIAL_PARAM = /token|secret|key|code|sig|auth|session|passw|pwd|credential|cart|hmac|nonce|bypass|^x-amz-|^x-goog-/i;
/** Stripe-hosted pages that open a buyer's checkout, payment page or receipt. */
const STRIPE_PAGE_HOST = /(?:^|\.)(?:checkout|pay|invoice)\.stripe\.com$/i;
/** The base every relative URL is parsed against. A scheme-relative URL takes its `https:` scheme, removed again on output. */
const RELATIVE_ORIGIN = "https://relative.invalid";
const SCHEME_FOR_RELATIVE = "https:";

/** A Stripe-hosted payment page, by host: case-insensitive (the URL parser lowercases it) and with a trailing dot ignored. */
const isStripePage = (url: URL) => STRIPE_PAGE_HOST.test(url.hostname.replace(/\.$/, ""));

/** A raw query pair's name, percent-decoded leniently (an invalid escape is kept) so `%74oken` is still recognized. */
function paramName(pair: string): string {
  const eq = pair.indexOf("=");
  return (eq < 0 ? pair : pair.slice(0, eq)).replace(/\+/g, " ").replace(/%([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

/** Removes a parsed URL's credentials in place: userinfo, a cart gid's token, credential-like query parameters, a fragment holding `=`. True when anything was removed. */
function stripCredentials(url: URL): boolean {
  let changed = false;
  if (url.username || url.password) {
    url.username = "";
    url.password = "";
    changed = true;
  }
  // A cart gid names the cart by its token (src/cart/cart.ts cartGid, lineGid): gid://shopify/Cart/<token>?key=<key>, .../CartLine/<id>?cart=<token>.
  if (url.protocol === "gid:" && /^\/Cart\/[^/]+$/.test(url.pathname)) {
    url.pathname = "/Cart/redacted";
    changed = true;
  }
  // Filter the raw pairs rather than re-serializing URLSearchParams, which would rewrite the kept ones (`%20` to `+`).
  const pairs = url.search.slice(1).split("&");
  const kept = pairs.filter((pair) => !CREDENTIAL_PARAM.test(paramName(pair)));
  if (kept.length < pairs.length) {
    url.search = kept.length ? `?${kept.join("&")}` : "";
    changed = true;
  }
  if (url.hash.includes("=")) {
    url.hash = "";
    changed = true;
  }
  return changed;
}

/** One absolute URL with its credentials removed: the original text when nothing was removed, REDACTED for a Stripe-hosted page. */
function sanitizeAbsoluteUrl(text: string): string {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    // Not parseable: still drop anything that looks like userinfo.
    return text.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/?#]*@/, "$1");
  }
  if (isStripePage(url)) return REDACTED;
  return stripCredentials(url) ? url.href : text;
}

/**
 * One scheme-relative URL (two or more leading slashes or backslashes), resolved the way a browser resolves it and held to the absolute-URL
 * policy: a Stripe-hosted page is REDACTED, otherwise credentials are removed and the result is written back as `//host...`.
 * The original text is kept when nothing was removed.
 */
function sanitizeSchemeRelativeUrl(text: string): string {
  let url: URL | null = null;
  try {
    url = new URL(text, RELATIVE_ORIGIN);
  } catch {
    // Not parseable (no host, say): drop anything that looks like userinfo, then scrub the query and fragment as a path's.
  }
  if (!url || url.origin === RELATIVE_ORIGIN) return sanitizeRootRelativeUrl(text.replace(/^([\/\\]{2,})[^/\\?#]*@/, "$1"));
  if (isStripePage(url)) return REDACTED;
  return stripCredentials(url) ? url.href.slice(SCHEME_FOR_RELATIVE.length) : text;
}

/** One root-relative URL (`/path?query#fragment`): the path is kept as written, the query and fragment lose their credentials. */
function sanitizeRootRelativeUrl(text: string): string {
  const cut = text.search(/[?#]/);
  if (cut < 0) return text;
  const path = text.slice(0, cut);
  let url: URL;
  try {
    url = new URL(RELATIVE_ORIGIN + "/" + text.slice(cut));
  } catch {
    return text;
  }
  return stripCredentials(url) ? path + url.search + url.hash : text;
}

function sanitizeUrl(text: string): string {
  if (AUTHORITY_PREFIX.test(text)) return sanitizeSchemeRelativeUrl(text);
  if (text.startsWith("/")) return sanitizeRootRelativeUrl(text);
  return sanitizeAbsoluteUrl(text);
}

/** One string with every URL sanitized and every Checkout Session id replaced; null when nothing but a redacted reference was left. */
export function scrubString(text: string): string | null {
  if (CHECKOUT_SESSION_ONLY.test(text)) return null;
  let out = /[/\\]/.test(text) ? text.replace(URL_IN_TEXT, sanitizeUrl) : text;
  out = out.replace(CHECKOUT_SESSION_ID, REDACTED);
  return out === REDACTED ? null : out;
}

/** scrubString applied to every string value at any depth (object keys are names, not values, and stay). */
export function scrubValue(value: Json): Json {
  if (typeof value === "string") return scrubString(value);
  if (value === null || typeof value !== "object" || value instanceof RawNumber) return value;
  if (Array.isArray(value)) return value.map(scrubValue);
  const out: { [key: string]: Json } = {};
  for (const [k, v] of Object.entries(value)) out[k] = scrubValue(v);
  return out;
}

function endpointOrigin(value: Json): string | null {
  const origin = typeof value === "string" ? URL.parse(value)?.origin : undefined;
  return origin && origin !== "null" ? origin : null;
}

/** A delivery destination as its origin only; every string inside an array or object likewise. A string that is not a URL is null. */
export function destinationOrigin(value: Json): Json {
  if (typeof value === "string") {
    const origin = endpointOrigin(value);
    return origin ? `${origin}/` : null;
  }
  if (value === null || typeof value !== "object" || value instanceof RawNumber) return value;
  if (Array.isArray(value)) return value.map(destinationOrigin);
  const out: { [key: string]: Json } = {};
  for (const [k, v] of Object.entries(value)) out[k] = destinationOrigin(v);
  return out;
}

/** Applies `fn` to the values at the dotted names `names` of an object (flat `a.b` keys and nested `{ a: { b } }` paths); `fn` returning undefined drops the key. */
function atKeys(value: Json, names: readonly string[], fn: (v: Json) => Json | undefined): Json {
  if (Array.isArray(value)) return value.map((item) => atKeys(item, names, fn));
  if (value === null || typeof value !== "object" || value instanceof RawNumber) return value;
  const out: { [key: string]: Json } = {};
  for (const [k, v] of Object.entries(value)) {
    if (names.includes(k)) {
      const next = fn(v);
      if (next !== undefined) out[k] = next;
      continue;
    }
    // A nested `{ "stripe": { "secretKey": ... } }` is the dotted name "stripe.secretKey".
    const nested = names.filter((n) => n.startsWith(k + ".")).map((n) => n.slice(k.length + 1));
    out[k] = nested.length ? atKeys(v, nested, fn) : v;
  }
  return out;
}

/** One row as exported: credential keys removed, destinations reduced to their origin, then every string scrubbed. */
export function sanitizeRow(table: string, row: Json): Json {
  if (row === null || typeof row !== "object" || Array.isArray(row) || row instanceof RawNumber) return scrubValue(row);
  const value: { [key: string]: Json } = { ...row };
  for (const [column, names] of Object.entries(REDACTED_JSON_KEYS[table] ?? {})) if (Object.hasOwn(value, column)) value[column] = atKeys(value[column], names, () => undefined);
  for (const [column, names] of Object.entries(DESTINATION_JSON_KEYS[table] ?? {})) {
    if (Object.hasOwn(value, column)) value[column] = atKeys(value[column], names, table === "cm__checkout_blocks" ? endpointOrigin : destinationOrigin);
  }
  for (const column of REDACTED_URL_PARTS[table] ?? []) if (Object.hasOwn(value, column)) value[column] = destinationOrigin(value[column]);
  return scrubValue(value);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Files: every byte written and synced, then published atomically or rolled back.

/** The part of a FileHandle that writeAll uses. */
export type Writable = { write(buffer: Uint8Array, offset: number, length: number, position: null): Promise<{ bytesWritten: number }> };

/** Writes all of `buffer`, looping over short writes. A write of zero bytes is an error, not a retry. */
export async function writeAll(handle: Writable, buffer: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < buffer.byteLength) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.byteLength - offset, null);
    if (!Number.isInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > buffer.byteLength - offset) {
      throw new Error(`A write made no progress (${bytesWritten} of ${buffer.byteLength - offset} bytes)`);
    }
    offset += bytesWritten;
  }
}

const NEW_FILE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

async function syncDir(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY);
  try { await handle.sync(); } finally { await handle.close(); }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Output directory: validated, never a symlink, never `/`, the repository or the home directory; written through a sibling staging directory.

/** The target, and when it exists the files of an earlier export in it that publishing replaces (every other file stays). */
type Target = { path: string; existed: boolean; replaces: string[] };

const TABLE_NAME = /^cm__[a-z0-9_]+$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const isIsoTimestamp = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;

/**
 * Why `manifest` is not a complete archway.commerce.tenant_export.v1 manifest as exportTenant writes one, or null when it is: the format, a UUID
 * orgId, an ISO-8601 exportedAt, and a tables array whose every entry has a unique `cm__*` name, file `<name>.ndjson`, a non-negative safe integer
 * rowCount and a lowercase hex SHA-256.
 */
export function manifestProblem(manifest: unknown): string | null {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return "it is not a JSON object";
  const m = manifest as Record<string, unknown>;
  if (m.format !== EXPORT_FORMAT) return `its format is not ${EXPORT_FORMAT}`;
  if (typeof m.orgId !== "string" || !UUID.test(m.orgId)) return "its orgId is not a UUID";
  if (!isIsoTimestamp(m.exportedAt)) return "its exportedAt is not an ISO-8601 timestamp";
  if (!Array.isArray(m.tables)) return "its tables is not an array";
  const names = new Set<string>();
  for (const [i, t] of (m.tables as unknown[]).entries()) {
    if (!t || typeof t !== "object" || Array.isArray(t)) return `tables[${i}] is not an object`;
    const { name, file, rowCount, sha256 } = t as Record<string, unknown>;
    if (typeof name !== "string" || !TABLE_NAME.test(name)) return `tables[${i}] has no valid table name`;
    if (names.has(name)) return `tables[${i}] repeats ${name}`;
    names.add(name);
    if (file !== `${name}.ndjson`) return `tables[${i}] file is not ${name}.ndjson`;
    if (typeof rowCount !== "number" || !Number.isSafeInteger(rowCount) || rowCount < 0) return `tables[${i}] has no valid rowCount`;
    if (typeof sha256 !== "string" || !SHA256_HEX.test(sha256)) return `tables[${i}] has no valid sha256`;
  }
  return null;
}

/**
 * The files of the earlier export in `path` that --force may replace: manifest.json and the table files it lists. Refuses (output_not_export) a
 * manifest.json that is not a regular file holding a complete archway.commerce.tenant_export.v1 manifest (manifestProblem), a listed file that is
 * present but not a regular file (a symbolic link or a directory), and any `*.ndjson` the manifest does not list, or any `*.ndjson` at all when there
 * is no manifest: those are someone else's files. `entries` is the directory's listing.
 */
export async function priorExportFiles(path: string, entries: string[]): Promise<string[]> {
  const refuse = (why: string) => new TenantExportError("output_not_export", `${path} holds files that are not an earlier export's (${why}); refusing to replace them`);
  const regular = async (name: string) => (await lstat(join(path, name))).isFile();
  const ndjson = entries.filter((n) => n.endsWith(".ndjson"));
  if (!entries.includes("manifest.json")) {
    if (ndjson.length) throw refuse(`${ndjson[0]} without a manifest.json`);
    return [];
  }
  if (!(await regular("manifest.json"))) throw refuse("manifest.json is not a regular file");
  let manifest: unknown;
  try {
    manifest = JSON.parse(await readFile(join(path, "manifest.json"), "utf8"));
  } catch {
    throw refuse("manifest.json is not JSON");
  }
  const problem = manifestProblem(manifest);
  if (problem) throw refuse(`manifest.json is not a complete ${EXPORT_FORMAT} manifest: ${problem}`);
  const listed = new Set((manifest as Manifest).tables.map((t) => t.file));
  const stray = ndjson.filter((n) => !listed.has(n));
  if (stray.length) throw refuse(`${stray[0]} is not in manifest.json`);
  const present = entries.filter((n) => listed.has(n));
  for (const name of present) if (!(await regular(name))) throw refuse(`${name} is not a regular file`);
  return ["manifest.json", ...present.sort()];
}

async function checkTarget(outDir: string, force: boolean): Promise<Target> {
  if (typeof outDir !== "string" || !outDir.trim() || outDir.includes("\0")) throw new TenantExportError("unsafe_output", "Expected an output directory path");
  const absolute = resolve(outDir);
  const parent = await realpath(dirname(absolute)).catch(() => {
    throw new TenantExportError("unsafe_output", `The parent directory of ${absolute} does not exist`);
  });
  const path = join(parent, basename(absolute));
  const forbidden = new Set(await Promise.all(["/", REPO_ROOT, homedir()].map((p) => realpath(p).catch(() => resolve(p)))));
  if (forbidden.has(path) || basename(absolute) === "" || basename(absolute) === "..") {
    throw new TenantExportError("unsafe_output", `Refusing to write an export into ${path}`);
  }
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!stat) return { path, existed: false, replaces: [] };
  if (stat.isSymbolicLink()) throw new TenantExportError("unsafe_output", `Refusing to write through the symbolic link ${path}`);
  if (!stat.isDirectory()) throw new TenantExportError("unsafe_output", `${path} exists and is not a directory`);
  const entries = await readdir(path);
  if (entries.length > 0 && !force) throw new TenantExportError("output_not_empty", `${path} is not empty; pass --force to replace an earlier export in it`);
  return { path, existed: true, replaces: await priorExportFiles(path, entries) };
}

/** The filesystem calls publishExport makes, replaceable so a test can fail one. */
export type PublishOps = { rename: (from: string, to: string) => Promise<void>; syncDir: (path: string) => Promise<void> };
const fsOps: PublishOps = { rename, syncDir };

const exists = (path: string) => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw error;
});

/**
 * Publishes the complete, synced export in `staging` (a sibling of the target, so every rename stays on one filesystem).
 * A new target: one rename of the staging directory. An existing target: the earlier export's files (target.replaces) move to a private backup
 * directory, the new files move in, and the target is made private (0700) and synced. If any of those steps fails, every file placed is moved
 * back to staging, every file backed up is restored and the target's mode is reset, so the target holds what it held before; staging is left for
 * the caller to remove. Removing the backup and staging after a successful publish happens outside that guarded block.
 */
export async function publishExport(staging: string, target: Target, files: string[], ops: PublishOps = fsOps): Promise<void> {
  if (!target.existed) {
    if (await exists(target.path)) throw new TenantExportError("output_not_empty", `${target.path} appeared while the export ran`);
    await ops.rename(staging, target.path);
    await ops.syncDir(dirname(target.path));
    return;
  }
  const backup = join(dirname(target.path), `.${basename(target.path)}.backup-${randomBytes(6).toString("hex")}`);
  const mode = (await lstat(target.path)).mode & 0o7777;
  await mkdir(backup, { mode: 0o700 });
  const movedOut: string[] = [];
  const placed: string[] = [];
  try {
    for (const name of target.replaces) {
      await ops.rename(join(target.path, name), join(backup, name));
      movedOut.push(name);
    }
    for (const name of files) {
      if (await exists(join(target.path, name))) throw new TenantExportError("output_not_export", `${join(target.path, name)} appeared while the export ran`);
      await ops.rename(join(staging, name), join(target.path, name));
      placed.push(name);
    }
    await chmod(target.path, 0o700);
    await ops.syncDir(target.path);
  } catch (error) {
    const stuck: string[] = [];
    for (const name of placed.reverse()) await rename(join(target.path, name), join(staging, name)).catch(() => stuck.push(join(target.path, name)));
    for (const name of movedOut.reverse()) await rename(join(backup, name), join(target.path, name)).catch(() => stuck.push(join(backup, name)));
    await chmod(target.path, mode).catch(() => stuck.push(`${target.path} (mode)`));
    if (stuck.length) {
      throw new Error(`Publishing failed (${(error as Error).message}) and the rollback could not move ${stuck.join(", ")}; the earlier export is kept in ${backup}`, { cause: error });
    }
    await rmdir(backup);
    throw error;
  }
  // Published: what is left is the earlier export's files in the backup and the empty staging directory.
  await rm(backup, { recursive: true, force: true });
  await rm(staging, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The database side.

type LiveTable = { name: string; columns: string[]; key: { name: string; collatable: boolean }[] };

const rowsOf = async <T>(tx: Tx, query: ReturnType<typeof sql>): Promise<T[]> => (await tx.execute(query)).rows as T[];

/** The live tenant tables (base.cm__* with an org_id uuid column), with their columns and primary key, in name order. */
async function liveTenantTables(tx: Tx): Promise<LiveTable[]> {
  const tables = await rowsOf<{ name: string; columns: string[]; key: { name: string; collatable: boolean }[] | null }>(tx, sql`
    select c.relname as name,
      (select array_agg(a.attname::text order by a.attnum) from pg_catalog.pg_attribute a
        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
      (select jsonb_agg(jsonb_build_object('name', a.attname, 'collatable', a.attcollation <> 0) order by k.ord)
        from pg_catalog.pg_index i
        cross join lateral unnest(i.indkey) with ordinality as k(attnum, ord)
        join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum = k.attnum
        where i.indrelid = c.oid and i.indisprimary) as key
    from pg_catalog.pg_class c
    join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'base' and c.relkind in ('r', 'p') and starts_with(c.relname, 'cm__')
      and exists (select 1 from pg_catalog.pg_attribute a where a.attrelid = c.oid and a.attname = 'org_id'
                  and a.atttypid = 'pg_catalog.uuid'::regtype and a.attnum > 0 and not a.attisdropped)
    order by c.relname collate "C"`);
  return tables.map((t) => ({ name: t.name, columns: t.columns, key: t.key ?? [] }));
}

/** Checks the live schema against the classification. Returns the tables to export, in name order. */
export function planExport(live: LiveTable[]): LiveTable[] {
  const problems: string[] = [];
  const present = new Set(live.map((t) => t.name));
  for (const t of live) {
    const kind = classificationOf(t.name);
    if (kind === undefined) problems.push(`${t.name} is a tenant table with no export classification`);
    if (kind !== "export" && kind !== "module") continue;
    const unreviewed = unreviewedColumns(t.name, t.columns);
    if (unreviewed.length) problems.push(`${t.name} has credential-like columns that are neither redacted nor reviewed: ${unreviewed.join(", ")}`);
    if (!t.key.length) problems.push(`${t.name} has no primary key to order its rows by`);
    if (![...t.columns, ...t.key.map((k) => k.name)].every((c) => IDENT.test(c))) problems.push(`${t.name} has a column name the exporter does not quote`);
  }
  for (const name of EXPORT_TABLES) if (!present.has(name)) problems.push(`${name} is classified for export but the database has no such tenant table`);
  if (problems.length) throw new TenantExportError("unclassified_schema", `The database schema does not match the export classification:\n  ${problems.join("\n  ")}`);
  return live.filter((t) => classificationOf(t.name) === "export" || classificationOf(t.name) === "module");
}

async function writeTable(tx: Tx, table: LiveTable, orgId: string, dir: string, batchSize: number): Promise<ExportedTable> {
  const file = `${table.name}.ndjson`;
  const redacted = (REDACTED_COLUMNS[table.name] ?? []).filter((c) => table.columns.includes(c));
  const order = table.key.map((k) => `t."${k.name}"${k.collatable ? ` collate "C"` : ""}`).join(", ");
  const minus = redacted.map((c) => ` - '${c}'`).join("");
  // Every name in this text is a catalogue identifier checked against IDENT or a constant above, and the org is a checked UUID.
  await tx.execute(sql.raw(`declare ${CURSOR} no scroll cursor for
    select (to_jsonb(t)${minus})::text as row from base."${table.name}" t where t.org_id = '${orgId}'::uuid order by ${order}`));
  const hash = createHash("sha256");
  const handle = await open(join(dir, file), NEW_FILE, 0o600);
  let rowCount = 0;
  try {
    for (;;) {
      const batch = await rowsOf<{ row: string }>(tx, sql.raw(`fetch forward ${batchSize} from ${CURSOR}`));
      if (!batch.length) break;
      let text = "";
      for (const { row } of batch) text += canonicalJson(sanitizeRow(table.name, parseExact(row))) + "\n";
      rowCount += batch.length;
      const bytes = Buffer.from(text, "utf8");
      hash.update(bytes);
      await writeAll(handle, bytes);
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
  await tx.execute(sql.raw(`close ${CURSOR}`));
  await chmod(join(dir, file), 0o600);
  return { name: table.name, file, rowCount, sha256: hash.digest("hex") };
}

/** The newest core migration the database records, or null when the login cannot read the ledger. */
async function schemaVersion(tx: Tx): Promise<string | null> {
  const [ledger] = await rowsOf<{ readable: boolean }>(tx, sql`
    select coalesce(to_regclass('base.cm__schema_migrations') is not null and has_table_privilege('base.cm__schema_migrations', 'select'), false) as readable`);
  if (!ledger?.readable) return null;
  const [row] = await rowsOf<{ version: string | null }>(tx, sql`
    select max(name collate "C") as version from base.cm__schema_migrations where strpos(name, '/') = 0`);
  return row?.version ?? null;
}

/**
 * Exports one shop into `outDir`. Throws TenantExportError (and writes nothing to `outDir`) when the org is not a UUID, the shop is missing or
 * disabled (unless includeDisabled), the target is unsafe or not empty (unless force), or the live schema has an unclassified tenant table.
 */
export async function exportTenant(db: Db, options: TenantExportOptions): Promise<{ manifest: Manifest; dir: string }> {
  const orgId = typeof options.orgId === "string" ? options.orgId.toLowerCase() : "";
  if (!UUID.test(orgId)) throw new TenantExportError("invalid_org", "Expected --org to be a UUID");
  const batchSize = options.batchSize ?? 500;
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10_000) throw new Error("batchSize must be an integer from 1 to 10000");
  const target = await checkTarget(options.outDir, options.force === true);
  const exportedAt = (options.now ?? (() => new Date()))().toISOString();
  const staging = join(dirname(target.path), `.${basename(target.path)}.export-${randomBytes(6).toString("hex")}`);
  let created = false;
  try {
    // The whole export is written and synced in staging inside the transaction; nothing is published until the transaction has committed.
    const { manifest, files } = await withTx(db, async (tx) => {
      // One snapshot, the org bound, and session formats pinned so Postgres renders every value the same way on every run.
      await tx.execute(sql`select set_config('TimeZone', 'UTC', true), set_config('IntervalStyle', 'postgres', true),
        set_config('extra_float_digits', '1', true), set_config('bytea_output', 'hex', true),
        set_config('statement_timeout', '300000', true), set_config('idle_in_transaction_session_timeout', '300000', true)`);
      const [shop] = await rowsOf<{ handle: string | null; myshopify_domain: string | null; disabled: boolean }>(tx, sql`
        select handle, myshopify_domain, disabled_at is not null as disabled from base.cm__shops where org_id = ${orgId}::uuid`);
      if (!shop) throw new TenantExportError("shop_not_found", `No shop has org ID ${orgId}`);
      if (shop.disabled && options.includeDisabled !== true) throw new TenantExportError("shop_disabled", `Shop ${orgId} is disabled; pass --include-disabled to export it`);
      const tables = planExport(await liveTenantTables(tx));
      const version = await schemaVersion(tx);

      await mkdir(staging, { mode: 0o700 });
      created = true;
      await chmod(staging, 0o700);
      const exported: ExportedTable[] = [];
      for (const table of tables) exported.push(await writeTable(tx, table, orgId, staging, batchSize));
      const manifest: Manifest = {
        format: EXPORT_FORMAT,
        orgId,
        myshopifyDomain: shop.myshopify_domain,
        handle: shop.handle,
        disabled: shop.disabled,
        exportedAt,
        schemaVersion: version,
        tables: exported,
        excludedTables: Object.entries(EXCLUDED_TABLES).map(([name, reason]) => ({ name, reason })).sort((a, b) => (a.name < b.name ? -1 : 1)),
        redactedColumns: Object.fromEntries(Object.entries(REDACTED_COLUMNS).sort(([a], [b]) => (a < b ? -1 : 1)).map(([t, c]) => [t, [...c].sort()])),
        redactedJsonKeys: Object.fromEntries(Object.entries(REDACTED_JSON_KEYS).flatMap(([t, cols]) => Object.entries(cols).map(([c, keys]) => [`${t}.${c}`, [...keys]]))),
        redactedUrlParts: Object.fromEntries(Object.entries(REDACTED_URL_PARTS).flatMap(([t, cols]) => cols.map((c) => [`${t}.${c}`, ["userinfo", "path", "query", "fragment"]]))),
        destinationJsonKeys: Object.fromEntries(Object.entries(DESTINATION_JSON_KEYS).flatMap(([t, cols]) => Object.entries(cols).map(([c, keys]) => [`${t}.${c}`, [...keys]]))),
        urlPolicy: URL_POLICY,
      };
      const manifestFile = await open(join(staging, "manifest.json"), NEW_FILE, 0o600);
      try {
        await writeAll(manifestFile, Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8"));
        await manifestFile.sync();
      } finally {
        await manifestFile.close();
      }
      await chmod(join(staging, "manifest.json"), 0o600);
      await syncDir(staging);
      return { manifest, files: [...exported.map((t) => t.file), "manifest.json"] };
    }, { orgId, isolationLevel: "repeatable read", accessMode: "read only" });
    // Ownership is checked again just before publishing: the directory may have changed while the transaction ran.
    const current = await checkTarget(target.path, options.force === true);
    if (current.existed !== target.existed) throw new TenantExportError("output_not_empty", `${target.path} changed while the export ran`);
    await publishExport(staging, current, files);
    if (!target.existed) await chmod(target.path, 0o700);
    return { manifest, dir: target.path };
  } catch (error) {
    if (created) await rm(staging, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
