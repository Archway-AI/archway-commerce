// The shop's name and its first products through the Storefront API: the request a Hydrogen or Next.js storefront sends.
// Run: node examples/storefront-graphql/query.ts
const API_URL = (process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
const TOKEN = process.env.ARCHWAY_STOREFRONT_TOKEN ?? "prototype-not-a-secret";
const API_VERSION = "2026-10";

export type Money = { amount: string; currencyCode: string };
export type Variant = { id: string; title: string; availableForSale: boolean; price: Money };
export type Product = { id: string; title: string; handle: string; variants: { nodes: Variant[] } };

export async function storefront<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(`${API_URL}/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-shopify-storefront-access-token": TOKEN },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await res.json().catch(() => ({}))) as { data?: T; errors?: { message: string }[]; error?: string };
  const detail = body.errors?.length ? body.errors.map((e) => e.message).join("; ") : (body.error ?? "no data");
  if (!res.ok || body.errors?.length || !body.data) throw new Error(`Storefront API answered ${res.status}: ${detail}`);
  return body.data;
}

export const CATALOG = `query Catalog($first: Int!) {
  shop { name }
  products(first: $first) {
    nodes { id title handle variants(first: 3) { nodes { id title availableForSale price { amount currencyCode } } } }
  }
}`;

if (import.meta.main) {
  const { shop, products } = await storefront<{ shop: { name: string }; products: { nodes: Product[] } }>(CATALOG, { first: 5 });
  console.log(`${shop.name}: ${products.nodes.length} products`);
  for (const p of products.nodes) {
    const v = p.variants.nodes[0];
    console.log(`- ${p.title} (${p.handle})${v ? `  ${v.price.amount} ${v.price.currencyCode}${v.availableForSale ? "" : "  sold out"}` : ""}`);
  }
}
