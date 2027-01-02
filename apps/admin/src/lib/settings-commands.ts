import type { CommandEntry } from "./command-search.ts";
import { KEYWORDS } from "./settings-rail.ts";
import type { Role } from "./session.ts";

const pages: [string, string, string?, boolean?][] = [
  ["general", "General", "organization store details currency units timezone"], ["general/branding", "Brand", "branding"],
  ["users", "People and access", "", true], ["keys", "Agent keys", "API and agent keys", true],
  ["plan", "Plan and billing", "", true], ["billing", "Billing", "", true],
  ["partner-billing", "Partner charges", "Partner billing", true],
  ["domains", "Domains"], ["languages", "Languages", "Translate"],
  ["payments", "Payments"], ["payouts", "Payouts", "", true],
  ["checkout", "Checkout"], ["checkout/theme", "Customize checkout", "checkout design theme"],
  ["customer-accounts", "Customer accounts"], ["shipping", "Shipping and locations"],
  ["shipping/profiles/general", "General profile", "shipping profile"], ["locations", "Locations"], ["locations/new", "Add location"],
  ["shipping/pickup", "Pickup in store"], ["local-delivery", "Local delivery"], ["packing-slips", "Packing slips"],
  ["taxes", "Taxes"], ["return-policy", "Returns and policies"], ["policies", "Written policies"],
  ["notifications", "Notifications"], ["notifications/templates", "Email templates"],
  ["notifications/staff", "Staff notifications"], ["notifications/webhooks", "Webhooks"],
  ["notifications/customer", "Customer notifications"], ["customer-privacy", "Customer privacy"],
  ["custom-data", "Custom fields"],
  ["custom-data/metaobjects", "Content types", "metaobjects"],
  ["custom-data/metaobjects/new", "Add content type", "new metaobject definition"], ["search", "Search"], ["apps", "Apps and services"],
  ["apps/develop", "Develop apps"], ["apps/install", "Install app", "", true],
  ["sales-channels", "Sales channels"], ["sales-channels/preferences", "Sales channel preferences"],
  ["apps/develop/new", "Create app"], ["bulk-operations", "Bulk runs", "bulk operations"],
  ["customer-events", "Events and pixels"], ["migrate-from-shopify", "Import from Shopify", "migration"],
  ["archway/data", "Data and imports"], ["archway/email", "Email delivery"],
  ["archway/payment-provider", "Payment provider credentials"], ["archway/shipping-providers", "Shipping providers"],
  ["archway/hosting", "Hosting and URLs"], ["archway/media", "Media"],
  ["archway/server-events", "Server-side events"], ["archway/agentic", "Agentic commerce"],
  ["archway/api-access", "Outside tools", "API and MCP access"],
];

export function settingsCommands(role?: Role): CommandEntry[] {
  if (!role || role === "agent") return [];
  return pages.flatMap(([path, label, aliases, owner]) => owner && role !== "owner" ? [] : [{
    id: "settings-" + path, label, aliases: aliases || KEYWORDS[path] || "", group: "Settings",
    href: (path === "users" || path === "keys" ? "/" : "/settings/") + path,
  }]);
}
