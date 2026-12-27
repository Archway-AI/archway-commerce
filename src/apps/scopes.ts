// Shopify access scopes from shopify.dev/docs/api/usage/access-scopes and the 2026-10 Admin reference, what Archway does with each,
// and which scopes it implies. One registry, three uses: a merchant or developer asks for scopes (`parseScopes` refuses an unknown handle with
// Shopify's `invalid_scope`), the Admin GraphQL guard reads an installation's grants (`expand`, `satisfies`), and the admin shows each one
// with its support state.
//
// Support (what a granted scope opens in Archway today):
//   api       a field or mutation of the Admin GraphQL 2026-10 subset checks it (src/apps/enforce.ts)
//   webhooks  it opens the webhook topics of its resource (`topicNeeds`), and no GraphQL field yet
//   recorded  a developer may declare it and a merchant may grant it; it appears in `accessScopes`; nothing in Archway reads it yet
//             (the resource has no Admin GraphQL surface in the subset, or Archway has no such feature)
// Shopify's "approval required" labels are not enforced: the owner's consent on the install screen is the only approval Archway has.
import type { ActionName } from "../governance/actions.ts";
import type { Role } from "../governance/port.ts";

export type ScopeKind = "admin" | "storefront" | "customer";
export type Support = "api" | "webhooks" | "recorded";
export type ScopeDef = {
  handle: string;
  kind: ScopeKind;
  support: Support;
  /** Scopes this one also grants. A write scope grants its read scope. */
  implies: readonly string[];
  /** Set when Shopify has removed the scope; it is refused for new requests. */
  removed?: string;
  /** What the scope opens in Archway, in a sentence. */
  note: string;
};

type Family = { resource: string; support: Support; read?: boolean; write?: boolean; note: string };

