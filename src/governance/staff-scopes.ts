// What a scoped staff key (keys.ts, db/0868) may reach. A staff person's key in `scoped` mode carries its resource scopes on the actor
// (`staffScopes`); a `legacy_all` staff key, an owner, an agent and the shared token carry none and are not checked here.
//
//   governed writes  `staffNeeds`: the scopes an action needs, derived from what an app needs for it (src/apps/scopes.ts actionNeedsAll) in the
//                    admin's coarser vocabulary; an action no app may run (null) takes its answer from the person-only table below.
//   admin reads      `staffScopeGuard`: the first path segment under /admin/v1/orgs/:orgId names the resource; every segment has an answer, and
//                    one without is refused, so a new route is closed to scoped staff until it is given one.
//
// `write_x` implies `read_x`. Owner-only actions, customer_pii and finance keep their own rules (run.ts, pii.ts, src/finance/routes.ts).
import type { MiddlewareHandler } from "hono";
import { actionNeedsAll } from "../apps/scopes.ts";
import type { ActionName } from "./actions.ts";
import { credentialOf } from "./auth.ts";
import type { Scope } from "./keys.ts";
import { GovernanceError } from "./port.ts";
import type { Actor, Params } from "./port.ts";

/** Whether `held` reaches `need`: the scope itself, or for a `read_x` its `write_x`. */
export const holdsScope = (held: readonly Scope[], need: Scope): boolean =>
  held.includes(need) || (need.startsWith("read_") && held.includes(`write_${need.slice("read_".length)}` as Scope));

/** Shopify's write scopes (what an app needs) in the admin's resource vocabulary. */
const FROM_APP_SCOPE: Readonly<Record<string, Scope>> = {
  write_cart_transforms: "write_apps",
  write_payment_customizations: "write_apps",
  write_delivery_customizations: "write_apps",
  write_validations: "write_apps",
  write_products: "write_products", write_purchase_options: "write_products", write_publications: "write_products",
  write_inventory: "write_inventory", write_inventory_transfers: "write_inventory",
  write_inventory_shipments: "write_inventory", write_inventory_shipments_received_items: "write_inventory",
  write_orders: "write_orders", write_draft_orders: "write_orders", write_order_edits: "write_orders", write_returns: "write_orders",
  write_own_subscription_contracts: "write_orders",
  write_assigned_fulfillment_orders: "write_fulfillments", write_merchant_managed_fulfillment_orders: "write_fulfillments",
  write_third_party_fulfillment_orders: "write_fulfillments", write_fulfillments: "write_fulfillments",
  write_customers: "write_customers", write_customer_data_erasure: "write_customers",
  write_discounts: "write_discounts", write_gift_cards: "write_discounts",
  write_content: "write_content", write_online_store_pages: "write_content", write_online_store_navigation: "write_content",
  write_metaobjects: "write_content", write_metaobject_definitions: "write_content", write_files: "write_content",
  write_shipping: "write_settings", write_markets: "write_settings", write_legal_policies: "write_settings", write_taxes: "write_settings",
  write_locations: "write_settings",
  write_translations: "write_content",
};

