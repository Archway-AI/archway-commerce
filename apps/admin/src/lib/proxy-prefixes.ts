/** The engine route prefixes the admin proxy at /api/admin/[...path] may reach. Kept apart from the route file so a test can read it. */
export const ALLOWED_PREFIXES: ReadonlySet<string> = new Set([
  "orders",
  "approvals",
  "products",
  "variants",
  "collections",
  "discounts",
  "import-jobs",
  "shipping",
  "scheduled-prices",
  "tax",
  "pages",
  "blogs",
  "articles",
  "sections",
  "section-references",
  "landing-pages",
  "menus",
  "redirects",
  "content",
  "metaobjects",
  "metafields",
  "brand",
  "filters",
  "selling-plan-groups",
  "subscription-contracts",
  "customers",
  "customer-segments",
  "customer-account",
  "metrics",
  "taxonomy",
  "checkouts",
  "abandoned-checkouts",
  "inventory",
  "locations",
  "markets",
  // Settings > Sales channels (a person's screen; see CHANNEL_ROUTES).
  "channels",
  "gift-cards",
  "returns",
  "return-policy",
  // The Payments check: the findings list and the owner's "Run check now" (cm.reconcile.run).
  "payments-check",
  "keys",
  "draft-orders",
  // The order edit flow: a session (begin, add, preview, commit, discard) and the balance a commit leaves (payment link, mark as paid).
  "edit-sessions",
  "order-edits",
  "preferences",
  "media",
  "files",
  "shop",
  "tags",
  // Notification templates.
  "notifications",
  "apps",
  "scopes",
  // Settings pages: General (shop, and the sender email in settings), Policies, Checkout, Customer accounts (customer-account above).
  "settings",
  // The settings index, individual pages and the Send test and Test connection checks share this proxy.
  "settings-pages",
  "policies",
  "checkout-settings",
  // Settings > Checkout > Customize theme.
  "checkout-theme",
  "checkout-blocks",
  // Custom data, payments, domains and customer events.
  "metafield-definitions",
  "metaobject-definitions",
  "payments",
  "domains",
  "customer-events",
  // Settings > Customer events > Custom pixels (owner-only in the engine).
  "custom-pixels",
  // Customer tax exemptions, reporting, inventory and fulfillment.
  "countries",
  "tax-exemptions",
  "reports",
  "fulfillment-orders",
  "fulfillments",
  "local-delivery",
  "packing-slip-template",
  // Discounts > Checkout links (/buy/<slug>): a person's screen. An agent key asks through the engine's API, where its change waits for approval.
  "checkout-links",
  // Settings > Languages > Translate: cm.translation.{upsert,delete} are governed actions, so an agent's write waits for approval.
  "translations",
  // Settings > Search and discovery: synonym groups and boost rules. The engine decides what an agent key may change (level 2).
  "search",
  // Settings > Bulk operations: the run list is read by the server page; Cancel (cm.bulk_operation.cancel) is governed, so the engine decides what an agent key may do.
  "bulk-operations",
  // Settings > Customer privacy (cookie banner, opt-out page, checkout email consent).
  "privacy-settings",
  // Settings > Functions (Wasm extension functions) and product bundles.
  "functions",
  "bundles",
  // Settings > Archway Commerce > Agentic commerce (register and revoke an agent platform) and > Data (store backups): owner or staff screens, the engine decides.
  "ucp",
  "backups",
  "storefront-token",
]);

