/** Settings pages belong to the organization, store or Archway Commerce platform. */
export type SettingsScope = "organization" | "store" | "platform";

/** Organization pages share one menu group. Plan belongs to the store. */
const ORGANIZATION_PAGES: ReadonlySet<string> = new Set(["organization", "users", "payouts", "partner-billing", "billing", "approvals"]);

/** The menu group of a page from the settings registry: its id and its registry group (`parity` pages are the store's, `platform` pages are Archway Commerce's). */
export const menuScope = (id: string, group: string): SettingsScope =>
  ORGANIZATION_PAGES.has(id) ? "organization" : group === "parity" ? "store" : "platform";

const MENU_HREFS: Readonly<Record<string, string>> = {
  users: "/users",
  shipping: "/settings?section=shipping",
  taxes: "/settings?section=taxes",
  filters: "/settings?section=filters",
};

/** Resolves the Admin route a Settings menu entry opens, keeping Staff & Roles (/users) separate from API keys (/keys). */
export const settingsMenuHref = (id: string, registryHref: string): string => MENU_HREFS[id] ?? registryHref;
