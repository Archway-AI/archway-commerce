import { formatMoney } from "./format.ts";

export type CommandEntry = {
  id: string;
  label: string;
  subtitle?: string | undefined;
  href: string;
  group: string;
  aliases?: string;
};

type RawOrder = {
  id: string;
  number: number;
  email?: string | null;
  customerName?: string | null;
  currency: string;
  totals?: { totalMinor?: string | number };
};

type RawProduct = {
  id: string;
  title: string;
  status?: string;
  vendor?: string | null;
};

type RawCustomer = {
  id: string;
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  redacted?: boolean;
};

export function mapOrderResults(orders: readonly RawOrder[]): CommandEntry[] {
  return orders.map((o) => {
    const who = o.customerName?.trim() || o.email?.trim() || "";
    const amount = o.totals?.totalMinor !== undefined ? formatMoney(o.totals.totalMinor, o.currency) : "";
    const subtitle = [who, amount].filter(Boolean).join(" · ") || undefined;
    return {
      id: `order:${o.id}`,
      label: `Order #${o.number}`,
      subtitle,
      href: `/orders/${o.number}`,
      group: "Orders",
    };
  });
}

export function mapProductResults(products: readonly RawProduct[]): CommandEntry[] {
  return products.map((p) => {
    const status = p.status?.replaceAll("_", " ").replace(/^./, letter => letter.toUpperCase());
    const subtitle = [status, p.vendor?.trim()].filter(Boolean).join(" · ") || undefined;
    return {
      id: `product:${p.id}`,
      label: p.title,
      subtitle,
      href: `/products/${p.id}`,
      group: "Products",
    };
  });
}

export function mapCustomerResults(customers: readonly RawCustomer[]): CommandEntry[] {
  return customers
    .filter((c) => !c.redacted)
    .map((c) => {
      const full = [c.firstName?.trim(), c.lastName?.trim()].filter(Boolean).join(" ");
      const email = c.email?.trim() || "";
      return {
        id: `customer:${c.id}`,
        label: full || email || "Customer",
        subtitle: full && email ? email : undefined,
        href: `/customers/${c.id}`,
        group: "Customers",
      };
    });
}

export function mergeCommandEntries(
  staticEntries: readonly CommandEntry[],
  liveEntries: readonly CommandEntry[],
  query: string,
): CommandEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [
    ...staticEntries.filter(entry => entry.group === "Recent"),
    ...staticEntries.filter(entry => entry.group === "Create" || entry.id === "cmd-pending-approvals").map(entry => ({ ...entry, group: "Do" })),
  ];
  // A full page name or former settings name must survive even a full page of record matches.
  const preferred = (entry: CommandEntry) => entry.group === "Settings" && q.length >= 2 &&
    (entry.label.toLowerCase() === q || entry.aliases?.toLowerCase().includes(q));
  const matchedStatic = staticEntries
    .filter((e) => e.label.toLowerCase().includes(q) || e.href.toLowerCase().includes(q) || e.aliases?.toLowerCase().includes(q))
    .sort((a, b) => Number(!!preferred(b)) - Number(!!preferred(a)))
    .slice(0, 8);
  if (q.length < 2 || liveEntries.length === 0) return matchedStatic;
  return [
    ...matchedStatic.filter(preferred),
    ...liveEntries.slice(0, 20 - matchedStatic.length),
    ...matchedStatic.filter(entry => !preferred(entry)),
  ];
}

