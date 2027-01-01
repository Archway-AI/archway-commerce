export type StoreSelectedItem = {
  id: string;
  version: number;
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
    items.push({ id, version, ...(linkValue ? { linkValue } : {}) });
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

type SelectionPage = { ok: boolean; data: Record<string, unknown> | null; error: string | null };

/** The GET may finish after Clear or a page change. Ignore it before requesting any further page. */
export async function readStoreSelection(
  config: SelectAllConfig,
  initial: StoreSelectedItem[],
  signal: AbortSignal,
  read: (path: string) => Promise<SelectionPage>,
): Promise<{ items: StoreSelectedItem[]; capped: boolean } | { error: string } | null> {
  const max = config.max ?? DEFAULT_STORE_SELECTION_MAX;
  const failed = "Could not load matching items across pages.";
  let items = initial;
  let cursor: string | null = null;
  try {
    for (let page = 0; page < 10; page += 1) {
      if (signal.aborted) return null;
      const response = await read(buildStorePagePath(config, cursor, Math.min(100, max)));
      if (signal.aborted) return null;
      if (!response.ok || !response.data) return { error: response.error ?? failed };
      const extracted = extractStorePageItems(response.data, config);
      const merged = mergeStoreSelected(items, extracted.items, max);
      items = merged.items;
      cursor = extracted.nextCursor;
      if (merged.capped || (cursor && items.length >= max)) return { items, capped: true };
      if (!cursor) return { items, capped: false };
    }
    return { items, capped: true };
  } catch {
    return signal.aborted ? null : { error: failed };
  }
}
