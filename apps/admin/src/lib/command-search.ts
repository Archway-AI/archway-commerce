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

type RecordPage = { entries: CommandEntry[]; incomplete: boolean };

async function readRecords<T extends { id: string }>(
  path: string, key: string, signal: AbortSignal, map: (row: T) => CommandEntry | undefined | null,
): Promise<RecordPage> {
  const data = await safeJson<Record<string, T[]>>(`/api/admin/${path}`, signal);
  const rows = data?.[key];
  const entries: CommandEntry[] = [];
  if (!Array.isArray(rows)) return { entries, incomplete: true };

  let incomplete = false;
  for (const row of rows) {
    try {
      const entry = map(row);
      if (entry === undefined) continue; // A redacted customer is intentionally excluded.
      if (typeof row?.id !== "string" || !row.id.trim() || typeof entry?.label !== "string" || !entry.label.trim()) {
        incomplete = true;
        continue;
      }
      entries.push(entry);
    } catch {
      // A malformed row must not erase the other matches on this page.
      incomplete = true;
    }
  }
  return { entries, incomplete };
}

// Each open palette owns its bounded first pages. A retry keeps completed
// pages, including empty ones. Keystrokes cancel only the typed searches.
export async function loadRecentRecords(previous?: Promise<RecordPage[]>): Promise<RecordPage[]> {
  const signal = new AbortController().signal;
  const cached = previous ? await previous : [];
  const pages = [
    ["returns?first=50", "returns", "Returns", "/returns", "name"],
    ["inventory/transfers?limit=50", "inventoryTransfers", "Transfers", "/inventory/transfers", "name"],
    ["pages?first=50", "pages", "Pages", "/content/pages", "title"],
    ["articles?first=50", "articles", "Posts", "/content/blog-posts", "title"],
  ] as const;
  return Promise.all(pages.map(([path, key, kind, route, field], index) => {
    const page = cached[index];
    if (page && !page.incomplete) return page;
    return readRecords<{ id: string; name?: string; title?: string }>(path, key, signal, row => ({
      id: `${kind}:${row.id}`, label: row[field] ?? "", subtitle: kind, group: kind,
      href: `${route}/${encodeURIComponent(row.id)}`,
    }));
  }));
}

type PaletteRequest = {
  scope: string;
  recent: Promise<RecordPage[]> | undefined;
  failedQuery?: string;
};

export function createPaletteSearch() {
  const requests = new WeakMap<Element, PaletteRequest>();
  return (palette: Element | null, scope: string, query: string) => {
    const previous = palette ? requests.get(palette) : undefined;
    const sameScope = previous?.scope === scope;
    const request: PaletteRequest = { scope, recent: sameScope ? previous.recent : undefined };
    if (palette) requests.set(palette, request);

    // The frame sends the identical query on Try again. Even an edit cancelled
    // during the debounce replaces this request and disarms that retry.
    const retry = sameScope && previous.failedQuery === query;
    return {
      current: () => !palette || requests.get(palette) === request,
      failed: () => { request.failedQuery = query; },
      recent: () => {
        if (!palette || query.trim().length < 2) return undefined;
        if (!request.recent || retry) request.recent = loadRecentRecords(request.recent);
        return request.recent;
      },
    };
  };
}

export async function searchLiveRecords(
  query: string, signal: AbortSignal, recent?: Promise<RecordPage[]>, onIncomplete?: () => void,
): Promise<CommandEntry[]> {
  const q = query.trim();
  if (q.length < 2 || signal.aborted) return [];
  const encoded = encodeURIComponent(q);
  const reads = [
    readRecords<RawOrder>(`orders?q=${encoded}&limit=5`, "orders", signal, row =>
      Number.isSafeInteger(row.number) ? mapOrderResults([row])[0] : null),
    readRecords<RawProduct>(`products?q=${encoded}&first=5`, "products", signal, row => mapProductResults([row])[0]),
    readRecords<RawCustomer>(`customers?q=${encoded}&first=5&redacted=false`, "customers", signal, row => mapCustomerResults([row])[0]),
    ...otherRecordReads(q, signal),
  ];
  const [live, pages] = await Promise.all([Promise.all(reads), recent ?? []]);
  if (signal.aborted) return [];
  if (live.some(page => page.incomplete) || pages.some(page => page.incomplete)) onIncomplete?.();
  return [
    ...live.flatMap(page => page.entries.slice(0, 5)),
    ...pages.flatMap(page => page.entries).filter(item => item.label.toLowerCase().includes(q.toLowerCase())).slice(0, 5),
  ];
}

function otherRecordReads(query: string, signal: AbortSignal) {
  const q = encodeURIComponent(query);
  function list<T extends { id: string }>(
    path: string, key: string, group: string, route: string, label: (row: T) => string,
  ) {
    return readRecords<T>(path, key, signal, row => ({
      id: `${group}:${row.id}`, label: label(row), group, href: `${route}/${encodeURIComponent(row.id)}`,
    }));
  }
  const reads = [
    list<{ id: string; checkoutNumber: string }>(`abandoned-checkouts?q=${q}&limit=5`, "abandonedCheckouts", "Abandoned checkouts", "/abandoned-checkouts", r => r.checkoutNumber),
    list<{ id: string; title: string }>(`collections?q=${q}&first=5`, "collections", "Collections", "/collections", r => r.title),
  ];
  if (/^[a-z0-9]{2,4}$/i.test(query)) reads.push(
    list<{ id: string; lastCharacters: string }>(`gift-cards?q=${q}&first=5`, "giftCards", "Gift cards", "/gift-cards", r => r.lastCharacters),
  );
  return reads;
}