/** Resource families that come as `read_x` and `write_x`. The order is the order of the docs. */
const FAMILIES: readonly Family[] = [
  { resource: "analytics_annotations", support: "recorded", note: "Analytics annotations." },
  { resource: "assigned_fulfillment_orders", support: "api", note: "Fulfillment orders assigned to the app; Archway has one kind of fulfillment order, so it behaves as the merchant managed scope does." },
  { resource: "merchant_managed_fulfillment_orders", support: "api", note: "Fulfillment orders at the shop's own locations; creating a fulfillment needs one of the write scopes of the three fulfillment order families." },
  { resource: "third_party_fulfillment_orders", support: "api", note: "Fulfillment orders at third party locations; Archway has none, so it behaves as the merchant managed scope does." },
  { resource: "cart_transforms", support: "api", note: "Cart transform functions." },
  { resource: "cash_tracking", support: "recorded", note: "Point of sale cash drawers." },
  { resource: "checkout_and_accounts_configurations", support: "recorded", note: "Checkout and customer account settings." },
  { resource: "checkout_branding_settings", support: "recorded", note: "Checkout branding." },
  { resource: "checkout_settings", support: "recorded", note: "Checkout settings." },
  { resource: "companies", support: "recorded", note: "B2B companies." },
  { resource: "content", support: "api", note: "Pages, blogs and articles." },
  { resource: "customer_data_erasure", support: "recorded", note: "Customer data erasure requests." },
  { resource: "customer_merge", support: "recorded", note: "Customer merges." },
  { resource: "customers", support: "api", note: "Customers and their addresses." },
  { resource: "delivery_customizations", support: "api", note: "Delivery customization functions." },
  { resource: "delivery_promises", support: "recorded", note: "Delivery promises." },
  { resource: "discounts", support: "api", note: "Basic automatic and code discounts, redeem codes and discount webhooks." },
  { resource: "draft_orders", support: "api", note: "Draft orders." },
  { resource: "files", support: "api", note: "Files." },
  { resource: "fulfillment_constraint_rules", support: "recorded", note: "Fulfillment constraint rules." },
  { resource: "fulfillments", support: "api", note: "Fulfillment services: an app registers, changes and removes a fulfillment service and its location (fulfillmentServiceCreate)." },
  { resource: "gift_card_transactions", support: "recorded", note: "Gift card credits and debits." },
  { resource: "gift_cards", support: "api", note: "Gift cards." },
  { resource: "inventory", support: "api", note: "Inventory items, levels and quantity changes." },
  { resource: "inventory_shipments", support: "api", note: "Read, edit and dispatch inventory shipments." },
  { resource: "inventory_shipments_received_items", support: "api", note: "Receive items on inventory shipments." },
  { resource: "inventory_transfers", support: "api", note: "Inventory transfers." },
  { resource: "legal_policies", support: "api", note: "Shop policies." },
  { resource: "locales", support: "api", note: "Shop locale reads." },
  { resource: "locations", support: "api", note: "Locations." },
  { resource: "marketing_events", support: "recorded", note: "Marketing events and activities." },
  { resource: "marketplace_orders", support: "recorded", note: "Orders attributed to a marketplace app." },
  { resource: "marketplace_returns", support: "recorded", note: "Returns attributed to a marketplace app." },
  { resource: "markets", support: "api", note: "Manage regional markets and read resolved settings. Includes markets/* and exchange_rates/update webhooks." },
  { resource: "metaobject_definitions", support: "api", note: "Metaobject definitions." },
  { resource: "metaobjects", support: "api", note: "Metaobjects." },
  { resource: "mobile_platform_applications", support: "recorded", note: "Mobile platform applications." },
  { resource: "online_store_navigation", support: "api", note: "Menus and URL redirects." },
  { resource: "order_edits", support: "api", note: "Edit sessions, calculated orders and governed commits." },
  { resource: "orders", support: "api", note: "Orders, their transactions, refunds and fulfillments, for the last 60 days; older orders also need read_all_orders." },
  { resource: "own_subscription_contracts", support: "api", note: "Subscription contracts: an app changes only the contracts and drafts it owns (app_id); reads are the shop's." },
  { resource: "payment_customizations", support: "api", note: "Payment customization functions." },
  { resource: "payment_gateways", support: "recorded", note: "Payments app configuration." },
  { resource: "payment_mandate", support: "recorded", note: "Payment mandates." },
  { resource: "payment_sessions", support: "recorded", note: "Payments app sessions." },
  { resource: "payment_terms", support: "api", note: "Read payment terms and maintain them on manual orders." },
  { resource: "pixels", support: "api", note: "Settings of this app’s installed web pixel." },
  { resource: "price_rules", support: "recorded", note: "Price rules." },
  { resource: "privacy_settings", support: "recorded", note: "Privacy settings and the cookie banner." },
  { resource: "products", support: "api", note: "Products, variants and collections." },
  { resource: "publications", support: "api", note: "Publications and sales channels." },
  { resource: "reports", support: "recorded", note: "Reports and ShopifyQL." },
  { resource: "resource_feedbacks", support: "recorded", note: "Resource feedback." },
  { resource: "returns", support: "api", note: "Returns, their eligible fulfillment lines and return reasons." },
  { resource: "script_tags", support: "recorded", note: "Script tags." },
  { resource: "shipping", support: "api", note: "Custom package updates and shipping zone and rate events." },
  { resource: "shopify_payments_dispute_evidences", support: "recorded", note: "Payments dispute evidence." },
  { resource: "shopify_payments_dispute_file_uploads", support: "recorded", note: "Payments dispute file uploads." },
  { resource: "store_credit_account_transactions", support: "recorded", note: "Store credit transactions." },
  { resource: "themes", support: "recorded", note: "Online store themes." },
  { resource: "translations", support: "api", note: "Translatable content, registration and removal." },
  { resource: "validations", support: "api", note: "Validation functions." },
  { resource: "purchase_options", support: "api", note: "Selling plan groups: an app changes only the groups it owns (app_id), and a checkout of its plans makes contracts it owns; reads are the shop's." },
  { resource: "server_pixels", support: "recorded", note: "Server pixels." },
];

