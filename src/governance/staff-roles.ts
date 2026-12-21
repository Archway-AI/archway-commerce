// The words of a key's access, with no imports, so the Admin's staff screen (apps/admin) shares them with the engine: the scopes a key may hold, the
// permission modes of a staff key (db/0868) and the role presets an owner picks from. keys.ts decides who may hold what.
/**
 * The per-resource scopes a staff person's key may be limited to (db/0868). Each `write_x` implies its `read_x`. A staff key in `legacy_all` mode
 * (every key before 0868) ignores them and reaches what its role opens; in `scoped` mode it reaches only these (staff-scopes.ts enforces both
 * governed writes and admin reads). The resource names follow Shopify's access scopes (src/apps/scopes.ts), coarsened to the admin's sections.
 */
export const RESOURCE_SCOPES = [
  "read_orders", "write_orders", "read_fulfillments", "write_fulfillments", "read_products", "write_products", "read_inventory", "write_inventory",
  "read_customers", "write_customers", "read_discounts", "write_discounts", "read_content", "write_content", "read_reports",
  "read_settings", "write_settings", "read_apps", "write_apps",
] as const;
export type ResourceScope = (typeof RESOURCE_SCOPES)[number];

/**
 * What a key may be granted. `customer_pii`: read customers' personal data (email, name, phone, address); without it an agent's reads have those
 * fields empty. `finance`: read the Finance pages (balance, payouts, transactions, disputes), Shopify's "View payouts" permission. The resource
 * scopes above limit a `scoped` staff key.
 */
export const SCOPES = [...RESOURCE_SCOPES, "customer_pii", "finance"] as const;
export type Scope = (typeof SCOPES)[number];
/** What cm.key.scope_grant adds to a key one at a time. Resource scopes come with a permission mode, through cm.key.mint or cm.key.access_set. */
export const GRANTABLE_SCOPES = ["customer_pii", "finance"] as const;
export type GrantableScope = (typeof GRANTABLE_SCOPES)[number];
export const isGrantableScope = (value: unknown): value is GrantableScope => typeof value === "string" && (GRANTABLE_SCOPES as readonly string[]).includes(value);
export const isScope = (value: unknown): value is Scope => typeof value === "string" && (SCOPES as readonly string[]).includes(value);
export const isResourceScope = (scope: Scope): scope is ResourceScope => (RESOURCE_SCOPES as readonly string[]).includes(scope);

/** `legacy_all`: the key reaches what its role opens (the default, and every key before db/0868). `scoped`: a staff key reaches only its resource scopes. */
export const PERMISSION_MODES = ["legacy_all", "scoped"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/** A named starting point for a staff key's access, for the API (`preset` on cm.key.mint and cm.key.access_set) and the Admin's staff screen. */
export type RolePreset = { label: string; permissionMode: PermissionMode; scopes: readonly Scope[] };
export const ROLE_PRESETS = {
  full_staff: { label: "Full staff access", permissionMode: "legacy_all", scopes: [] },
  orders_fulfillment: { label: "Orders & fulfillment packer", permissionMode: "scoped", scopes: ["read_orders", "write_orders", "read_fulfillments", "write_fulfillments", "read_inventory"] },
  catalog_manager: { label: "Catalog manager", permissionMode: "scoped", scopes: ["read_products", "write_products", "read_inventory", "write_inventory", "read_content", "write_content"] },
  support_readonly: { label: "Customer support (read-only)", permissionMode: "scoped", scopes: ["read_orders", "read_customers", "read_products", "read_fulfillments"] },
  marketing_discounts: { label: "Marketing & discounts", permissionMode: "scoped", scopes: ["read_discounts", "write_discounts", "read_content", "write_content", "read_reports"] },
  finance_analyst: { label: "Finance analyst", permissionMode: "scoped", scopes: ["read_orders", "read_reports", "finance"] },
} as const satisfies Record<string, RolePreset>;
export type RolePresetName = keyof typeof ROLE_PRESETS;
export const isRolePresetName = (value: unknown): value is RolePresetName => typeof value === "string" && Object.hasOwn(ROLE_PRESETS, value);
