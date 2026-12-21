// The Storefront requests the load run and load/statements.ts send: the recorded queries (conformance/fixtures) pointed at the seeded catalogue.
import { storefrontQueryByOp } from "../conformance/lib/oracle.ts";

const queryOf = (op: string) => storefrontQueryByOp(op).query;
export const Q = {
  collection: queryOf("collectionProducts"), product: queryOf("getProductByHandleWithBundles"), search: queryOf("searchProducts"),
  predictive: queryOf("PredictiveSearch"), cartCreate: queryOf("CartCreate"), cartAdd: queryOf("CartLinesAdd"), cartUpdate: queryOf("CartLinesUpdate"),
};

/** Sends one Storefront request as one shop and returns the response body. */
export type Call = (query: string, variables: Record<string, unknown>) => Promise<{ data?: Record<string, any>; errors?: unknown }>;
export type Handles = { collections: string[]; products: string[]; variants: string[] };
export type Step = { query: string; variables: Record<string, unknown>; ok: (data: Record<string, any>) => boolean };

/** One shop's collection handles, product handles and in-stock variant ids, read through its own Storefront API. */
export async function discover(call: Call): Promise<Handles> {
  const list = await call(`query($first:Int){collections(first:$first){nodes{handle}}}`, { first: 50 });
  if (list.errors || !list.data?.collections.nodes.length) throw new Error(`no collections (${JSON.stringify(list).slice(0, 200)}); run load/seed.ts first`);
  const page = await call(`query($first:Int){products(first:$first){nodes{handle variants(first:3){nodes{id availableForSale}}}}}`, { first: 100 });
  const h: Handles = { collections: list.data.collections.nodes.map((c: any) => c.handle), products: [], variants: [] };
  for (const p of page.data?.products.nodes ?? []) {
    h.products.push(p.handle);
    for (const v of p.variants.nodes) if (v.availableForSale) h.variants.push(v.id);
  }
  if (!h.products.length || !h.variants.length) throw new Error("no products to load");
  return h;
}

const rnd = <T>(list: T[]) => list[Math.floor(Math.random() * list.length)];
const SIZES = ["S", "M", "L"];
const WORDS = ["canvas", "linen", "wool", "classic", "studio", "field", "harbor", "summit", "ember", "north", "atlas", "cedar"];
export type Cart = { id: string; lineId: string };

/** The scenarios. `cart` hands out a cart that exists (cart_add and cart_update need one). Weights make the mixed run. */
export const SCENARIOS: { name: string; weight: number; plan: (h: Handles, cart: () => Promise<Cart>) => Promise<Step> | Step }[] = [
  // The home page: a featured collection.
  { name: "home", weight: 20, plan: (h) => ({ query: Q.collection, variables: { handle: rnd(h.collections), first: 12, reverse: false, sortKey: "COLLECTION_DEFAULT" }, ok: (d) => !!d.collection }) },
  // A collection page with the filters a shopper clicks: availability, a size, a vendor. The response carries the filter counts.
  { name: "collection_filtered", weight: 20, plan: (h) => ({
    query: Q.collection, ok: (d) => !!d.collection,
    variables: { handle: rnd(h.collections), first: 24, reverse: false, sortKey: "COLLECTION_DEFAULT", filters: rnd([[{ available: true }], [{ variantOption: { name: "Size", value: rnd(SIZES) } }], [{ available: true }, { productVendor: `Vendor ${1 + Math.floor(Math.random() * 20)}` }]]) } }) },
  { name: "product_page", weight: 25, plan: (h) => ({ query: Q.product, variables: { handle: rnd(h.products) }, ok: (d) => !!d.product }) },
  { name: "search", weight: 10, plan: () => ({ query: Q.search, variables: { first: 24, query: rnd(WORDS), productFilters: [{ available: true }], reverse: false, sortKey: "RELEVANCE" }, ok: (d) => !!d.search }) },
  { name: "predictive_search", weight: 10, plan: () => ({ query: Q.predictive, variables: { limit: 3, limitScope: "EACH", term: rnd(WORDS).slice(0, 4), types: ["PRODUCT", "QUERY"], unavailableProducts: "HIDE" }, ok: (d) => !!d.predictiveSearch }) },
  { name: "cart_create", weight: 5, plan: (h) => ({ query: Q.cartCreate, variables: { input: { lines: [{ merchandiseId: rnd(h.variants), quantity: 1 }] } }, ok: (d) => !!d.cartCreate?.cart }) },
  { name: "cart_add", weight: 5, plan: async (h, cart) => ({ query: Q.cartAdd, variables: { cartId: (await cart()).id, lines: [{ merchandiseId: rnd(h.variants), quantity: 1 }] }, ok: (d) => !!d.cartLinesAdd?.cart }) },
  { name: "cart_update", weight: 3, plan: async (_h, cart) => { const c = await cart(); return { query: Q.cartUpdate, variables: { cartId: c.id, lines: [{ id: c.lineId, quantity: 1 + Math.floor(Math.random() * 3) }] }, ok: (d) => !!d.cartLinesUpdate?.cart }; } },
];

/** A cart through `call`, for one shop. */
export async function newCart(call: Call, h: Handles): Promise<Cart & { checkoutUrl: string }> {
  const made = await call(Q.cartCreate, { input: { lines: [{ merchandiseId: rnd(h.variants), quantity: 1 }] } });
  const cart = made.data?.cartCreate?.cart;
  if (!cart) throw new Error(`cart create failed: ${JSON.stringify(made).slice(0, 300)}`);
  return { id: cart.id, lineId: cart.lines.nodes[0].id, checkoutUrl: cart.checkoutUrl };
}

/** For load/statements.ts: scenario name to a function that builds its request. */
export function scenarioRequests(h: Handles, call?: Call): Record<string, () => Promise<[string, Record<string, unknown>]>> {
  let cart: Promise<Cart> | undefined;
  const getCart = () => (cart ??= newCart(call!, h));
  return Object.fromEntries(SCENARIOS.map((s) => [s.name, async () => { const step = await s.plan(h, getCart); return [step.query, step.variables] as [string, Record<string, unknown>]; }]));
}
