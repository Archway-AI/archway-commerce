import type { FrameIconName } from "@archwayai/ui/frame";
import { findActiveEntry } from "@archwayai/ui/helpers";
import type { ShellBreadcrumb, ShellNavGroup, ShellNavItem, ShellProps } from "@archwayai/ui/shell";
import type { Role } from "./session.ts";

type ChildSpec = {
  id: string;
  label: string;
  href: string;
  roles?: readonly Role[];
};

export type AdminNavIconName = FrameIconName | "tag" | "document";

type NavEntrySpec = {
  id: string;
  label: string;
  href: string;
  icon: AdminNavIconName;
  roles: readonly Role[];
  /** A key scope (GET /me `scopes`) that opens the entry to a staff or agent principal; an owner never needs it. */
  scope?: string;
  children?: readonly ChildSpec[];
};

type NavGroupSpec = {
  group: string;
  items: readonly NavEntrySpec[];
};

const ALL_ROLES: readonly Role[] = ["owner", "staff", "agent"];
const HUMAN_ROLES: readonly Role[] = ["owner", "staff"];

export const NAV_SPEC: readonly NavGroupSpec[] = [
  {
    group: "Store",
    items: [
      { id: "home", label: "Home", href: "/", icon: "home", roles: ALL_ROLES },
      {
        id: "orders",
        label: "Orders",
        href: "/orders",
        icon: "box",
        roles: ALL_ROLES,
        children: [
          { id: "drafts", label: "Drafts", href: "/drafts" },
          { id: "abandoned-checkouts", label: "Abandoned checkouts", href: "/abandoned-checkouts" },
          { id: "returns", label: "Returns", href: "/returns" },
          { id: "payments-check", label: "Payments check", href: "/payments-check" },
        ],
      },
      {
        id: "products",
        label: "Products",
        href: "/products",
        icon: "grid",
        roles: ALL_ROLES,
        children: [
          { id: "collections", label: "Collections", href: "/collections" },
          { id: "inventory", label: "Inventory", href: "/inventory" },
          { id: "gift-cards", label: "Gift cards", href: "/gift-cards" },
          { id: "subscriptions", label: "Subscriptions", href: "/subscriptions" },
          { id: "bundles", label: "Bundles", href: "/bundles" },
        ],
      },
      {
        id: "customers",
        label: "Customers",
        href: "/customers",
        icon: "people",
        roles: ALL_ROLES,
        children: [{ id: "segments", label: "Groups", href: "/segments" }],
      },
      { id: "marketing", label: "Marketing", href: "/marketing", icon: "mail", roles: ALL_ROLES },
      {
        id: "discounts",
        label: "Discounts",
        href: "/discounts",
        icon: "tag",
        roles: ALL_ROLES,
        children: [{ id: "checkout-links", label: "Checkout links", href: "/checkout-links", roles: HUMAN_ROLES }],
      },
      {
        id: "content",
        label: "Content",
        href: "/content",
        icon: "document",
        roles: ALL_ROLES,
        children: [
          { id: "content-pages", label: "Pages", href: "/content/pages" },
          { id: "content-posts", label: "Blog posts", href: "/content/blog-posts" },
          { id: "content-landings", label: "Landing pages", href: "/content/landing-pages" },
          { id: "content-menus", label: "Menus", href: "/content/menus" },
          { id: "content-metaobjects", label: "Content types", href: "/content/metaobjects" },
          { id: "content-files", label: "Files", href: "/content/files" },
          { id: "content-redirects", label: "Redirects", href: "/content/redirects" },
        ],
      },
      { id: "markets", label: "Markets", href: "/markets", icon: "building", roles: ALL_ROLES },
      {
        id: "finance",
        label: "Finance",
        href: "/finance",
        icon: "receipt",
        roles: ALL_ROLES,
        scope: "finance",
        children: [
          { id: "payouts", label: "Payouts", href: "/finance/payouts" },
          { id: "transactions", label: "Transactions", href: "/finance/transactions" },
          { id: "disputes", label: "Chargebacks", href: "/finance/disputes" },
        ],
      },
      {
        id: "analytics",
        label: "Analytics",
        href: "/analytics",
        icon: "pie",
        roles: ALL_ROLES,
        children: [{ id: "reports", label: "Reports", href: "/reports" }],
      },
    ],
  },
  {
    group: "Settings",
    items: [
      {
        id: "settings",
        label: "Settings",
        href: "/settings",
        icon: "gear",
        roles: HUMAN_ROLES,
      },
      { id: "approvals", label: "Approvals", href: "/approvals", icon: "check", roles: ["agent"] },
    ],
  },
];

