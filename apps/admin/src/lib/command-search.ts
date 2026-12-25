import { formatMoney } from "./format.ts";

export type CommandEntry = {
  id: string;
  label: string;
  subtitle?: string | undefined;
  href: string;
  group: string;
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
    const subtitle = [p.status, p.vendor?.trim()].filter(Boolean).join(" · ") || undefined;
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
  if (!q) return staticEntries.slice(0, 14);
  const matchedStatic = staticEntries
    .filter((e) => e.label.toLowerCase().includes(q) || e.href.toLowerCase().includes(q))
    .slice(0, 8);
  if (q.length < 2 || liveEntries.length === 0) return matchedStatic;
  return [...liveEntries, ...matchedStatic].slice(0, 20);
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

export async function searchLiveRecords(query: string, signal: AbortSignal): Promise<CommandEntry[]> {
  const q = query.trim();
  if (q.length < 2) return [];
  const encoded = encodeURIComponent(q);
  const [ordersRes, productsRes, customersRes] = await Promise.all([
    safeJson<{ orders?: RawOrder[] }>(`/api/admin/orders?q=${encoded}&limit=5`, signal),
    safeJson<{ products?: RawProduct[] }>(`/api/admin/products?q=${encoded}&limit=5`, signal),
    safeJson<{ customers?: RawCustomer[] }>(`/api/admin/customers?q=${encoded}&limit=5&redacted=false`, signal),
  ]);
  if (signal.aborted) return [];
  return [
    ...mapOrderResults(ordersRes?.orders ?? []),
    ...mapProductResults(productsRes?.products ?? []),
    ...mapCustomerResults(customersRes?.customers ?? []),
  ];
}