/** Scopes that come alone, or in only one direction. */
const SINGLES: readonly { handle: string; support: Support; implies?: readonly string[]; removed?: string; note: string }[] = [
  { handle: "read_all_orders", support: "api", note: "Extends read_orders and write_orders to orders older than 60 days. It grants nothing on its own." },
  { handle: "write_app_proxy", support: "recorded", note: "App proxy configuration." },
  { handle: "read_apps", support: "recorded", note: "The app that holds a fulfillment hold." },
  { handle: "read_market_metafields", support: "api", note: "Read merchant market metafields and definitions." },
  { handle: "write_market_metafields", support: "recorded", implies: ["read_market_metafields"], note: "App-owned market namespaces. Merchant-owned writes require write_markets." },
  { handle: "read_marketplace_fulfillment_orders", support: "recorded", note: "Fulfillment orders of a marketplace." },
  { handle: "read_customer_payment_methods", support: "api", note: "Customer payment methods." },
  { handle: "read_financial_kyc_information", support: "recorded", note: "Financial KYC information." },
  { handle: "read_inventory_purchase_orders", support: "api", note: "Purchase orders, suppliers and line costs." },
  { handle: "read_merchant_approval_signals", support: "recorded", note: "Merchant approval signals." },
  { handle: "read_online_store_pages", support: "api", implies: ["read_content"], note: "Pages, blogs and articles (an alternative to read_content)." },
  { handle: "write_online_store_pages", support: "api", implies: ["write_content", "read_online_store_pages"], note: "Pages, blogs and articles (an alternative to write_content)." },
  { handle: "read_customer_events", support: "api", note: "Required to configure an installed web pixel." },
  { handle: "read_product_listings", support: "recorded", note: "Product listings of a sales channel." },
  { handle: "read_channels", support: "api", implies: ["read_publications"], note: "Publications and sales channels (an alias of read_publications)." },
  { handle: "write_channels", support: "api", implies: ["write_publications", "read_channels"], note: "Publications and sales channels (an alias of write_publications)." },
  { handle: "read_rollouts", support: "recorded", note: "Rollouts." },
  { handle: "read_shopify_payments", support: "recorded", note: "Shopify Payments account." },
  { handle: "read_shopify_payments_accounts", support: "recorded", note: "Shopify Payments account." },
  { handle: "read_shopify_payments_accounts_sensitive", support: "recorded", note: "Shopify Payments account opener name." },
  { handle: "read_shopify_payments_bank_accounts", support: "recorded", note: "Shopify Payments bank accounts." },
  { handle: "read_shopify_payments_disputes", support: "recorded", note: "Shopify Payments disputes." },
  { handle: "read_shopify_payments_payouts", support: "recorded", note: "Shopify Payments payouts." },
  { handle: "read_store_credit_accounts", support: "recorded", note: "Store credit accounts." },
  { handle: "read_taxes", support: "recorded", note: "Tax app configuration." },
  { handle: "write_taxes", support: "recorded", implies: ["read_taxes"], note: "Tax calculation apps." },
  { handle: "read_users", support: "recorded", note: "Staff members." },
];

/** `read_price_rules` and `write_price_rules` were removed from the API in 2026-10: discounts replace them. */
const REMOVED: Record<string, string> = {
  read_price_rules: "Removed in API version 2026-10. Use read_discounts.",
  write_price_rules: "Removed in API version 2026-10. Use write_discounts.",
};

const STOREFRONT = [
  "unauthenticated_read_checkouts", "unauthenticated_write_checkouts", "unauthenticated_read_content", "unauthenticated_read_customer_tags",
  "unauthenticated_read_customers", "unauthenticated_write_customers", "unauthenticated_read_metaobjects", "unauthenticated_read_product_inventory",
  "unauthenticated_read_product_listings", "unauthenticated_read_product_pickup_locations", "unauthenticated_read_product_tags",
  "unauthenticated_read_selling_plans", "unauthenticated_read_shop_pay_installments_pricing",
] as const;

const CUSTOMER = [
  "customer_read_companies", "customer_write_companies", "customer_read_customers", "customer_write_customers", "customer_read_draft_orders",
  "customer_read_locations", "customer_write_locations", "customer_read_markets", "customer_read_metaobjects", "customer_read_orders", "customer_write_orders",
  "customer_read_own_subscription_contracts", "customer_write_own_subscription_contracts", "customer_read_store_credit_account_transactions",
  "customer_read_store_credit_accounts", "customer_write_subscription_contracts",
] as const;

function build(): ScopeDef[] {
  const out: ScopeDef[] = [];
  for (const f of FAMILIES) {
    out.push({ handle: `read_${f.resource}`, kind: "admin", support: f.support, implies: [], note: f.note });
    out.push({ handle: `write_${f.resource}`, kind: "admin", support: f.support, implies: [`read_${f.resource}`], note: f.note });
  }
  for (const s of SINGLES) out.push({ handle: s.handle, kind: "admin", support: s.support, implies: s.implies ?? [], note: s.note });
  for (const handle of STOREFRONT) out.push({ handle, kind: "storefront", support: "recorded", implies: [], note: "Storefront API access. Archway's Storefront API uses the shop's storefront tokens, so this is recorded and not enforced." });
  for (const handle of CUSTOMER) out.push({ handle, kind: "customer", support: "recorded", implies: [], note: "Customer Account API access. Archway's Customer Account API uses its own OAuth clients, so this is recorded and not enforced." });
  return out.map((d) => (REMOVED[d.handle] ? { ...d, removed: REMOVED[d.handle] } : d)).filter((d, i, all) => all.findIndex((x) => x.handle === d.handle) === i);
}