/** Actions no app may run (actionNeedsAll is null or asks for nothing), by action and then by area: the scope a scoped staff key needs. `[]`: none. */
const PERSON_ACTIONS: Readonly<Record<string, readonly Scope[]>> = {
  "cm.shipping.managed_enable": ["write_settings"], "cm.shipping.managed_disable": ["write_settings"],
  "cm.shipping.managed_wallet_add": ["write_settings"], "cm.domain.add": ["write_settings"], "cm.domain.verify": ["write_settings"], "cm.domain.remove": ["write_settings"],
  "cm.checkout.settings_update": ["write_settings"], "cm.checkout.blocks_set": ["write_settings"], "cm.checkout.theme_set": ["write_settings"],
  "cm.approval.release_refund_reservation": ["write_orders"],
  "cm.customers.data_request": ["write_customers"],
  "cm.gift_card.import": ["write_discounts"],
  "cm.payment.reconciliation_resolve": ["write_settings"],
};
const PERSON_AREAS: Readonly<Record<string, readonly Scope[]>> = {
  saved_search: ["write_settings"],
  app: ["write_apps"], platform_app: ["write_apps"], function: ["write_apps"], webhook: ["write_apps"], web_pixel: ["write_apps"],
  approval: ["write_settings"], brand: ["write_settings"], config: ["write_settings"], customer_account: ["write_settings"], email: ["write_settings"], media: ["write_settings"],
  import: ["write_settings"], key: ["write_settings"], local_delivery: ["write_settings"], metafield: ["write_settings"], metafield_definition: ["write_settings"],
  notification: ["write_settings"], packing_slip_template: ["write_settings"], payments: ["write_settings"], pixel: ["write_settings"], privacy: ["write_settings"],
  return_policy: ["write_settings"], session: ["write_settings"], shop: ["write_settings"], ucp_platform: ["write_settings"], tags: ["write_settings"],
  checkout_link: ["write_discounts"], giftcard: ["write_discounts"],
  digital_asset: ["write_products"], digital_grant: ["write_orders"],
  // A scoped staff key never reaches Admin GraphQL, where bulk operations run; canceling one needs the key's settings scope.
  bulk_operation: ["write_settings"], staged_upload: ["write_settings"],
  backup: ["write_settings"],
  search: ["write_products"],
  filter: ["write_content"],
  // A saved custom report is a spec over data the key can already read.
  report: ["read_reports"],
  finance: ["finance"], reconcile: ["finance"],
  abandoned_checkout: ["write_orders"], fraud: ["write_orders"], landed_cost: ["write_orders"], order: ["write_orders"], orders: ["write_orders"], subscription: ["write_orders"],
  fulfillment_event: ["write_fulfillments"], fulfillment_order: ["write_fulfillments"], shipping_label: ["write_fulfillments"],
  loyalty: ["write_customers"],
  purchase_order: ["write_inventory"],
  // A person's own saved views and preferences: theirs whatever their scopes.
  staff_preference: [],
};

/**
 * What a scoped staff key needs to run `action` with `params`, as groups that must all be met; any one scope of a group meets it. `null`: the
 * table has no answer, so a scoped staff key may not run it (a test holds every governed action to an answer).
 */
export function staffNeeds(action: string, params: Params = {}): readonly (readonly Scope[])[] | null {
  const app = actionNeedsAll(action, params);
  if (app && app.length && app.every((group) => group.length)) {
    const groups = app.map((group) => [...new Set(group.map((scope) => FROM_APP_SCOPE[scope]))]);
    if (groups.every((group) => group.every(Boolean))) return groups as Scope[][];
  }
  const person = PERSON_ACTIONS[action] ?? PERSON_AREAS[action.split(".")[1] ?? ""];
  return person ? (person.length ? [person] : []) : null;
}

/** Refuses a governed action a scoped staff key may not run, naming the scopes it lacks. Any other actor passes. Asking and approving are both held to it. */
export function requireStaffScopes(actor: Actor, action: ActionName, params: Params = {}): void {
  const held = actor.staffScopes;
  if (!held) return;
  const needs = staffNeeds(action, params);
  if (!needs) throw new GovernanceError(403, "missing_scope", `This staff key is limited to its granted scopes, and ${action} is not open to a scoped key.`);
  const missing = needs.filter((group) => !group.some((scope) => holdsScope(held, scope))).map((group) => group.join(" or "));
  if (missing.length) {
    throw new GovernanceError(403, "missing_scope", `This staff key is limited to its granted scopes and lacks ${missing.join(", ")} for ${action}.`);
  }
}

/**
 * The scope a scoped staff key needs for each admin path, by its first segment under /admin/v1/orgs/:orgId. `null`: open to every key (who is
 * asking, the shop's name, a person's own preferences and session, the approvals a person decides; keys and tags check their own rules).
 */
