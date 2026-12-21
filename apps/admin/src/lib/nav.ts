import type { ShellBreadcrumb, ShellNavGroup, ShellProps } from "@archwayai/ui/shell";
import type { Role } from "./session.ts";

type ChildSpec = {
  id: string;
  label: string;
  href: string;
  roles?: readonly Role[];
};

type NavEntrySpec = {
  id: string;
  label: string;
  href: string;
  icon: string;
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
        icon: "inbox",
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
        icon: "tag",
        roles: ALL_ROLES,
        children: [
          { id: "collections", label: "Collections", href: "/collections" },
          { id: "inventory", label: "Inventory", href: "/inventory" },
          { id: "gift-cards", label: "Gift cards", href: "/gift-cards" },
          { id: "subscriptions", label: "Subscriptions", href: "/subscriptions" },
        ],
      },
      {
        id: "customers",
        label: "Customers",
        href: "/customers",
        icon: "users",
        roles: ALL_ROLES,
        children: [{ id: "segments", label: "Segments", href: "/segments" }],
      },
      { id: "marketing", label: "Marketing", href: "/marketing", icon: "megaphone", roles: ALL_ROLES },
      {
        id: "discounts",
        label: "Discounts",
        href: "/discounts",
        icon: "percent",
        roles: ALL_ROLES,
        children: [{ id: "checkout-links", label: "Checkout links", href: "/checkout-links", roles: HUMAN_ROLES }],
      },
      {
        id: "content",
        label: "Content",
        href: "/content",
        icon: "file-text",
        roles: ALL_ROLES,
        children: [
          { id: "content-pages", label: "Pages", href: "/content/pages" },
          { id: "content-posts", label: "Blog posts", href: "/content/blog-posts" },
          { id: "content-landings", label: "Landing pages", href: "/content/landing-pages" },
          { id: "content-menus", label: "Menus", href: "/content/menus" },
          { id: "content-files", label: "Files", href: "/content/files" },
          { id: "content-redirects", label: "URL redirects", href: "/content/redirects" },
        ],
      },
      { id: "markets", label: "Markets", href: "/markets", icon: "globe", roles: ALL_ROLES },
      {
        id: "finance",
        label: "Finance",
        href: "/finance",
        icon: "landmark",
        roles: ALL_ROLES,
        scope: "finance",
        // Staff reach transactions and disputes from Payouts, the summary and individual orders.
        children: [{ id: "payouts", label: "Payouts", href: "/finance/payouts" }],
      },
      {
        id: "analytics",
        label: "Analytics",
        href: "/analytics",
        icon: "bar-chart-3",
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
        icon: "settings",
        roles: HUMAN_ROLES,
      },
      { id: "approvals", label: "Approvals", href: "/approvals", icon: "shield-check", roles: ["agent"] },
    ],
  },
];

/** Returns the shell's nav groups pre-filtered for the signed-in role (the shell itself never decides authz). */
export function navForRole(role: Role, scopes: readonly string[] = []): ShellNavGroup[] {
  const groups: ShellNavGroup[] = [];
  for (const group of NAV_SPEC) {
    const items: ShellNavGroup["items"] = [];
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
    { id: "cmd-new-product", label: "Create product", href: "/products/new", group: "Create" },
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
  segments: "Segments",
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
  "custom-data": "Metafields and metaobjects",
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
  "customer-events": "Customer events",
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
    const label = isAppId ? "App details" : (SEGMENT_LABELS[seg] ?? (ID_SEGMENT.test(seg) ? "Details" : decodeURIComponent(seg)));
    crumbs.push(isLast ? { label } : { label, href: current });
  });
  return crumbs;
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
