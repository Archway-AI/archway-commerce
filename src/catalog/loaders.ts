// Request-scoped loaders for the catalog resolvers. One set lives as long as one GraphQL request (resolvers.ts keeps it
// next to the port). Calls made in the same turn of the event loop run as one batch. Product batches keep no result after
// the batch ends, so a read that follows a write in the same request (a cart mutation, then its merchandise) still sees the
// write. Only the shop policies, which no mutation changes, and products a by-handle query read stay for the request.
import type { CatalogPort, Collection, Policy, Product, ProductListQuery, ProductWindow, ProductWindowRequest } from "./port.ts";

/**
 * Calls to the returned function before the event loop's next turn share one `load`; keys within a batch are de-duplicated.
 * A microtask is too early here: resolvers that sit at different depths of one query reach the loader on different microtasks,
 * so a product page would split into several batches. `setImmediate` runs after all of that synchronous resolver work.
 */
export function tickBatch<V>(load: (keys: string[]) => Promise<Map<string, V>>) {
  let open: { keys: Set<string>; result: Promise<Map<string, V>> } | undefined;
  return (key: string): Promise<V | undefined> => {
    if (!open) {
      const keys = new Set<string>();
      open = { keys, result: new Promise((resolve) => setImmediate(resolve)).then(() => { open = undefined; return load([...keys]); }) };
    }
    open.keys.add(key);
    return open.result.then((found) => found.get(key));
  };
}

const memoBatches = new WeakMap<Map<string, Promise<unknown>>, Map<string, (key: string) => Promise<unknown>>>();

/** Returns a named `tickBatch` loader scoped to a request's `memo` map so callers share one batch per tick. */
export function memoBatcher<V>(
  memo: Map<string, Promise<unknown>>,
  name: string,
  load: (keys: string[]) => Promise<Map<string, V>>,
): (key: string) => Promise<V | undefined> {
  let loaders = memoBatches.get(memo);
  if (!loaders) memoBatches.set(memo, (loaders = new Map()));
  let loader = loaders.get(name) as ((key: string) => Promise<V | undefined>) | undefined;
  if (!loader) {
    loader = tickBatch(load);
    loaders.set(name, loader as (key: string) => Promise<unknown>);
  }
  return loader;
}

export type CatalogLoaders = ReturnType<typeof createLoaders>;

export function createLoaders(port: CatalogPort) {
  const product = tickBatch<Product | null>(async (ids) => new Map((await port.products({ ids })).map((p, i) => [ids[i], p])));
  const productCollections = tickBatch<Collection[]>((ids) => port.productCollectionsByProductIds(ids));
  // Product list windows asked in one turn are read together (port.settleWindows): a collections list asks one per collection. Each
  // settles on its own, so a window that fails fails its own field only.
  const asked = new Map<string, { q: ProductListQuery; req: ProductWindowRequest }>();
  const windows = tickBatch<PromiseSettledResult<ProductWindow>>(async (keys) => {
    const found = await port.settleWindows(keys.map((k) => asked.get(k)!));
    return new Map(keys.map((k, i) => [k, found[i]]));
  });
  let policies: Promise<Policy[]> | undefined;
  let sitemapIndex: ReturnType<CatalogPort["sitemapIndex"]> | undefined;
  // Products a by-handle read already loaded with their listing. Only query fields fill it, and a query writes nothing.
  const loaded = new Map<string, Product>();

  return {
    /** Products by uuid, in input order, null where one is hidden or missing. Calls in one turn of the event loop make one `port.products` call. */
    async products(ids: string[]): Promise<(Product | null)[]> {
      return Promise.all(ids.map(async (id) => loaded.get(id) ?? (await product(id)) ?? null));
    },
    /** A product's visible collections, batched across all products resolved in the same event-loop turn. */
    async productCollections(productId: string): Promise<Collection[]> {
      return (await productCollections(productId)) ?? [];
    },
    /**
     * A product by handle. A combined listing comes back in one call with its children, the owners of its variants, so a
     * page that asks for `variant.product` on each variant needs no second lookup.
     */
    async productByHandle(handle: string): Promise<Product | null> {
      const family = await port.listingFamily(handle);
      const listing = family.find((p) => p.handle === handle);
      if (!listing) return null;
      for (const product of family) loaded.set(product.id, product);
      return listing;
    },
    /** A window of a product list (`port.listWindow`). */
    productWindow(q: ProductListQuery, req: ProductWindowRequest): Promise<ProductWindow> {
      const key = JSON.stringify([q, req]);
      asked.set(key, { q, req });
      return windows(key).then((w) => { if (w!.status === "rejected") throw w!.reason; return w!.value; });
    },
    /** The shop's policies, read once per request. */
    policies: () => (policies ??= port.policies()),
    /** The shop's sitemap counts, read once per request. */
    sitemapIndex: () => (sitemapIndex ??= port.sitemapIndex()),
  };
}