export type AdminNavItem = ShellNavItem & { readonly icon: AdminNavIconName };
export type AdminNavGroup = ShellNavGroup & { items: AdminNavItem[] };

/** Returns the menu's groups pre-filtered for the signed-in role (the menu itself never decides authz). */
export function navForRole(role: Role, scopes: readonly string[] = []): AdminNavGroup[] {
  const groups: AdminNavGroup[] = [];
  for (const group of NAV_SPEC) {
    const items: AdminNavItem[] = [];
    for (const item of group.items) {
      if (!item.roles.includes(role)) continue;
      if (item.scope !== undefined && role !== "owner" && !scopes.includes(item.scope)) continue;
      const children = (item.children ?? [])
        .filter((child) => (child.roles ?? item.roles).includes(role))
        .map(({ id, label, href }) => ({ id, label, href }));
      items.push({
        id: item.id,
        label: item.label,
        href: item.href,
        icon: item.icon,
        ...(children.length > 0 ? { children } : {}),
      });
    }
    if (items.length > 0) groups.push({ group: group.group, items });
  }
  return groups;
}

type CommandEntry = NonNullable<ShellProps["commands"]>[number];

export function commandsForRole(role: Role): CommandEntry[] {
  const commands: CommandEntry[] = [
    { id: "cmd-new-order", label: "Create order", href: "/drafts/new", group: "Create" },
    { id: "cmd-new-product", label: "Add product", href: "/products/new", group: "Create" },
    { id: "cmd-new-discount", label: "Create discount", href: "/discounts/new", group: "Create" },
    { id: "cmd-analytics", label: "Analytics overview", href: "/analytics", group: "Analytics" },
    { id: "cmd-reports", label: "Browse reports", href: "/reports", group: "Analytics" },
    { id: "cmd-pending-approvals", label: "Review pending approvals", href: "/approvals?status=pending", group: "Governance" },
    { id: "cmd-orders-paid", label: "Filter paid orders", href: "/orders?financial_status=paid", group: "Orders" },
  ];
  if (role === "owner" || role === "staff") {
    commands.push({ id: "cmd-tax-settings", label: "Taxes and duties", href: "/settings/taxes", group: "Operations" });
    commands.push({ id: "cmd-notifications", label: "Notifications", href: "/settings/notifications", group: "Operations" });
    commands.push({ id: "cmd-new-checkout-link", label: "Create checkout link", href: "/checkout-links/new", group: "Create" });
  }
  return commands;
}

