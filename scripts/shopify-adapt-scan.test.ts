import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { buildSchema, introspectionFromSchema } from "graphql";

const cli = fileURLToPath(new URL("../packages/cli/src/cli.ts", import.meta.url));
const orgId = "aaff0000-1111-2222-3333-444444444444";

/** Writes a one-off app with the given files, runs `archway shopify adapt` on it against a small Admin schema, and returns the result. */
function adapt(t: { after(fn: () => void): void }, files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "commerce-mod2-adapt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const app = join(dir, "app");
  mkdirSync(app);
  for (const [name, text] of Object.entries(files)) writeFileSync(join(app, name), text);
  const schema = join(dir, "admin.schema.json");
  writeFileSync(schema, JSON.stringify(introspectionFromSchema(buildSchema(`
    type Query { products(first: Int): ProductConnection! }
    type ProductConnection { nodes: [Product!]! }
    type Product { id: ID!, title: String! }
  `))));
  return spawnSync(process.execPath, [cli, "shopify", "adapt", app, "--api-base-url", "http://127.0.0.1:4776", "--org-id", orgId,
    "--output", join(dir, "out.json"), "--schema", schema], { encoding: "utf8" });
}

const toml = (subscriptions: string) => `name = 'Probe'\n\n[access_scopes]\nscopes = 'read_orders'\n\n[webhooks]\napi_version = "2026-10"\n\n${subscriptions}`;

test("webhook filters are preserved: valid filters are reported supported and malformed filters are reported unsupported", (t) => {
  const result = adapt(t, {
    "shopify.app.toml": toml([
      "[[webhooks.subscriptions]]",
      "topics = ['orders/paid']",
      "uri = '/hooks/paid'",
      "filter = 'total_price:>100'",
      "",
      "[[webhooks.subscriptions]]",
      "topics = ['orders/updated']",
      "uri = '/hooks/updated'",
      "filter = '(total_price:>100'",
      "",
      "[[webhooks.subscriptions]]",
      "topics = ['orders/create']",
      "uri = '/hooks/create'",
    ].join("\n")),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| Webhook \| orders\/paid \(filter: total_price:>100\) \| Supported \|[^\n]*Filter syntax valid \(fields: total_price\)/);
  assert.match(result.stdout, /\| Webhook \| orders\/updated \(filter: \(total_price:>100\) \| Unsupported \|[^\n]*Invalid webhook filter:/);
  assert.match(result.stdout, /\| Webhook \| orders\/create \| Supported \|/);
});

test("scans GraphQL operations in .js, .jsx, .mjs, and .cjs files", (t) => {
  const result = adapt(t, {
    "shopify.app.toml": toml(""),
    "loader.js": "export const Q = `#graphql\\nquery JsProducts { products(first: 1) { nodes { id } } }`;\n",
    "Widget.jsx": "export const Q = gql`query JsxProducts { products(first: 1) { nodes { title } } }`;\nexport function Widget() { return <div>ok</div>; }\n",
    "helper.mjs": "export const Q = `query MjsProducts { products(first: 1) { nodes { id } } }`;\n",
    "legacy.cjs": "module.exports = 'query CjsProducts { products(first: 1) { nodes { id } } }';\n",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| Admin GraphQL \| JsProducts \| Supported \|/);
  assert.match(result.stdout, /\| Admin GraphQL \| JsxProducts \| Supported \|/);
  assert.match(result.stdout, /\| Admin GraphQL \| MjsProducts \| Supported \|/);
  assert.match(result.stdout, /\| Admin GraphQL \| CjsProducts \| Supported \|/);
  assert.doesNotMatch(result.stdout, /Scan diagnostics/);
});

test("a dotted Shopify topic is reported on its own and does not stop the scan", (t) => {
  const result = adapt(t, { "shopify.app.toml": toml(`[[webhooks.subscriptions]]\ntopics = ['customer.tags_added', 'orders/paid']\nuri = '/hooks'\n`) });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| Webhook \| customer\.tags_added \| Unsupported \|/);
  assert.match(result.stdout, /\| Webhook \| orders\/paid \| Supported \|/);
});

test("a static query that spreads an interpolated fragment is not reported as supported", (t) => {
  const result = adapt(t, {
    "shopify.app.toml": toml(""),
    "fragment.ts": "const extra = '';\nexport const F = gql`fragment ProductBits on Product { id ${extra} }`;\n",
    "query.graphql": "query Plain { products(first: 1) { nodes { ...ProductBits } } }\n",
    "clean.graphql": "query Clean { products(first: 1) { nodes { id } } }\n",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| Admin GraphQL \| Plain \| Unsupported \|[^\n]*interpolation/);
  assert.match(result.stdout, /\| Admin GraphQL \| Clean \| Supported \|/);
});