/** Store settings: a person's screens. An agent's key is refused here. */
const PEOPLE_ONLY: ReadonlySet<string> = new Set([
  "ucp",
  "backups",
  "settings",
  "settings-pages",
  "checkout-settings",
  "checkout-theme",
  "checkout-blocks",
  "payments",
  "domains",
  "customer-events",
  "custom-pixels",
  "checkout-links",
  "privacy-settings",
  "functions",
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The location and market routes the admin's screens send through the proxy. */
const STORE_SETTINGS_ROUTES: ReadonlySet<string> = new Set([
  "POST locations",
  "PATCH locations/:id",
  "POST locations/:id/deactivate",
  "POST locations/:id/activate",
  "POST locations/:id/make-default",
  "PUT locations/:id/local-delivery",
  "POST locations/:id/local-delivery/zones",
  "POST markets",
  "PATCH markets/:id",
  "DELETE markets/:id",
  "GET markets/:id/catalog",
  "PUT markets/:id/catalog",
  "GET markets/:id/prices",
  "PUT markets/:id/prices",
  "POST markets/:id/prices/delete",
]);

/** The sales channel routes the admin's screens send: a channel is named by its handle or its id. */
const CHANNEL_ROUTES: ReadonlySet<string> = new Set(["GET channels", "GET channels/:ref", "POST channels", "PATCH channels/:ref", "GET channels/:ref/publications", "PUT channels/:ref/publications"]);
const CHANNEL_REF = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** The agent platform writes the Agentic commerce screen sends. The list is read by the server page only. */
const UCP_ROUTES: ReadonlySet<string> = new Set(["POST ucp/platforms", "POST ucp/platforms/:id/revoke"]);
/** The store backup writes the Data screen sends. Snapshots and signed download URLs are read by the server page only, never through this proxy. */
const BACKUP_ROUTES: ReadonlySet<string> = new Set(["POST backups", "PUT backups/schedule"]);
/** Storefront token status is read by the server page only; only rotation goes through the browser proxy. */
const STOREFRONT_TOKEN_ROUTES: ReadonlySet<string> = new Set(["POST storefront-token/rotate"]);

export const isFinanceCsv = (path: readonly string[], method: string): boolean => method === "GET" && path[0] === "finance" && (
  (path.length === 3 && path[1] === "payouts" && path[2] === "export.csv") ||
  (path.length === 4 && path[1] === "payouts" && path[3] === "transactions.csv")
);

/** Why the proxy refuses a path, or null when it may go on to the engine. */
export function proxyPathProblem(path: readonly string[] | undefined, method = "GET", role?: string): { status: 400 | 403; error: string } | null {
  if (method === "POST" && path?.length === 4 && path[0] === "finance" && path[1] === "disputes" &&
      /^gid:\/\/shopify\/ShopifyPaymentsDispute\/\d+$/.test(path[2] ?? "") && path[3] === "evidence") {
    return role === "owner" || role === "staff" ? null : { status: 403, error: "Submitting evidence requires a person." };
  }
  if (!path || path.length === 0 || path.some((seg) => !seg || seg === "." || seg === ".." || seg.includes("/"))) {
    return { status: 400, error: "Invalid engine path." };
  }
  const first = path[0];
  if (!first || (!ALLOWED_PREFIXES.has(first) && !isFinanceCsv(path, method))) {
    return { status: 403, error: `Path prefix "${first ?? ""}" is not allowed.` };
  }
  if (first === "locations" || first === "markets") {
    if (role !== "owner" && role !== "staff") return { status: 403, error: "Store settings require a person." };
    const shape = path.map((seg, i) => (i !== 1 ? seg : UUID.test(seg) ? ":id" : "?")).join("/");
    return STORE_SETTINGS_ROUTES.has(`${method} ${shape}`) ? null : { status: 403, error: "This route is not available from the admin app." };
  }
  if (first === "channels") {
    if (role !== "owner" && role !== "staff") return { status: 403, error: "Sales channels require a person." };
    const shape = path.map((seg, i) => (i !== 1 ? seg : UUID.test(seg) || CHANNEL_REF.test(seg) ? ":ref" : "?")).join("/");
    return CHANNEL_ROUTES.has(`${method} ${shape}`) ? null : { status: 403, error: "This route is not available from the admin app." };
  }
  if (first === "ucp") {
    const shape = path.map((seg, i) => (i !== 2 ? seg : UUID.test(seg) ? ":id" : "?")).join("/");
    if (!UCP_ROUTES.has(`${method} ${shape}`)) return { status: 403, error: "This route is not available from the admin app." };
  }
  if (first === "backups" && !BACKUP_ROUTES.has(`${method} ${path.join("/")}`)) return { status: 403, error: "This route is not available from the admin app." };
  if (first === "storefront-token") {
    if (role !== "owner") return { status: 403, error: "Only a store owner can manage the Storefront access token." };
    if (!STOREFRONT_TOKEN_ROUTES.has(`${method} ${path.join("/")}`)) {
      return { status: 403, error: "This route is not available from the admin app." };
    }
  }
  if (role === "agent" && PEOPLE_ONLY.has(first)) return { status: 403, error: "Agent credentials cannot change store settings." };
  if (first === "settings-pages") {
    const read = method === "GET" && path.length <= 2;
    const check = method === "POST" && ["email/test-send", "media/test-connection", "payment-provider/test-connection"].includes(path.slice(1).join("/"));
    if (!read && !check) return { status: 403, error: "This settings route is not available from the admin app." };
  }
  if (first === "checkout-blocks" && (path.length !== 1 || (method !== "GET" && method !== "PUT"))) {
    return { status: 403, error: "This checkout block route is not available from the admin app." };
  }
  // Shop settings hold more than the settings pages need (mail servers, the currency, secrets): only the read and the one patch are open here (SET1),
  // and the sealed write of one secret (SET2's Payments keys: cm.shop.secret_set takes a value and never gives one back).
  const secretWrite = path.length === 2 && path[1] === "secrets" && method === "POST";
  if (first === "settings" && !secretWrite && !(path.length === 1 && (method === "GET" || method === "PATCH"))) {
    return { status: 403, error: "This settings route is not available from the admin app." };
  }
  return null;
}