export const SCOPES: readonly ScopeDef[] = build();
const BY_HANDLE = new Map(SCOPES.map((d) => [d.handle, d]));

export const isScopeHandle = (value: string): boolean => BY_HANDLE.has(value);
export const scopeDef = (handle: string): ScopeDef | undefined => BY_HANDLE.get(handle);

export class InvalidScope extends Error {
  readonly handles: string[];
  constructor(handles: string[]) {
    super(`The requested scope${handles.length > 1 ? "s" : ""} ${handles.join(", ")} ${handles.length > 1 ? "are" : "is"} not valid.`);
    this.handles = handles;
  }
}

/** Scopes as Shopify takes them: a comma separated string or a list; blanks dropped, duplicates dropped, order kept. Unknown or removed handles are refused. */
export function parseScopes(value: unknown): string[] {
  const list = typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : null;
  if (!list) throw new InvalidScope([]);
  const handles = [...new Set(list.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean))];
  const bad = handles.filter((h) => { const d = BY_HANDLE.get(h); return !d || d.removed; });
  if (bad.length) throw new InvalidScope(bad);
  return handles;
}

/** What a grant opens: the scopes themselves and everything they imply (write_products opens read_products). */
export function expand(granted: Iterable<string>): Set<string> {
  const out = new Set<string>();
  const add = (h: string) => {
    if (out.has(h)) return;
    out.add(h);
    for (const i of BY_HANDLE.get(h)?.implies ?? []) add(i);
  };
  for (const h of granted) add(h);
  return out;
}

/** One of `need` is enough (Shopify lists alternatives: `read_products` or `read_product_listings`). An empty need is open to every token. */
export const satisfies = (effective: ReadonlySet<string>, need: readonly string[]): boolean => need.length === 0 || need.some((h) => effective.has(h));

/**
 * Whether a person can use a scope when an online token acts for them. Archway has two kinds of person, so the rule is coarse: an owner can do
 * everything an app was granted, a staff member cannot use the write scopes that change money setup or the shop's configuration (the same things
 * the governance policy leaves to an owner at level 1). Shopify has a permission list per staff member; this is the nearest Archway has.
 */
const STAFF_WITHOUT = new Set([
  "write_discounts", "write_price_rules", "write_gift_cards", "write_gift_card_transactions", "write_shipping", "write_markets", "write_market_metafields",
  "write_themes", "write_legal_policies", "write_locales", "write_taxes", "write_privacy_settings", "write_script_tags", "write_pixels", "write_app_proxy",
  "write_checkout_settings", "write_checkout_branding_settings", "write_checkout_and_accounts_configurations", "write_payment_gateways",
  "write_payment_sessions", "write_payment_customizations", "write_delivery_customizations", "write_validations", "write_payment_terms", "write_payment_mandate", "write_locations",
]);
export function userCeiling(role: Role, granted: ReadonlySet<string>): Set<string> {
  if (role === "owner") return new Set(granted);
  return new Set([...granted].filter((h) => !STAFF_WITHOUT.has(h)));
}