export const READ_SCOPES: Readonly<Record<string, Scope | null>> = {
  orders: "read_orders", "orders-by-source": "read_orders", "draft-orders": "read_orders", drafts: "read_orders", "order-edits": "read_orders",
  "edit-sessions": "read_orders", returns: "read_orders", checkouts: "read_orders", "checkout-sessions": "read_orders", "abandoned-checkouts": "read_orders",
  "subscription-contracts": "read_orders", "fraud-evaluations": "read_orders",
  fulfillments: "read_fulfillments", "fulfillment-orders": "read_fulfillments", "fulfillment-services": "read_fulfillments",
  "shipping-labels": "read_fulfillments", carriers: "read_fulfillments", "packing-slips": "read_fulfillments",
  products: "read_products", variants: "read_products", collections: "read_products", bundles: "read_products", "scheduled-prices": "read_products",
  "selling-plan-groups": "read_products", search: "read_products", catalog: "read_products", taxonomy: "read_products", media: "read_products",
  inventory: "read_inventory", locations: "read_inventory", "purchase-orders": "read_inventory",
  customers: "read_customers", "customer-segments": "read_customers", segments: "read_customers", "customer-events": "read_customers", "customer-merge-requests": "read_customers", "tax-exemptions": "read_customers",
  discounts: "read_discounts", "gift-cards": "read_discounts", "checkout-links": "read_discounts",
  content: "read_content", blogs: "read_content", articles: "read_content", pages: "read_content", "landing-pages": "read_content",
  menus: "read_content", redirects: "read_content", metaobjects: "read_content", "metaobject-definitions": "read_content", files: "read_content",
  sections: "read_content", translations: "read_content", "section-types": "read_content", "section-references": "read_content", filters: "read_content",
  reports: "read_reports", metrics: "read_reports",
  finance: "finance", "payments-check": "finance",
  settings: "read_settings", "settings-pages": "read_settings", brand: "read_settings", config: "read_settings", "checkout-settings": "read_settings", "privacy-settings": "read_settings", "checkout-theme": "read_settings",
  "checkout-blocks": "read_settings", "custom-pixels": "read_settings", "customer-account": "read_settings", domains: "read_settings",
  "local-delivery": "read_settings", markets: "read_settings", "backup-region": "read_settings", channels: "read_products", "exchange-rates": "read_settings", notifications: "read_settings", email: "read_settings",
  policies: "read_settings", shipping: "read_settings", "shipping-profiles": "read_settings", packages: "read_settings", tax: "read_settings",
  // Owner-only reads (src/shop/billing-admin.ts, src/ops/backups-routes.ts): the scope is the floor, the handler's owner check is the rule.
  billing: "read_settings", backups: "read_settings", "storefront-token": "read_settings",
  ucp: "read_settings", import: "read_settings", imports: "read_settings", "import-jobs": "read_settings", payments: "read_settings", "return-policy": "read_settings",
  "order-risk-settings": "read_settings", "packing-slip-template": "read_settings", metafields: "read_settings", "metafield-definitions": "read_settings",
  "standard-metafield-definition-templates": "read_settings",
  apps: "read_apps", modules: "read_apps", functions: "read_apps", webhooks: "read_apps", events: "read_apps", manifest: "read_apps", scopes: "read_apps",
  shop: null, preferences: null, session: null, approvals: null, keys: null, tags: null, countries: null,
  "bulk-operations": "read_settings",
};

const ORG_PATH = /^\/admin\/v1\/orgs\/[^/]+\/([^/?]+)/;

/** The scope a scoped staff key needs for an admin path; `null` when it is open; `undefined` when the path has no answer (refused). */
export function readScopeFor(pathname: string): Scope | null | undefined {
  const segment = ORG_PATH.exec(pathname)?.[1];
  if (segment === undefined) return null;
  return Object.hasOwn(READ_SCOPES, segment) ? READ_SCOPES[segment] : undefined;
}

/** Runs after `authenticate`: a scoped staff key reaches only the admin paths its scopes open. Every other caller passes. */
export const staffScopeGuard: MiddlewareHandler = async (c, next) => {
  const held = credentialOf(c)?.actor.staffScopes;
  if (!held) return next();
  const need = readScopeFor(new URL(c.req.url).pathname);
  if (need === null || (need !== undefined && holdsScope(held, need))) return next();
  const message = need === undefined ? "This staff key is limited to its granted scopes, and this page is not one of them." : `This staff key is limited to its granted scopes and lacks ${need}.`;
  return c.json({ error: "missing_scope", message, userErrors: [{ field: null, message, code: "ACCESS_DENIED" }] }, 403);
};
