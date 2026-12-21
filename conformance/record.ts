// Records Storefront API requests from Shopify's demo store (mock.shop) as conformance fixtures.
// Usage: node conformance/record.ts <storefront checkout> [conformance/cases.json]
// The query of each fixture is the exact document the storefront sends (conformance/lib/storefront-documents.ts), the response is mock.shop's
// as returned (only extensions.mockShop, an advert for other catalogs, is dropped). Read-only: it sends queries and writes only the fixtures.
// A case variable "@previous:<path>" takes the value at <path> in the previous case's response, so a paging case can follow its first page.
// The fixture then carries `pagedFrom`, and the harness sends our own cursor from that first page: a cursor is only valid on the server that issued it.
// VariantSelectedOptions for an id that exists is built, not recorded: mock.shop answers node(id:) with null for every id, so the response is derived
// from mock.shop's product listing (the `derived` key of the fixture says so).
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { API_VERSION } from "../src/http/api-version.ts";

type Case = { op: string; variables: Record<string, unknown> };
const [shop, casesFile = new URL("./cases.json", import.meta.url).pathname] = process.argv.slice(2);
if (!shop) throw new Error("Usage: node conformance/record.ts <storefront checkout> [cases.json]");

const documents: Record<string, string> = JSON.parse(
  execFileSync(process.execPath, [new URL("./lib/storefront-documents.ts", import.meta.url).pathname, shop], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 24 }),
);
const cases: Case[] = JSON.parse(readFileSync(casesFile, "utf8"));
const fixtures = new URL("./fixtures/", import.meta.url);

const at = (value: unknown, path: string) => path.split(".").reduce<any>((v, key) => v?.[key], value);
const resolve = (value: unknown, previous: unknown): unknown => {
  if (typeof value === "string" && value.startsWith("@previous:")) return at(previous, value.slice("@previous:".length));
  if (Array.isArray(value)) return value.map((v) => resolve(v, previous));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolve(v, previous)]));
  return value;
};

const post = async (query: string, variables: unknown) =>
  (await (await fetch(`https://mock.shop/api/${API_VERSION}/graphql.json`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query, variables }),
  })).json()) as { extensions?: Record<string, unknown>; data?: any; errors?: unknown };

// Variant and product ids that exist on mock.shop, with each variant's options and owning product.
let listing: Promise<{ variants: Map<string, { selectedOptions: unknown; product: { handle: string } }>; products: Set<string> }> | undefined;
const catalog = () => listing ??= post(`{ products(first: 250) { nodes { id variants(first: 250) { nodes { id selectedOptions { name value } product { handle } } } } } }`, {}).then(({ data }) => ({
  variants: new Map(data.products.nodes.flatMap((p: any) => p.variants.nodes.map((v: any) => [v.id, { selectedOptions: v.selectedOptions, product: v.product }]))),
  products: new Set(data.products.nodes.map((p: any) => p.id)),
}));

let previous: unknown;
let previousName = "";
for (const { op, variables: recorded } of cases) {
  const query = documents[op];
  if (!query) throw new Error(`The storefront sends no operation named ${op}`);
  const variables = resolve(recorded, previous) as Record<string, unknown>;
  const path = `/api/${API_VERSION}/graphql.json`;
  const pagedFrom = Object.entries(recorded).flatMap(([variable, value]) =>
    typeof value === "string" && value.startsWith("@previous:") ? [{ fixture: previousName, variable, path: value.slice("@previous:".length) }] : []);
  let derived: string | undefined;
  const { extensions: { mockShop: _advert, ...extensions } = {}, ...rest } = await post(query, variables);
  let response: object = { extensions, ...rest };
  if (op === "VariantSelectedOptions") {
    // An id mock.shop does not know is recorded as it answers (null, which is also right). One it knows is built.
    const { variants, products } = await catalog();
    const id = String(variables.id);
    const node = variants.get(id) ?? (products.has(id) ? {} : undefined);
    if (node !== undefined) {
      derived = "mock.shop answers node(id:) with null for every id; this response is built from its product listing (a variant's options and owning product), and {} for a product, which no ... on ProductVariant fragment selects from";
      response = { data: { node } };
    }
  }
  previous = response;
  // The name is the operation plus a hash of its variables.
  const hash = createHash("sha256").update(JSON.stringify(variables)).digest("hex").slice(0, 10);
  const name = `${op}--${hash}.json`;
  previousName = name;
  writeFileSync(new URL(name, fixtures), JSON.stringify({ op, path, query, variables, ...(pagedFrom.length ? { pagedFrom: pagedFrom[0] } : {}), ...(derived ? { derived } : {}), response }, null, 2));
  console.log(`${name} ${JSON.stringify(variables).slice(0, 110)}${"errors" in response ? "  [response has errors]" : ""}`);
  await new Promise((r) => setTimeout(r, 250));
}