/** The access a webhook topic needs: any one of these scopes, or none (the app's own lifecycle topics). `null`: apps may not subscribe to the topic. */
const TOPIC_NEEDS: Record<string, readonly string[] | null> = {
  app: [],
  shop: [], // only shop/update is open; see topicNeeds
  products: ["read_products"], variants: ["read_products"], collections: ["read_products"], bundles: ["read_products"], selling_plan_groups: ["read_products", "read_purchase_options"],
  pages: ["read_content", "read_online_store_pages"], blogs: ["read_content", "read_online_store_pages"], articles: ["read_content", "read_online_store_pages"],
  menus: ["read_online_store_navigation"], redirects: ["read_online_store_navigation"],
  metaobject_definitions: ["read_metaobject_definitions"], metaobjects: ["read_metaobjects"],
  locations: ["read_locations"],
  product_publications: ["read_publications"], collection_publications: ["read_publications"],
  fulfillment_orders: ["read_assigned_fulfillment_orders", "read_merchant_managed_fulfillment_orders", "read_third_party_fulfillment_orders"],
  orders: ["read_orders"], refunds: ["read_orders"], fulfillments: ["read_orders", "read_assigned_fulfillment_orders", "read_merchant_managed_fulfillment_orders", "read_third_party_fulfillment_orders"],
  checkouts: ["read_orders"],
  draft_orders: ["read_draft_orders"], gift_cards: ["read_gift_cards"], returns: ["read_returns"], discounts: ["read_discounts"],
  reverse_fulfillment_orders: ["read_returns"], reverse_deliveries: ["read_returns"],
  customer_segments: ["read_customers"], marketing: ["read_customers"], customers: ["read_customers"], customer_addresses: ["read_customers"],
  inventory_levels: ["read_inventory"], inventory_transfers: ["read_inventory_transfers"],
  inventory_shipments: ["read_inventory_shipments", "read_inventory_shipments_received_items"],
  shipping_zones: ["read_shipping"], shipping_rates: ["read_shipping"],
  // MQ6's topics (lanes MKT, IMP, CMS, ORD). An exchange rate belongs to the markets that use it; an import's progress is open to an app that may read
  // what it imports. Keys, saved views and content previews (a preview token's document) are a person's and stay closed.
  markets: ["read_markets"], markets_backup_region: ["read_markets"], exchange_rates: ["read_markets"], taxonomy_categories: ["read_products"],
  imports: ["read_products", "read_customers", "read_orders"],
  // An app hears only of its own bulk operations (the event's audience is its installation): no scope.
  bulk_operations: [],
  // Every registration change targets only its owning app installation.
  payment_customizations: ["read_payment_customizations"],
  delivery_customizations: ["read_delivery_customizations"],
  validations: ["read_validations"],
};
/** Topics whose payload carries a customer's personal data (email, address, phone). Subscribing needs read_customers as well, since Archway does not strip fields per scope. */
const PERSONAL_DATA_TOPICS = new Set(["orders", "checkouts", "fulfillments", "fulfillment_orders", "draft_orders", "refunds", "returns", "reverse_deliveries"]);
export function topicAlso(topic: string): readonly string[] {
  if (topic === "returns/update") return []; // Only resource IDs and quantity deltas are delivered.
  return PERSONAL_DATA_TOPICS.has(topic.split("/")[0]) ? ["read_customers"] : [];
}
export function topicNeeds(topic: string): readonly string[] | null {
  // The compliance webhooks are an app's configuration (apps.compliance_urls), not subscriptions it makes.
  if (topic === "customers/data_request" || topic === "customers/redact" || topic === "shop/redact") return null;
  const [resource, verb] = topic.split("/");
  if (resource === "shop") return verb === "update" ? [] : null;
  if (resource === "app") return verb === "uninstalled" || verb === "scopes_update" ? [] : null;
  return TOPIC_NEEDS[resource] ?? null;
}

/**
 * The access an app needs to run a governed action, by the action's area (`cm.<area>.<verb>`), with Shopify's scope names; any one of the
 * scopes listed is enough. `null`: an app may never run it, whatever it was granted (the shop's configuration, keys, imports, an app's own
 * management and which app owns a subscription contract are a person's). Every write an app makes runs through governance (src/admin-graphql/mutations.ts
 * runGoverned), which checks this table first, so an action missing from it is refused to apps rather than open to them.
 */
const PRODUCTS = ["write_products"];
const CONTENT = ["write_content", "write_online_store_pages"];

const SAVED_SEARCH_SCOPES: Record<string, readonly string[]> = {
  PRODUCT: ["write_products"], COLLECTION: ["write_products"], ORDER: ["write_orders"],
  DRAFT_ORDER: ["write_draft_orders"], PRICE_RULE: ["write_discounts"], DISCOUNT_REDEEM_CODE: ["write_discounts"],
  URL_REDIRECT: ["write_online_store_navigation"], FILE: ["write_files"], INVENTORY_TRANSFER: ["write_inventory_transfers"],
  PAGE: CONTENT, ARTICLE: CONTENT, BLOG: CONTENT,
};