const ID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const SEGMENT_LABELS: Record<string, string> = {
  orders: "Orders",
  drafts: "Drafts",
  "abandoned-checkouts": "Abandoned checkouts",
  collections: "Collections",
  segments: "Groups",
  marketing: "Marketing",
  markets: "Markets",
  finance: "Finance",
  payouts: "Payouts",
  transactions: "Transactions",
  disputes: "Chargebacks and inquiries",
  analytics: "Analytics",
  pages: "Pages",
  articles: "Blog posts",
  "blog-posts": "Blog posts",
  "landing-pages": "Landing pages",
  menus: "Menus",
  files: "Files",
  redirects: "Redirects",
  products: "Products",
  bundles: "Bundles",
  inventory: "Inventory",
  customers: "Customers",
  merge: "Merge customers",
  edit: "Edit",
  discounts: "Discounts",
  "checkout-links": "Checkout links",
  content: "Content",
  subscriptions: "Subscriptions",
  "gift-cards": "Gift cards",
  returns: "Returns",
  "payments-check": "Payments check",
  approvals: "Approvals",
  users: "Users and permissions",
  keys: "API and agent keys",
  settings: "Settings",
  notifications: "Notifications",
  taxes: "Taxes and duties",
  general: "General",
  checkout: "Checkout",
  policies: "Policies",
  refund_policy: "Return and refund policy",
  privacy_policy: "Privacy policy",
  terms_of_service: "Terms of service",
  shipping_policy: "Shipping policy",
  contact_information: "Contact information",
  legal_notice: "Legal notice",
  subscription_policy: "Purchase options cancellation policy",
  terms_of_sale: "Terms of sale",
  "customer-accounts": "Customer accounts",
  "custom-data": "Custom fields",
  metafields: "Metafield definitions",
  metaobjects: "Metaobject definitions",
  payments: "Payments",
  organization: "Organization",
  "partner-billing": "Partner billing",
  plan: "Plan",
  billing: "Billing",
  locations: "Locations",
  "sales-channels": "Sales channels",
  languages: "Languages",
  "customer-privacy": "Customer privacy",
  domains: "Domains",
  "customer-events": "Events and pixels",
  // Archway Commerce platform settings.
  archway: "Archway Commerce",
  media: "Media",
  email: "Email delivery",
  "payment-provider": "Payment provider credentials",
  "shipping-providers": "Shipping providers",
  hosting: "Hosting and URLs",
  "server-events": "Server-side events",
  agentic: "Agentic commerce",
  "api-access": "API and MCP access",
  data: "Data",
  "migrate-from-shopify": "Import from Shopify",
  reports: "Reports",
  "sales-by-product": "Sales by product",
  "sales-over-time": "Sales over time",
  "sales-by-discount": "Sales by discount",
  "orders-over-time": "Orders over time",
  "inventory-value": "Inventory value",
  "sales-by-channel": "Sales by channel",
  "sales-by-variant": "Sales by variant",
  "average-order-value": "Average order value",
  "returning-customer-rate": "Returning customer rate",
  sessions: "Sessions over time",
  "low-stock": "Low stock",
  apps: "Apps",
  develop: "Develop apps",
  functions: "Functions",
  install: "Install from GitHub",
  customer: "Customer notifications",
  staff: "Staff notifications",
  webhooks: "Webhooks",
  new: "New",
  levels: "Levels",
  items: "Item",
  transfers: "Transfers",
  "purchase-orders": "Purchase orders",
};

export function breadcrumbsForPath(pathname: string): ShellBreadcrumb[] {
  const segments = pathname.split("/").filter(Boolean);
  if (segments.length === 0) {
    return [{ label: "Home" }];
  }
  const crumbs: ShellBreadcrumb[] = [{ label: "Home", href: "/" }];
  let current = "";
  segments.forEach((seg, index) => {
    current += `/${seg}`;
    const isLast = index === segments.length - 1;
    // The number in an app's address is an id, which the admin never shows; any other id is not a name a person reads either: its crumb says "Details".
    const isAppId = segments[index - 1] === "apps" && /^\d+$/.test(seg);
    const isContentType = seg === "metaobjects" && (segments[index - 1] === "content" || segments[index - 1] === "custom-data");
    const label = isAppId
      ? "App details"
      : isContentType
        ? "Content types"
        : (SEGMENT_LABELS[seg] ?? (ID_SEGMENT.test(seg) ? "Details" : decodeURIComponent(seg)));
    crumbs.push(isLast ? { label } : { label, href: current });
  });
  return crumbs;
}

/** "packing-slips" is "Packing slips". Anything but plain words is an id, which is not a name a person reads. */
function wordsOf(segment: string): string {
  if (!/^[a-z]+([-_][a-z]+)*$/.test(segment)) return "Details";
  const words = segment.replace(/[-_]/g, " ");
  return words[0]!.toUpperCase() + words.slice(1);
}

/** The title bar for an address, shown until the page that is loading gives its own title. */
export function titleBarForPath(pathname: string, nav: readonly ShellNavGroup[]): { title: string; back?: { label: string; href: string } } {
  const crumbs = breadcrumbsForPath(pathname);
  const label = crumbs.at(-1)?.label ?? "Home";
  // A label the admin did not write is the address itself.
  const last = pathname.split("/").filter(Boolean).at(-1);
  const title = last !== undefined && label === decodeURIComponent(last) ? wordsOf(label) : label;
  const parent = crumbs.at(-2);
  const entry = findActiveEntry(nav, pathname, { homeHref: "/" });
  // A page of the menu has no way back, and neither has a page right below Home or Settings.
  if (!parent?.href || parent.href === "/" || parent.href === "/settings" || entry?.href === pathname) return { title };
  return { title, back: { label: parent.label, href: parent.href } };
}

export function roleLabel(role: Role): string {
  switch (role) {
    case "owner":
      return "Owner";
    case "staff":
      return "Staff";
    case "agent":
      return "Agent";
  }
}
