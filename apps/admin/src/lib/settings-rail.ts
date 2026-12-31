/** Settings pages belong either to the store or to Archway Commerce. */
export type SettingsScope = "store" | "platform";

export type SettingsMenuItem = {
  id: string;
  scope: SettingsScope;
  label: string;
  href: string;
};

export const KEYWORDS: Record<string, string> = {
  general: "brand store details units currency timezone organization",
  users: "users and permissions staff and roles api and agent keys",
  apps: "apps and sales channels services platform",
  "api-access": "api and mcp access",
  "customer-events": "customer events pixels",
  search: "search and discovery storefront filters",
  data: "import from shopify",
  shipping: "shipping and delivery pickup local delivery packing slips rates zones",
  taxes: "taxes and duties registrations",
  locations: "warehouse fulfillment inventory",
  notifications: "webhooks email templates staff customer",
  "custom-data": "custom data metafields and metaobjects content types",
  policies: "legal terms refund privacy",
  "return-policy": "return rules self-serve returns",
};

/**
 * Resolves which Settings rail item should be highlighted for any Settings route,
 * including child routes whose URL path doesn't share the parent's prefix (e.g. local-delivery, packing-slips, keys).
 */
export function resolveActiveSettingsItem(
  items: readonly SettingsMenuItem[],
  pathname: string,
  section: string | null,
): string | undefined {
  if (pathname.startsWith("/settings/shipping/") || pathname === "/settings/shipping") return "shipping";
  if (pathname === "/settings") return section === "brand" ? "general" : section ?? "general";
  if (pathname.startsWith("/settings/migrate-from-shopify")) return items.some(i => i.id === "import") ? "import" : "data";
  if (pathname === "/keys" || pathname.startsWith("/keys/")) return items.some(i => i.id === "users") ? "users" : "api-access";
  if (
    pathname === "/settings/local-delivery" ||
    pathname.startsWith("/settings/local-delivery/") ||
    pathname === "/settings/packing-slips" ||
    pathname.startsWith("/settings/packing-slips/")
  ) {
    return "shipping";
  }
  return items.find(({ href }) => pathname === href || pathname.startsWith(`${href}/`))?.id;
}

export function filterSettingsMenuItems(
  items: readonly SettingsMenuItem[],
  rawQuery: string,
): SettingsMenuItem[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return [...items];
  return items.filter(
    ({ id, label }) => label.toLowerCase().includes(query) || (KEYWORDS[id]?.includes(query) ?? false),
  );
}