export function savedSearchScopes(type: unknown): readonly string[] | null {
  return typeof type === "string" && Object.hasOwn(SAVED_SEARCH_SCOPES, type) ? SAVED_SEARCH_SCOPES[type]! : null;
}
export const MERCHANT_ROUTING_SCOPES = ["write_merchant_managed_fulfillment_orders", "write_third_party_fulfillment_orders"] as const;
export const FULFILLMENT_ORDER_WRITE_SCOPES = [
  "write_assigned_fulfillment_orders", "write_merchant_managed_fulfillment_orders", "write_third_party_fulfillment_orders",
] as const;
type ActionArea = ActionName extends `cm.${infer Area}.${string}` ? Area : never;
export type AreaNeeds = Readonly<Record<Exclude<ActionArea, "tags" | "app">, readonly string[] | null>>;
const AREA_NEEDS: AreaNeeds = {
  product: PRODUCTS, // Includes bulk edits of products and their variants.
  variant: PRODUCTS, product_media: PRODUCTS, product_options: PRODUCTS, collection: PRODUCTS, search: PRODUCTS, bundle: PRODUCTS, price: PRODUCTS,
  scheduled_price: PRODUCTS, selling_plan_group: ["write_purchase_options"],
  inventory: ["write_inventory"], inventory_shipment: ["write_inventory_shipments", "write_inventory_transfers"], waitlist: ["write_inventory"], location: ["write_locations"],
  order: ["write_orders"], payment: ["write_orders"], checkout: ["write_orders"], draft_order: ["write_draft_orders"], order_edit: ["write_order_edits"],
  fulfillment: FULFILLMENT_ORDER_WRITE_SCOPES,
  return: ["write_returns"],
  // An app changes only the contracts and drafts it owns (src/subscriptions/ownership.ts): checked before submission and again as each action runs.
  subscription: ["write_own_subscription_contracts"],
  report: null, customer_segment: ["write_customers"], customer: ["write_customers"], customers: ["write_customers"],
  discount: ["write_discounts"], giftcard: null, gift_card: ["write_gift_cards"], shipping_zone: ["write_shipping"], shipping_rate: ["write_shipping"],
  shipping_profile: ["write_shipping"], package: ["write_shipping"],
  // A shipping label spends postage on the merchant's own label provider account: a person's or the shop's agent's, never an app's.
  shipping_label: null,
  // Archway Shipping's managed account: an owner's, never an app's.
  shipping: null,
  market: ["write_markets"], exchange_rate: ["write_markets"], channel: ["write_publications"],
  article: CONTENT, blog: CONTENT, page: CONTENT, content: CONTENT, landing_page: ["write_online_store_pages"],
  menu: ["write_online_store_navigation"], redirect: ["write_online_store_navigation"],
  metaobject: ["write_metaobjects"], metaobject_definition: ["write_metaobject_definitions"], file: ["write_files"],
  policy: ["write_legal_policies"], tax: ["write_taxes"],
  translation: ["write_translations"],
  // Digital files and the downloads they grant are a person's: a file an app attached would be delivered to every buyer.
  digital_asset: null, digital_grant: null,
  // A bulk operation needs no scope of its own: its inner query or mutation is held to the app's scopes at submission and run with no more.
  bulk_operation: [], staged_upload: [],
  // Store backups hold the whole shop's data: the owner's.
  backup: null,
  // A person's: the shop's settings and money setup, keys, imports, storefront and agent registrations, saved views, the shop's own webhooks,
  // and ending a governance hold on a request (an owner's recovery, cm.approval.close).
  // reconcile: the Payments check run, an owner's button.
  fraud: null, landed_cost: null, approval: null, reconcile: null, shop: null, brand: null, config: null, filter: null, key: null, import: null, customer_account: null, privacy: null, abandoned_checkout: null, ucp_platform: null, staff_preference: null, webhook: null,
  // Platform apps are registered and installed by the deployment operator with the platform credential, never by an app.
  platform_app: null,
  // A Console token exchange (cm.session.console_exchange) signs a person in to Admin: never an app's.
  session: null,
  // The Archway Commerce settings checks: Send test and Test connection.
  email: null, media: null, payments: null,
  orders: null, finance: null,
  // Custom pixels are an owner's: no app may add or change code that runs on the checkout.
  pixel: null,
  web_pixel: ["write_pixels"],
  // Named checkout links can carry a 100%-off code: a person's only. Follow-up: a Shopify-scope answer.
  checkout_link: null,
  saved_search: null, metafield: null, metafield_definition: null,
  // Null (a person's only) for now. Each needs a Shopify-scope answer, which is a follow-up.
  // The return policy (RET2) is a shop setting Shopify's Admin API has no app scope for. Follow-up: a Shopify-scope answer.
  return_policy: null,
  // Notification templates (NTF2) are shop settings Shopify's Admin API has no app scope for. Follow-up: a Shopify-scope answer.
  notification: null,
  // Installing or switching a Shopify Function (FNH2) is the merchant's. Follow-up: a Shopify-scope answer.
  function: null,
  cart_transform: ["write_cart_transforms"],
  payment_customization: ["write_payment_customizations"],
  delivery_customization: ["write_delivery_customizations"],
  validation: ["write_validations"],
  // Loyalty points (LOOP2) have no Shopify scope. Follow-up: a Shopify-scope answer.
  loyalty: null,
  fulfillment_service: ["write_fulfillments"],
  purchase_order: null, fulfillment_order: null, fulfillment_event: null, local_delivery: null, packing_slip_template: null, domain: null,
};
/** Actions that differ from their area. */
const ACTION_NEEDS_EXCEPT: Readonly<Record<string, readonly string[] | null>> = {
  // An app's own installation and subscriptions need no scope (which topics it may subscribe to is checked by the subscribe action); making,
  // changing, installing or re-keying an app is the owner's.
  "cm.app.webhook_subscribe": [], "cm.app.webhook_update": [], "cm.app.webhook_unsubscribe": [], "cm.app.uninstall": [],
  "cm.app.create": null, "cm.app.install_source": null, "cm.app.upgrade_source": null, "cm.app.update": null, "cm.app.install": null, "cm.app.rotate_secret": null,
  "cm.order.edit": ["write_order_edits"], "cm.order.import": null, "cm.gift_card.import": null,
  // Which app owns a contract is the shop owner's to say: no app may move a contract to itself or away from another.
  "cm.subscription.select_delivery": null,
  "cm.subscription.assign_app": null,
  // Only staff can change checkout settings. Apps may recover a checkout.
  "cm.checkout.settings_update": null,
  "cm.checkout.blocks_set": null,
  "cm.checkout.theme_set": null,
  // A person says what tax a line's original sale holds (TAXCALC5): no app may.
  "cm.order.payment_terms": ["write_payment_terms"],
  "cm.order.clear_line_tax_review": null,
  "cm.customers.redact": ["write_customer_data_erasure"], "cm.customers.data_request": null,
  "cm.inventory.transfer_ready": ["write_inventory_transfers"],
  "cm.inventory.transfer_create": ["write_inventory_transfers"], "cm.inventory.transfer_update": ["write_inventory_transfers"],
  "cm.inventory.transfer_delete": ["write_inventory_transfers"], "cm.inventory.transfer_ship": ["write_inventory_transfers"],
  "cm.inventory.transfer_receive": ["write_inventory_transfers"], "cm.inventory.transfer_cancel": ["write_inventory_transfers"],
  "cm.inventory_shipment.update": ["write_inventory_shipments"], "cm.inventory_shipment.delete": ["write_inventory_shipments"],
  "cm.inventory_shipment.create_in_transit": ["write_inventory_shipments"],
  "cm.inventory_shipment.receive": ["write_inventory_shipments_received_items", "write_inventory_shipments", "write_inventory_transfers"],
  "cm.fulfillment_order.move": MERCHANT_ROUTING_SCOPES,
  "cm.fulfillment_order.reschedule": MERCHANT_ROUTING_SCOPES,
  "cm.fulfillment_event.create": ["write_fulfillments"],
  "cm.fulfillment_order.hold": FULFILLMENT_ORDER_WRITE_SCOPES,
  "cm.fulfillment_order.release_hold": FULFILLMENT_ORDER_WRITE_SCOPES,
  // A merchant (or an app acting for one) submits a fulfilment request; the fulfilment service's app accepts or rejects it, as Shopify scopes them.
  "cm.fulfillment_order.submit_request": FULFILLMENT_ORDER_WRITE_SCOPES,
  "cm.fulfillment_order.accept_request": ["write_assigned_fulfillment_orders"],
  "cm.fulfillment_order.reject_request": ["write_assigned_fulfillment_orders"],
  "cm.fulfillment_order.submit_cancellation_request": FULFILLMENT_ORDER_WRITE_SCOPES,
  "cm.fulfillment_order.accept_cancellation_request": ["write_assigned_fulfillment_orders"],
  "cm.fulfillment_order.reject_cancellation_request": ["write_assigned_fulfillment_orders"],
  "cm.fulfillment_order.close": ["write_assigned_fulfillment_orders"],
};
/** The scopes `cm.tags.bulk_update` needs, by the resource it tags (TAGGABLE in guard.ts, by GraphQL type). */
const TAGS_NEEDS: Readonly<Record<string, readonly string[]>> = { product: ["write_products"], order: ["write_orders"], customer: ["write_customers"] };
/** The scope an app needs to set a metafield, by its owner's type (Admin GraphQL's METAFIELD_WRITERS in guard.ts, by GraphQL type). Other owners are a person's. */
const METAFIELD_OWNER_NEEDS: Readonly<Record<string, readonly string[]>> = {
  PRODUCT: PRODUCTS, PRODUCTVARIANT: PRODUCTS, COLLECTION: PRODUCTS, MARKET: ["write_markets"], ORDER: ["write_orders"], CUSTOMER: ["write_customers"],
};