async function safeJson<T>(url: string, signal: AbortSignal): Promise<T | null> {
  try {
    const res = await fetch(url, { signal, headers: { accept: "application/json" } });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

// Each open palette owns its bounded first pages. Keystrokes only cancel the
// server searches, never the reads shared by the rest of this palette.
export function loadRecentRecords(finance: boolean): Promise<CommandEntry[]> {
  const signal = new AbortController().signal;
  async function page(path: string, key: string, kind: string, route: string, field: string) {
    const data = await safeJson<Record<string, Record<string, unknown>[]>>(`/api/admin/${path}`, signal);
    const rows = data?.[key];
    if (!Array.isArray(rows)) return [];
    return rows.flatMap(row => {
      const order = row.order as { name?: string } | undefined;
      const label = key === "disputes" ? order?.name : key === "payouts" ? [row.arrivalDate, row.stripePayoutId].filter(Boolean).join(" · ") : row[field];
      if (typeof label !== "string" || !label || typeof row.id !== "string") return [];
      const id = key === "payouts" ? row.id.split("/").pop() : row.id;
      if (!id) return [];
      return [{ id: `${kind}:${id}`, label, subtitle: kind, group: kind,
        href: route === "/markets" ? `/markets?market=${encodeURIComponent(String(row.uuid ?? id))}` : `${route}/${encodeURIComponent(id)}` }];
    });
  }
  return Promise.all([
    page("returns?first=50", "returns", "Returns", "/returns", "name"),
    page("inventory/transfers?limit=50", "inventoryTransfers", "Transfers", "/inventory/transfers", "name"),
    page("pages?first=50", "pages", "Pages", "/content/pages", "title"),
    page("articles?first=50", "articles", "Posts", "/content/blog-posts", "title"),
    page("markets?first=50", "markets", "Markets", "/markets", "name"),
    ...(finance ? [
      page("finance/disputes?limit=20", "disputes", "Chargebacks", "/finance/disputes", "name"),
      page("finance/payouts?limit=20", "payouts", "Payouts", "/finance/payouts", "arrivalDate"),
    ] : []),
  ]).then(groups => groups.flat());
}

export async function searchLiveRecords(query: string, signal: AbortSignal, recent?: Promise<CommandEntry[]>): Promise<CommandEntry[]> {
  const q = query.trim();
  if (q.length < 2 || signal.aborted) return [];
  const encoded = encodeURIComponent(q);
  const [ordersRes, productsRes, customersRes, more, pages] = await Promise.all([
    safeJson<{ orders?: RawOrder[] }>(`/api/admin/orders?q=${encoded}&limit=5`, signal),
    safeJson<{ products?: RawProduct[] }>(`/api/admin/products?q=${encoded}&first=5`, signal),
    safeJson<{ customers?: RawCustomer[] }>(`/api/admin/customers?q=${encoded}&first=5&redacted=false`, signal),
    otherRecords(q, signal),
    recent ?? [],
  ]);
  if (signal.aborted) return [];
  return [
    ...mapOrderResults(ordersRes?.orders ?? []).slice(0, 5),
    ...mapProductResults(productsRes?.products ?? []).slice(0, 5),
    ...mapCustomerResults(customersRes?.customers ?? []).slice(0, 5),
    ...more,
    ...pages.filter(item => item.label.toLowerCase().includes(q.toLowerCase())).slice(0, 5),
  ];
}

async function otherRecords(query: string, signal: AbortSignal) {
  const q = encodeURIComponent(query);
  async function list<T extends { id: string }>(
    path: string, key: string, group: string, route: string, label: (row: T) => string,
  ): Promise<CommandEntry[]> {
    const result = await safeJson<Record<string, T[]>>(`/api/admin/${path}`, signal);
    const rows = result?.[key];
    if (!Array.isArray(rows)) return [];
    return rows.flatMap(row => {
      const name = label(row);
      if (!row.id || !name) return [];
      return [{ id: `${group}:${row.id}`, label: name, group, href: `${route}/${encodeURIComponent(row.id)}` }];
    }).slice(0, 5);
  }
  const reads = [
    list<{ id: string; checkoutNumber: string }>(`abandoned-checkouts?q=${q}&limit=5`, "abandonedCheckouts", "Abandoned checkouts", "/abandoned-checkouts", r => String(r.checkoutNumber)),
    list<{ id: string; title: string }>(`collections?q=${q}&first=5`, "collections", "Collections", "/collections", r => r.title),
    list<{ id: string; name: string }>(`purchase-orders?q=${q}&limit=5`, "purchaseOrders", "Purchase orders", "/inventory/purchase-orders", r => r.name),
  ];
  if (/^[a-z0-9]{2,4}$/i.test(query)) reads.push(
    list<{ id: string; lastCharacters: string }>(`gift-cards?q=${q}&first=5`, "giftCards", "Gift cards", "/gift-cards", r => r.lastCharacters),
  );
  return (await Promise.all(reads)).flat();
}
