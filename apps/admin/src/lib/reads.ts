import { engineOrgFetch } from "./engine.ts";
import type {
  CustomerListResponse,
  CustomerSummary,
  PageInfo,
  ProductListResponse,
  ProductSummary,
} from "./engine-types.ts";
import { neighbours } from "./format.ts";
import type { SessionData } from "./session.ts";

/** One result shape for every list read: a page of rows, the cursor of the next page, or the engine's error. */
export type Loaded<T> = {
  items: T[];
  nextCursor: string | null;
  error: string | undefined;
};

const EMPTY = { items: [] as never[], nextCursor: null, error: undefined };

export async function loadList<K extends string, T>(
  session: SessionData,
  path: string,
  key: K,
  query: URLSearchParams,
): Promise<Loaded<T>> {
  const qs = query.size > 0 ? `?${query.toString()}` : "";
  const res = await engineOrgFetch<Record<K, T[]> & { pageInfo?: PageInfo }>(session, `${path}${qs}`);
  if (res.ok) {
    return { ...EMPTY, items: res.data[key] ?? [], nextCursor: res.data.pageInfo?.nextCursor ?? null };
  }
  return { ...EMPTY, error: res.error };
}

/** The first/after paging parameters the engine's list reads take. */
export function pagingQuery(params: Record<string, string>, extra: Record<string, string> = {}): URLSearchParams {
  const q = new URLSearchParams({ first: "20" });
  if (params.cursor) q.set("after", params.cursor);
  for (const [k, v] of Object.entries(extra)) if (v !== "") q.set(k, v);
  return q;
}

export function matchesNeedle(needle: string, ...fields: (string | null | undefined)[]): boolean {
  const n = needle.toLowerCase();
  return fields.some((f) => (f ?? "").toLowerCase().includes(n));
}

/** The list filters the engine applies across every page, for its list and its CSV export alike (src/admin/list-filters.ts). */
const engineFilters = (params: Record<string, string>, keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, params[k] ?? ""]));

/** Products, a page at a time (GET /products?first=&after=&status=&q=&vendor=&type=&tag=&sort=). */
export async function loadProducts(session: SessionData, params: Record<string, string>): Promise<Loaded<ProductSummary>> {
  const extra = {
    ...engineFilters(params, ["status", "q", "vendor", "type", "tag"]),
    sort: params.sort?.trim() || "created_desc",
  };
  const res = await engineOrgFetch<ProductListResponse>(session, `/products?${pagingQuery(params, extra).toString()}`);
  if (!res.ok) return { ...EMPTY, error: res.error };
  return { ...EMPTY, items: res.data.products, nextCursor: res.data.pageInfo?.nextCursor ?? null };
}

type ProductEditorMeta = {
  vendors: string[];
  productTypes: string[];
  prev: Pick<ProductSummary, "id" | "title"> | null;
  next: Pick<ProductSummary, "id" | "title"> | null;
  imageUrl?: string | null | undefined;
};

export async function loadProductEditorMeta(session: SessionData, productId?: string): Promise<ProductEditorMeta> {
  const path = "/products?fields=editor_meta" + (productId ? `&productId=${encodeURIComponent(productId)}` : "");
  const res = await engineOrgFetch<ProductEditorMeta | ProductListResponse>(session, path);
  if (!res.ok || !res.data) return { vendors: [], productTypes: [], prev: null, next: null };
  if (!("products" in res.data)) return res.data;

  // Older engines ignore fields. Reuse the returned page without a second request.
  const { products } = res.data;
  const current = (p: ProductSummary) => p.id === productId;
  return {
    vendors: [...new Set(products.map((p) => p.vendor).filter((v): v is string => Boolean(v)))],
    productTypes: [...new Set(products.map((p) => p.productType).filter((v): v is string => Boolean(v)))],
    ...neighbours(products, current),
    imageUrl: products.find(current)?.imageUrl,
  };
}

/** Customers, a page at a time (GET /customers?first=&after=&q=&marketing=&tag=). */
export async function loadCustomers(session: SessionData, params: Record<string, string>): Promise<Loaded<CustomerSummary>> {
  const res = await engineOrgFetch<CustomerListResponse>(session, `/customers?${pagingQuery(params, engineFilters(params, ["q", "marketing", "tag"])).toString()}`);
  if (!res.ok) return { ...EMPTY, error: res.error };
  return { ...EMPTY, items: res.data.customers, nextCursor: res.data.pageInfo?.nextCursor ?? null };
}

/** Pages a list the engine returns whole, with the same cursor trail the engine lists use (cursor = offset). */
export function slicePage<T>(items: readonly T[], params: Record<string, string>, size = 20): { items: T[]; nextCursor: string | null } {
  const offset = Math.max(0, Number.parseInt(params.cursor ?? "0", 10) || 0);
  const end = offset + size;
  return { items: items.slice(offset, end), nextCursor: end < items.length ? String(end) : null };
}