const CONTENT_OWNERS: ReadonlySet<string> = new Set(["PAGE", "BLOG", "ARTICLE"]);

function metafieldWriteScopes(ownerType: unknown, allowContent: boolean) {
  if (typeof ownerType !== "string") return null;
  if (allowContent && CONTENT_OWNERS.has(ownerType)) return CONTENT;
  return Object.hasOwn(METAFIELD_OWNER_NEEDS, ownerType) ? METAFIELD_OWNER_NEEDS[ownerType] : null;
}

export const PLAN_MEMBERSHIP_SCOPES = ["write_purchase_options", "write_own_subscription_contracts"] as const;

/**
 * What an app needs to run `action` with `params`, as groups that must all be met; any one scope of a group meets it. `null` when an app may never run it.
 * A metafieldsSet batch needs the scope of every kind of owner it writes: an order's and a product's together need write_orders and write_products.
 */
export function actionNeedsAll(action: string, params: Record<string, unknown> = {}): readonly (readonly string[])[] | null {
  if (action === "cm.payment.refund" && params.processReturn) return [["write_returns"], ["write_orders"]];
  if (action === "cm.order.payment_terms") return [["write_payment_terms"], ["read_orders"]];
  if (action === "cm.web_pixel.configure" && params.operation !== "delete") return [["write_pixels"], ["read_customer_events"]];
  if (action === "cm.metafield.set" || action === "cm.metafield.delete") {
    const inputs = (params.body as { metafields?: unknown } | undefined)?.metafields;
    if (!Array.isArray(inputs) || !inputs.length) return null;
    const groups = new Map<string, readonly string[]>();
    for (const input of inputs) {
      const need = metafieldWriteScopes(input?.ownerType, action === "cm.metafield.delete");
      if (!need) return null;
      groups.set(need.join(" "), need);
    }
    return [...groups.values()];
  }
  if (action === "cm.draft_order.create" && params.sourceOrderId !== undefined) return [["write_draft_orders"], ["write_orders"]];
  if (action === "cm.selling_plan_group.set_membership") return [["write_products"], PLAN_MEMBERSHIP_SCOPES];
  if (action === "cm.collection.duplicate" && (params.body as { copyPublications?: unknown } | undefined)?.copyPublications !== false) {
    return [["write_products"], ["write_publications"]];
  }
  if (action === "cm.product.duplicate" && (params.body as { includeTranslations?: unknown } | undefined)?.includeTranslations === true) {
    return [["write_products"], ["write_translations"]];
  }
  const need = actionNeeds(action, params);
  return need === null ? null : [need];
}

