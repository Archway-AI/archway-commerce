import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { buildSchema, introspectionFromSchema } from "graphql";

const cli = fileURLToPath(new URL("../packages/cli/src/cli.ts", import.meta.url));
const fixtures = new URL("../fixtures/shopify-adapt/", import.meta.url);
const engine = "http://127.0.0.1:4776";
const orgId = "aaff0000-1111-2222-3333-444444444444";

function run(app: string, path: string, ...args: string[]) {
  return spawnSync(process.execPath, [cli, "shopify", "adapt", fileURLToPath(new URL(app, fixtures)),
    "--api-base-url", engine, "--org-id", orgId, "--output", path, ...args], { encoding: "utf8" });
}

const noDefaultSchema = !existsSync(new URL("../src/admin-graphql/schema.graphql", import.meta.url));
test("reports the documented base coverage and writes the real REST admin config", { skip: !noDefaultSchema }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "commerce-mod-adapt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "archway.shopify.json");

  const result = run("catalog-sync", output);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /docs\/parity\/merchant-gaps\.md/);
  assert.match(result.stdout, /\| Webhook \| products\/update \| Supported \|/);
  assert.match(result.stdout, /\| Webhook \| themes\/publish \| Unsupported \|/);
  assert.match(result.stdout, /\| Required scope \| read_products \| Supported \|/);
  assert.match(result.stdout, /\| Optional scope \| read_themes \| Recorded \|/);
  assert.match(result.stdout, /\| Admin GraphQL \| CatalogItems \| Unsupported \|/);
  assert.match(result.stdout, /products\.nodes\.featuredMedia\.id/);
  const config = readFileSync(output, "utf8");
  assert.deepEqual(JSON.parse(config), {
    apiBaseUrl: engine, orgId,
    adminApi: { url: `${engine}/admin/v1/orgs/${orgId}`, tokenHeader: "Authorization", tokenPrefix: "Bearer ", tokenEnv: "ARCHWAY_ADMIN_TOKEN" },
    adminGraphql: null,
  });
  assert.equal(run("catalog-sync", output).status, 0);
  const otherApp = run("catalog-sync", output, "--org-id", "84af0000-5555-6666-7777-888888888888");
  assert.equal(otherApp.status, 1);
  assert.equal(readFileSync(output, "utf8"), config);
});

test("checks operations and fragment fields against a checked-in Admin GraphQL shape", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "commerce-mod-adapt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const schema = join(dir, "admin.schema.json");
  writeFileSync(schema, JSON.stringify(introspectionFromSchema(buildSchema(`
    type Query { products(first: Int): ProductConnection!, order(id: ID!): Order }
    type ProductConnection { nodes: [Product!]! }
    type Product { id: ID!, title: String! }
    type Order { id: ID!, name: String! }
  `))));

  const catalog = run("catalog-sync", join(dir, "catalog.json"), "--schema", schema);
  assert.equal(catalog.status, 0, catalog.stderr);
  assert.match(catalog.stdout, /\| Admin GraphQL \| CatalogItems \| Unsupported \|/);
  assert.match(catalog.stdout, /CatalogItems: products\.nodes\.featuredMedia, products\.nodes\.featuredMedia\.id/);
  assert.doesNotMatch(catalog.stdout, /products\.nodes\.(title|label|id)/);

  const output = join(dir, "order.json");
  const order = run("order-insights", output, "--schema", schema);
  assert.equal(order.status, 0, order.stderr);
  assert.match(order.stdout, /\| Webhook \| orders\/paid \| Supported \|/);
  assert.match(order.stdout, /\| Webhook \| customers\/data_request \| Supported \|/);
  // Step 1 (APPS) sends Shopify's compliance webhooks, shop/redact included, so the adapter reports it as supported.
  assert.match(order.stdout, /\| Webhook \| shop\/redact \| Supported \|/);
  assert.match(order.stdout, /\| Required scope \| read_all_orders \| Supported \|/);
  assert.match(order.stdout, /\| Admin GraphQL \| OrderTotal \| Schema compatible \|/);
  assert.match(order.stdout, /Adjust: orderEditSetQuantity, orderEditSetQuantity\.userErrors,/);
  assert.doesNotMatch(order.stdout, /AComment/);
  assert.deepEqual(JSON.parse(readFileSync(output, "utf8")).adminGraphql, {
    url: `${engine}/admin/api/2026-10/graphql.json`, tokenHeader: "X-Shopify-Access-Token", tokenEnv: "ARCHWAY_ADMIN_TOKEN",
  });
});
