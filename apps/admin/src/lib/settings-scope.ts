import type { Role } from "./session.ts";
import type { SettingsMenuItem, SettingsScope } from "./settings-rail.ts";
import type { SettingsIndexView } from "./settings-types.ts";

/** The menu group of a page from the settings registry (`parity` pages are the store's, `platform` pages are Archway Commerce's). */
export const menuScope = (group: string): SettingsScope => (group === "parity" ? "store" : "platform");

// Markets has its own section in the main navigation; Brand lives under General. An engine older than this admin still lists Organization.
const NOT_IN_MENU: ReadonlySet<string> = new Set(["brand", "markets", "organization"]);

const MENU_TITLES: Readonly<Record<string, string>> = {
  taxes: "Taxes",
  data: "Data and imports",
  apps: "Apps and services",
  "custom-data": "Custom fields",
  "api-access": "Outside tools",
  users: "People and access",
  plan: "Plan and billing",
  shipping: "Shipping and locations",
  "return-policy": "Returns and policies",
  search: "Search",
  "customer-events": "Events and pixels",
};

const MENU_HREFS: Readonly<Record<string, string>> = {
  users: "/users",
  shipping: "/settings/shipping",
  taxes: "/settings/taxes",
  filters: "/settings/search#filters",
};

/** Resolves the Admin route a Settings menu entry opens, keeping Staff & Roles (/users) separate from API keys (/keys). */
export const settingsMenuHref = (id: string, registryHref: string): string => MENU_HREFS[id] ?? registryHref;

/** Pages the admin adds to the menu itself, each right after the page it belongs with. An engine whose registry lists the page keeps its own entry. */
const ADMIN_MENU_PAGES: readonly { after: string; item: SettingsMenuItem }[] = [
  { after: "data", item: { id: "import", scope: "store", label: "Import from Shopify", href: "/settings/migrate-from-shopify" } },
  { after: "apps", item: { id: "bulk-operations", scope: "store", label: "Bulk operations", href: "/settings/bulk-operations" } },
];

/** The Settings menu's entries, in the order of the engine's settings registry. */
export function buildSettingsMenuItems(groups: SettingsIndexView["groups"], role: Role): SettingsMenuItem[] {
  const items = registryMenuItems(groups, role);
  for (const { after, item } of ADMIN_MENU_PAGES) {
    const at = items.findIndex((i) => i.id === after);
    if (at >= 0 && !items.some((i) => i.id === item.id)) items.splice(at + 1, 0, item);
  }
  return items;
}

const registryMenuItems = (groups: SettingsIndexView["groups"], role: Role): SettingsMenuItem[] =>
  groups.flatMap(({ group, pages }) => pages.flatMap(({ id, title, href, ownerOnly }) =>
    !href || NOT_IN_MENU.has(id) || (ownerOnly && role !== "owner") ? []
      : [{ id, scope: menuScope(group), label: MENU_TITLES[id] ?? title, href: settingsMenuHref(id, href) }]));
