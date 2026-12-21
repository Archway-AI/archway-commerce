// The Export button: a link to the engine's CSV export (GET /<resource>/export.csv) through the admin proxy.
// The engine pages through every record and applies the same filters as its list, so the file holds what the list shows.

const STRIP_KEYS = new Set(["cursor", "prev", "view", "range", "sort", "dir"]);

export type ExportResource = "orders" | "products" | "customers" | "discounts" | "gift-cards" | "inventory" | "redirects";

export function exportHref(resource: ExportResource, params: Record<string, string>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (!v || STRIP_KEYS.has(k)) continue;
    qs.set(k, v);
  }
  const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
  return `/api/admin/${resource}/export.csv${suffix}`;
}

/** A finance CSV through the proxy: `payouts/export.csv` or `payouts/<payoutId>/transactions.csv`, with the list's filters. */
export function financeExportHref(path: "payouts/export.csv" | `payouts/${string}/transactions.csv`, params: Record<string, string> = {}): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (!v || STRIP_KEYS.has(k)) continue;
    qs.set(k, v);
  }
  return `/api/admin/finance/${path}${qs.size > 0 ? `?${qs.toString()}` : ""}`;
}
