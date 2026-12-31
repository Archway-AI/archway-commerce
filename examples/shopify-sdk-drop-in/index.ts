// Shopify's own @shopify/admin-api-client, unmodified, against a local engine. The client always builds an https://<storeDomain> URL, so
// customFetchApi (one of its documented options) sends the same path and headers to ARCHWAY_API_URL instead.
// Run: pnpm install --frozen-lockfile, then ARCHWAY_OWNER_KEY=<cmk_... owner or staff key> node examples/shopify-sdk-drop-in/index.ts
import { createAdminApiClient } from "@shopify/admin-api-client";

const API_URL = (process.env.ARCHWAY_API_URL ?? "http://127.0.0.1:4318").replace(/\/+$/, "");
// ARCHWAY_OWNER_KEY first. ARCHWAY_ADMIN_TOKEN last, because the one in .env is the shared read-only token and cannot write.
const tokenVar = (["ARCHWAY_OWNER_KEY", "ARCHWAY_ADMIN_KEY", "ARCHWAY_ADMIN_TOKEN"] as const).find((name) => process.env[name]);
if (!tokenVar) throw new Error("Set ARCHWAY_OWNER_KEY to the cmk_ owner key ./scripts/quickstart.sh printed, or mint one with scripts/gov-keys.ts (see examples/README.md)");
const accessToken = process.env[tokenVar]!;
const readOnlyHint = accessToken.startsWith("cmk_")
  ? ""
  : `\n${tokenVar} is not a cmk_ key. The ARCHWAY_ADMIN_TOKEN in .env is the shared read-only token. Set ARCHWAY_OWNER_KEY to the cmk_ owner key ./scripts/quickstart.sh printed.`;

const client = createAdminApiClient({
  storeDomain: process.env.ARCHWAY_SHOP_DOMAIN ?? "archway-demo.myshopify.com",
  apiVersion: "2026-10",
  accessToken,
  customFetchApi: (url, init) => {
    const target = new URL(url.toString());
    return fetch(`${API_URL}${target.pathname}${target.search}`, init);
  },
});

const { data, errors, extensions } = await client.request<{ shop: { name: string; currencyCode: string }; products: { nodes: { id: string; title: string; totalInventory: number | null }[] } }>(
  `query Overview($first: Int!) {
    shop { name currencyCode }
    products(first: $first) { nodes { id title totalInventory } }
  }`,
  { variables: { first: 5 } },
);
if (errors || !data) throw new Error(`Admin GraphQL: ${errors?.message ?? "no data"} ${JSON.stringify(errors?.graphQLErrors ?? [])}${readOnlyHint}`);

console.log(`${data.shop.name} (${data.shop.currencyCode}) through @shopify/admin-api-client`);
for (const p of data.products.nodes) console.log(`- ${p.title}  ${p.id}  inventory ${p.totalInventory ?? "untracked"}`);
console.log(`extensions.cost: ${JSON.stringify(extensions?.cost)}`);
