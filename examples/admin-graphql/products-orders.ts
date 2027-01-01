// Admin GraphQL as Shopify apps call it: X-Shopify-Access-Token, Idempotency-Key on a mutation, and extensions.cost on every answer.
// Run: ARCHWAY_OWNER_KEY=<cmk_... owner or staff key> node examples/admin-graphql/products-orders.ts
import { randomUUID } from "node:crypto";

const API_URL = (process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
const API_VERSION = "2026-10";
const TOKEN_VAR = (["ARCHWAY_OWNER_KEY", "ARCHWAY_ADMIN_KEY", "ARCHWAY_ADMIN_TOKEN"] as const).find((name) => process.env[name]);
if (!TOKEN_VAR) throw new Error("Set ARCHWAY_OWNER_KEY to the cmk_ owner key ./scripts/quickstart.sh printed, or mint one with scripts/gov-keys.ts (see examples/README.md)");
const TOKEN = process.env[TOKEN_VAR]!;
const readOnlyHint = TOKEN.startsWith("cmk_")
  ? ""
  : `\n${TOKEN_VAR} is not a cmk_ key. The ARCHWAY_ADMIN_TOKEN in .env is the shared read-only token, so writes fail with it. Set ARCHWAY_OWNER_KEY to the cmk_ owner key ./scripts/quickstart.sh printed.`;

type Cost = { requestedQueryCost: number; actualQueryCost: number; throttleStatus: { maximumAvailable: number; currentlyAvailable: number; restoreRate: number } };
// A 401 carries `errors` as one string, the way Shopify sends `{ "errors": "[API] Invalid API key or access token" }`.
type Answer<T> = { data?: T; errors?: string | { message: string }[]; extensions?: { cost?: Cost } };

const errorText = (errors: Answer<unknown>["errors"]) =>
  typeof errors === "string" ? errors : errors?.length ? errors.map((e) => e.message).join("; ") : undefined;

async function admin<T>(query: string, variables: Record<string, unknown> = {}, idempotencyKey?: string): Promise<Answer<T> & { data: T }> {
  const res = await fetch(`${API_URL}/admin/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-shopify-access-token": TOKEN, ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}) },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await res.json().catch(() => ({}))) as Answer<T>;
  const errors = errorText(body.errors);
  if (!res.ok || errors || !body.data) throw new Error(`Admin GraphQL answered ${res.status}: ${errors ?? "no data"}${readOnlyHint}`);
  return body as Answer<T> & { data: T };
}

const cost = (c?: Cost) => (c ? `cost ${c.actualQueryCost}/${c.requestedQueryCost}, ${c.throttleStatus.currentlyAvailable} of ${c.throttleStatus.maximumAvailable} left` : "no cost reported");

const read = await admin<{ shop: { name: string }; products: { nodes: { id: string; title: string }[] }; orders: { nodes: { id: string; name: string; displayFinancialStatus: string | null }[] } }>(`{
  shop { name }
  products(first: 3) { nodes { id title } }
  orders(first: 3, reverse: true) { nodes { id name displayFinancialStatus } }
}`);
console.log(`${read.data.shop.name}  (${cost(read.extensions?.cost)})`);
for (const p of read.data.products.nodes) console.log(`product  ${p.id}  ${p.title}`);
for (const o of read.data.orders.nodes) console.log(`order    ${o.name}  ${o.displayFinancialStatus ?? ""}`);

// The same Idempotency-Key twice is one product: a retry after a timeout cannot create a duplicate.
const key = randomUUID();
const CREATE = `mutation Create($product: ProductCreateInput!) {
  productCreate(product: $product) { product { id title status } userErrors { field message } }
}`;
type Created = { productCreate: { product: { id: string; title: string; status: string } | null; userErrors: { field: string[]; message: string }[] } };
const variables = { product: { title: `Example tee ${key.slice(0, 8)}`, status: "DRAFT" } };
const first = await admin<Created>(CREATE, variables, key);
if (first.data.productCreate.userErrors.length) throw new Error(first.data.productCreate.userErrors.map((e) => e.message).join("; ") + readOnlyHint);
const retry = await admin<Created>(CREATE, variables, key);
console.log(`productCreate  ${first.data.productCreate.product?.id}  (${cost(first.extensions?.cost)})`);
console.log(`retry, same Idempotency-Key  ${retry.data.productCreate.product?.id}  ${retry.data.productCreate.product?.id === first.data.productCreate.product?.id ? "(the same product)" : "(a different product!)"}`);
