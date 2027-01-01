// Run with an owner key on a disposable shop. Each invocation creates one draft.
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

type Product = { id: string; title: string };
type Shop = { name: string; myshopifyDomain: string };
type Products = { products: { nodes: Product[] } };
type Created = { productCreate: { product: Product | null; userErrors: { message: string }[] } };
type Answer<T> = { data?: T; errors?: string | { message: string }[] };

// Pass the original bytes, before JSON parsing. This receiver tracks one product for one run.
export function productReceiver(secret: string, domain: string, product: Product) {
  const seen = new Set<string>();
  return (headers: Headers, raw: Buffer) => {
    const expected = createHmac("sha256", secret).update(raw).digest("base64");
    const supplied = Buffer.from(headers.get("X-Shopify-Hmac-Sha256") ?? "");
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, Buffer.from(expected))) {
      throw new Error("Invalid webhook signature");
    }

    const id = headers.get("X-Shopify-Webhook-Id");
    if (!id || headers.get("X-Shopify-Topic") !== "products/create" || headers.get("X-Shopify-Shop-Domain") !== domain) {
      throw new Error("Unexpected webhook headers");
    }
    const event = JSON.parse(raw.toString("utf8"));
    if (event.admin_graphql_api_id !== product.id || event.title !== product.title) {
      throw new Error("Webhook does not match the new product");
    }
    if (seen.has(id)) return "repeat";
    seen.add(id);
    return "handled";
  };
}

// The delivery worker refuses loopback callbacks by default. Simulate a signed delivery and a retry locally.
function replayFixture(domain: string, product: Product) {
  const secret = randomBytes(32).toString("hex");
  const receive = productReceiver(secret, domain, product);
  const raw = Buffer.from(JSON.stringify({ admin_graphql_api_id: product.id, title: product.title }));
  const headers = new Headers({
    "X-Shopify-Topic": "products/create",
    "X-Shopify-Shop-Domain": domain,
    "X-Shopify-Webhook-Id": randomUUID(),
    "X-Shopify-Hmac-Sha256": createHmac("sha256", secret).update(raw).digest("base64"),
  });
  if (receive(headers, raw) !== "handled" || receive(headers, raw) !== "repeat") {
    throw new Error("Expected to handle the delivery exactly once");
  }
}

export async function run(apiUrl: string, token: string) {
  async function admin<T>(query: string, variables: object = {}, key?: string): Promise<T> {
    const response = await fetch(new URL("/admin/api/2026-10/graphql.json", apiUrl), {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        "X-Shopify-Access-Token": token,
        ...(key && { "Idempotency-Key": key }),
      },
      body: JSON.stringify({ query, variables }),
    });
    const { data, errors } = await response.json() as Answer<T>;
    const message = typeof errors === "string" ? errors : errors?.map(e => e.message).join(", ");
    if (!response.ok || message || !data) throw new Error(`Admin GraphQL HTTP ${response.status} ${message || "missing data"}`);
    return data;
  }

  const { shop, products } = await admin<{ shop: Shop } & Products>(`query Overview {
    shop { name myshopifyDomain }
    products(first: 3) { nodes { id title } }
  }`);
  console.log(shop.name, products.nodes.map(p => p.title));

  const key = randomUUID();
  const title = `Canvas tote ${key}`;
  async function createDraft() {
    const { productCreate } = await admin<Created>(`mutation Draft($product: ProductCreateInput!) {
      productCreate(product: $product) { product { id title } userErrors { message } }
    }`, { product: { title, status: "DRAFT" } }, key);
    const { product, userErrors } = productCreate;
    if (userErrors.length) throw new Error(userErrors.map(e => e.message).join(", "));
    if (!product?.id || product.title !== title) throw new Error("Missing or unexpected draft");
    return product;
  }

  const draft = await createDraft();
  replayFixture(shop.myshopifyDomain, draft);
  console.log("Signed products/create fixture handled once. Ignored repeat delivery.");

  const retry = await createDraft();
  if (retry.id !== draft.id) throw new Error("Retry returned a different product");
  const result = await admin<Products>(`query Check($query: String!) {
    products(first: 2, query: $query) { nodes { id title } }
  }`, { query: `title:"${title}"` });
  const matches = result.products.nodes;
  if (matches.length !== 1 || matches[0].id !== draft.id || matches[0].title !== title) {
    throw new Error("Expected one matching product after retry");
  }
  console.log("One draft after two writes", draft.id);
  return draft;
}

if (import.meta.main) {
  const token = process.env.ARCHWAY_OWNER_KEY || process.env.ARCHWAY_ADMIN_KEY || process.env.ARCHWAY_ADMIN_TOKEN;
  if (!token) throw new Error("Set ARCHWAY_OWNER_KEY to the owner key printed by ./scripts/quickstart.sh");
  await run(process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318", token);
}
