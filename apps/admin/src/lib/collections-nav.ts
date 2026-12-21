/** Pure navigation helpers for Collections list -> detail/create -> return to filtered list. */

type RawParams = Record<string, string | string[] | undefined>;

const LIST_PARAM_KEYS = ["back", "cursor", "kind", "q", "sort", "status"] as const;

export function collectionsListHref(params: RawParams): string {
  const out = new URLSearchParams();
  for (const key of LIST_PARAM_KEYS) {
    const raw = params[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (value !== undefined && value.trim() !== "") out.set(key, value.trim());
  }
  return out.size > 0 ? `/collections?${out.toString()}` : "/collections";
}

export function safeCollectionsReturnHref(returnTo: string | undefined): string {
  if (!returnTo) return "/collections";
  const trimmed = returnTo.trim();
  if (trimmed === "/collections") return "/collections";
  if (trimmed.startsWith("/collections?") && !trimmed.includes("\n") && !trimmed.includes("\r")) {
    return trimmed;
  }
  return "/collections";
}

function appendReturnTo(basePath: string, listHref: string): string {
  if (listHref === "/collections") return basePath;
  return `${basePath}?returnTo=${encodeURIComponent(listHref)}`;
}

export function collectionDetailHref(id: string, params: RawParams): string {
  return appendReturnTo(`/collections/${encodeURIComponent(id)}`, collectionsListHref(params));
}

export function collectionNewHref(params: RawParams): string {
  return appendReturnTo("/collections/new", collectionsListHref(params));
}

export function createdCollectionRedirect(
  data: { id?: string; collection?: { id?: string } } | null | undefined,
  returnTo?: string,
): string {
  const safeBack = safeCollectionsReturnHref(returnTo);
  const createdId = data?.id ?? data?.collection?.id;
  if (!createdId) return safeBack;
  return appendReturnTo(`/collections/${encodeURIComponent(createdId)}`, safeBack);
}
