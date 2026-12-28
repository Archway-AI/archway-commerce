/** Pure helpers behind IndexTable: filter query strings, saved views, and cursor paging. No React, no I/O. */

export type SavedView = { id: string; name: string; query: string };

/** Params that page through results, and the metrics strip's date range (it sets the strip, not the list): never part of a saved view or a filter chip. */
const PAGING = new Set(["cursor", "back", "range", "shown"]);

export type RawParams = Record<string, string | string[] | undefined>;

/** The filter part of the URL (search, filters, sort), canonical: sorted keys, no paging, no empties. */
export function filterQuery(params: RawParams): string {
  const out = new URLSearchParams();
  for (const key of Object.keys(params).sort()) {
    if (PAGING.has(key)) continue;
    const raw = params[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (value !== undefined && value.trim() !== "") out.set(key, value.trim());
  }
  return out.toString();
}

/** Same canonical form for a stored view's query, so "q=a&status=x" equals "status=x&q=a". */
export function canonicalQuery(query: string): string {
  const entries: RawParams = {};
  for (const [k, v] of new URLSearchParams(query)) entries[k] = v;
  return filterQuery(entries);
}

/** The saved view whose query equals the current filters, if any. */
export function activeView(views: readonly SavedView[], params: RawParams): SavedView | undefined {
  const current = filterQuery(params);
  if (current === "") return undefined;
  return views.find((v) => canonicalQuery(v.query) === current);
}

export const MAX_VIEWS_PER_RESOURCE = 8;
export const MAX_VIEW_NAME = 40;

export type AddViewResult = { ok: true; views: SavedView[] } | { ok: false; error: string };

export function addView(existing: readonly SavedView[], name: string, query: string, id: string): AddViewResult {
  const trimmed = name.trim().slice(0, MAX_VIEW_NAME);
  const canonical = canonicalQuery(query);
  if (trimmed === "") return { ok: false, error: "Give the view a name." };
  if (canonical === "") return { ok: false, error: "Set a search or a filter before saving a view." };
  if (existing.some((v) => v.name.toLowerCase() === trimmed.toLowerCase())) {
    return { ok: false, error: `A view named "${trimmed}" already exists.` };
  }
  if (existing.some((v) => canonicalQuery(v.query) === canonical)) {
    return { ok: false, error: "These filters are already saved as a view." };
  }
  if (existing.length >= MAX_VIEWS_PER_RESOURCE) return { ok: false, error: "Delete a view before saving another." };
  return { ok: true, views: [...existing, { id, name: trimmed, query: canonical }] };
}

/** Cursor paging without a prev cursor from the engine: `back` carries the cursors we left, newest last. */
export function pageHrefs(
  basePath: string,
  params: RawParams,
  nextCursor: string | null,
): { prevHref: string | undefined; nextHref: string | undefined } {
  const first = (k: string): string => {
    const v = params[k];
    return (Array.isArray(v) ? v[0] : v) ?? "";
  };
  const filters = new URLSearchParams(filterQuery(params));
  const cursor = first("cursor");
  const back = first("back") === "" ? [] : first("back").split(",");
  const href = (q: URLSearchParams) => (q.size > 0 ? `${basePath}?${q.toString()}` : basePath);

  let nextHref: string | undefined;
  if (nextCursor) {
    const q = new URLSearchParams(filters);
    q.set("cursor", nextCursor);
    const trail = cursor ? [...back, cursor] : back;
    if (trail.length > 0) q.set("back", trail.join(","));
    nextHref = href(q);
  }

  let prevHref: string | undefined;
  if (cursor) {
    const q = new URLSearchParams(filters);
    const prev = back[back.length - 1];
    if (prev !== undefined) {
      q.set("cursor", prev);
      const rest = back.slice(0, -1);
      if (rest.length > 0) q.set("back", rest.join(","));
    }
    prevHref = href(q);
  }
  return { prevHref, nextHref };
}

/** Parses a server-side sort param like `total_desc` into `{ key, dir }`. */
export function parseServerSort(raw: string | undefined, fallback?: string): { key: string; dir: 1 | -1 } | null {
  const value = (raw?.trim() || fallback?.trim() || "").toLowerCase();
  const match = /^([a-z0-9_]+)_(asc|desc)$/.exec(value);
  if (!match) return null;
  return { key: match[1]!, dir: match[2] === "asc" ? 1 : -1 };
}

const DESC_FIRST_SORT_KEYS = new Set(["date", "order", "total", "products", "updated"]);

/** Computes the next server-side sort param when clicking column `columnKey`. */
export function nextServerSort(columnKey: string, currentRaw: string | undefined, fallback?: string): string {
  const cur = parseServerSort(currentRaw, fallback);
  if (cur?.key === columnKey) {
    return `${columnKey}_${cur.dir === 1 ? "desc" : "asc"}`;
  }
  return `${columnKey}_${DESC_FIRST_SORT_KEYS.has(columnKey) ? "desc" : "asc"}`;
}

/** Builds a built-in view tab href that preserves the active server-side `sort` param. */
export function tabHrefWithSort(pathname: string, tabQuery: string, sort: string | undefined): string {
  const q = new URLSearchParams(tabQuery);
  if (sort?.trim() && !q.has("sort")) q.set("sort", sort.trim());
  return q.size > 0 ? `${pathname}?${q.toString()}` : pathname;
}


/** Reveal more rows from a complete result. Previously shared cursor URLs still open their original page. */
export function visiblePage<T>(items: readonly T[], path: string, params: Record<string, string>, step: number) {
  if (params.cursor) {
    const offset = Math.max(0, Number.parseInt(params.cursor, 10) || 0);
    const end = offset + 20;
    return { items: items.slice(offset, end), moreHref: undefined, ...pageHrefs(path, params, end < items.length ? String(end) : null) };
  }
  const requested = Number(params.shown);
  const shown = Number.isSafeInteger(requested) && requested >= step ? requested : step;
  const query = new URLSearchParams(params);
  query.delete("back");
  query.set("shown", String(Math.min(items.length, shown + step)));
  return { items: items.slice(0, shown), moreHref: shown < items.length ? `${path}?${query}` : undefined, prevHref: undefined, nextHref: undefined };
}