/** What an app needs to run `action` with `params`; `null` when an app may never run it, or (a mixed metafieldsSet batch) when one scope cannot say it: see actionNeedsAll. */
export function actionNeeds(action: string, params: Record<string, unknown> = {}): readonly string[] | null {
  // Shopify grants price list edits through products. Native market routes retain their market scope.
  if ((action === "cm.market.set_prices" || action === "cm.market.remove_prices") && params.graphqlDigest) return ["write_products"];
  if (action === "cm.saved_search.manage") return savedSearchScopes((params.body as { resourceType?: unknown } | undefined)?.resourceType);
  if (action === "cm.order.cancel" && (params.body as { cancelSubscription?: unknown } | undefined)?.cancelSubscription === true) return null;
  if (action === "cm.metafield.set" || action === "cm.metafield.delete") {
    const groups = actionNeedsAll(action, params);
    return groups?.length === 1 ? groups[0] : null;
  }
  if (action.startsWith("cm.metafield_definition.") && ["create", "update", "pin", "unpin", "delete"].includes(action.split(".")[2]!)) {
    return metafieldWriteScopes((params.body as { ownerType?: unknown } | undefined)?.ownerType, true);
  }
  if (action in ACTION_NEEDS_EXCEPT) return ACTION_NEEDS_EXCEPT[action]!;
  if (action === "cm.tags.bulk_update") {
    const body = (params.body ?? params) as { resource?: unknown };
    return typeof body.resource === "string" ? (TAGS_NEEDS[body.resource] ?? null) : null;
  }
  const area = action.split(".")[1] ?? "";
  return Object.hasOwn(AREA_NEEDS, area) ? AREA_NEEDS[area as keyof AreaNeeds] : null;
}
/** Every area the table names, for the test that each governed action has a deliberate answer. */
export const ACTION_AREAS: ReadonlySet<string> = new Set([...Object.keys(AREA_NEEDS), "tags", "app"]);
