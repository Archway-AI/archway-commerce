export type StoreSelectedItem = {
  id: string;
  version: number;
  label?: string | undefined;
  linkValue?: string | undefined;
};

export type SelectAllConfig = {
  listPath: string;
  responseKey: string;
  query?: Record<string, string> | undefined;
  linkField?: string | undefined;
  max?: number | undefined;
};

export const DEFAULT_STORE_SELECTION_MAX = 100;

export function buildStorePagePath(
  config: SelectAllConfig,
  cursor: string | null,
  limit = 100,
): string {
  const qs = new URLSearchParams();
  qs.set("limit", String(limit));
  for (const [k, v] of Object.entries(config.query ?? {})) {
    if (v.trim() !== "") qs.set(k, v.trim());
  }
  if (cursor) qs.set("cursor", cursor);
  const sep = config.listPath.includes("?") ? "&" : "?";
  return `${config.listPath}${sep}${qs.toString()}`;
}

export function extractStorePageItems(
  data: Record<string, unknown> | null | undefined,
  config: SelectAllConfig,
): { items: StoreSelectedItem[]; nextCursor: string | null } {
  if (!data || typeof data !== "object") return { items: [], nextCursor: null };
  const raw = data[config.responseKey];
  const list = Array.isArray(raw) ? raw : [];
  const items: StoreSelectedItem[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id : "";
    if (!id) continue;
    const version = typeof rec.version === "number" && Number.isFinite(rec.version) ? rec.version : 1;
    const rawLink = config.linkField ? rec[config.linkField] : undefined;
    const linkValue = rawLink !== undefined && rawLink !== null ? String(rawLink) : undefined;
    let label: string | undefined;
    if (config.responseKey === "customers") {
      label = [rec.firstName, rec.lastName, rec.email].filter(v => typeof v === "string" && v).join(" · ");
    } else if (config.responseKey === "giftCards" && typeof rec.lastCharacters === "string") {
      const balance = rec.balance as { amount?: string; currencyCode?: string } | undefined;
      label = `Ending ${rec.lastCharacters}` + (balance?.amount && balance.currencyCode ? ` · ${balance.amount} ${balance.currencyCode}` : "");
    }
    items.push({ id, version, ...(label ? { label } : {}), ...(linkValue ? { linkValue } : {}) });
  }
  const pageInfo = data.pageInfo as { nextCursor?: unknown; hasNextPage?: unknown } | undefined;
  const nextCursor =
    pageInfo && typeof pageInfo.nextCursor === "string" && pageInfo.nextCursor
      ? pageInfo.nextCursor
      : null;
  return { items, nextCursor };
}

export function mergeStoreSelected(
  existing: readonly StoreSelectedItem[],
  incoming: readonly StoreSelectedItem[],
  max = DEFAULT_STORE_SELECTION_MAX,
): { items: StoreSelectedItem[]; capped: boolean } {
  const seen = new Set(existing.map((x) => x.id));
  const out = [...existing];
  let capped = false;
  for (const item of incoming) {
    if (seen.has(item.id)) continue;
    if (out.length >= max) {
      capped = true;
      break;
    }
    seen.add(item.id);
    out.push(item);
  }
  return { items: out, capped };
}
