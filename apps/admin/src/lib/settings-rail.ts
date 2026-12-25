/** Settings pages belong either to the store or to Archway Commerce. */
export type SettingsScope = "store" | "platform";

export type SettingsMenuItem = {
  id: string;
  scope: SettingsScope;
  label: string;
  href: string;
};

const KEYWORDS: Record<string, string> = {
  general: "brand store details units currency timezone organization",
  shipping: "delivery pickup local delivery packing slips rates zones",
  taxes: "duties registrations",
  locations: "warehouse fulfillment inventory",
  notifications: "webhooks email templates staff customer",
  "custom-data": "custom data metafields metaobjects",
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
  if (pathname === "/settings") return section === "brand" ? "general" : section ?? "general";
  if (pathname === "/settings/migrate-from-shopify") return "data";
  if (pathname === "/keys" || pathname.startsWith("/keys/")) return "api-access";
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
