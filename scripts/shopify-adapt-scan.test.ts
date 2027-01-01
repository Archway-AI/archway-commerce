import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
  for (const [name, text] of Object.entries(files)) {
    const target = join(app, name);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  const schema = join(dir, "admin.schema.json");
  writeFileSync(schema, JSON.stringify(introspectionFromSchema(buildSchema(`
    type Query { products(first: Int): ProductConnection! }
    type Mutation { productUpdate(id: ID!): Product }
    type ProductConnection { nodes: [Product!]! }
    type Product { id: ID!, title: String! }
  `))));
  const outPath = join(dir, "out.json");
  const result = spawnSync(process.execPath, [cli, "shopify", "adapt", app, "--api-base-url", "http://127.0.0.1:4776", "--org-id", orgId,
    "--output", outPath, "--schema", schema], { encoding: "utf8" });
  return Object.assign(result, { outPath });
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
  assert.match(result.stdout, /\| Admin GraphQL \| JsProducts \| Schema compatible \|/);
  assert.match(result.stdout, /\| Admin GraphQL \| JsxProducts \| Schema compatible \|/);
  assert.match(result.stdout, /\| Admin GraphQL \| MjsProducts \| Schema compatible \|/);
  assert.match(result.stdout, /\| Admin GraphQL \| CjsProducts \| Schema compatible \|/);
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
  assert.match(result.stdout, /\| Admin GraphQL \| Clean \| Schema compatible \|/);
});

test("flags legacy REST Admin API calls as Unsupported while excluding /shop.json, /graphql.json, and /webhooks*.json", (t) => {
  const result = adapt(t, {
    "shopify.app.toml": toml(""),
    "rest.ts": [
      'export const probe = "/admin/api/2026-10/shop.json";',
      'export const dynProbe = (v: string) => `/admin/api/${v}/shop.json`;',
      'export const gqlUrl = "/admin/api/2026-10/graphql.json";',
      'export const hooks = "/admin/api/2026-10/webhooks.json";',
      'export const products = "/admin/api/2026-10/products.json";',
      'export const fulfill = (v: string, id: string) => `/admin/api/${v}/orders/${id}/fulfillments.json`;',
    ].join("\n"),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| REST Admin API \| \/admin\/api\/2026-10\/products\.json \| Unsupported \|[^\n]*rest\.ts:5/);
  assert.match(result.stdout, /\| REST Admin API \| \/admin\/api\/\$\{\.\.\.\}\/orders\/\$\{\.\.\.\}\/fulfillments\.json \| Unsupported \|[^\n]*rest\.ts:6/);
  assert.doesNotMatch(result.stdout, /shop\.json \| Unsupported/);
  assert.doesNotMatch(result.stdout, /graphql\.json \| Unsupported/);
  assert.doesNotMatch(result.stdout, /webhooks\.json \| Unsupported/);
});

test("flags embedded = true, @shopify/app-bridge imports, and Shopify CLI app extensions as Unsupported", (t) => {
  const result = adapt(t, {
    "shopify.app.toml": `name = 'EmbeddedApp'\nembedded = true\n\n[access_scopes]\nscopes = 'read_orders'\n`,
    "ui.tsx": [
      'import { TitleBar } from "@shopify/app-bridge-react";',
      'export function Page() { return <TitleBar title="Hi" />; }',
    ].join("\n"),
    "legacy.cjs": 'const ab = require("@shopify/app-bridge");\nmodule.exports = ab;\n',
    "extensions/vip-discount/shopify.extension.toml": 'api_version = "2026-10"\n[[extensions]]\nname = "VIP Discount"\ntype = "function"\n',
    "extensions/theme-badge/shopify.extension.toml": 'name = "Badge"\ntype = "theme"\n',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\| App Bridge \| embedded = true \| Unsupported \|[^\n]*shopify\.app\.toml/);
  assert.match(result.stdout, /\| App Bridge \| @shopify\/app-bridge-react \| Unsupported \|[^\n]*ui\.tsx:1/);
  assert.match(result.stdout, /\| App Bridge \| @shopify\/app-bridge \| Unsupported \|[^\n]*legacy\.cjs:1/);
  assert.match(
    result.stdout,
    /\| App extension \| extensions\/vip-discount\/shopify\.extension\.toml \(function\) \| Unsupported \|[^\n]*Wasm Functions[^\n]*archway\.app\.v1/,
  );
  assert.match(
    result.stdout,
    /\| App extension \| extensions\/theme-badge\/shopify\.extension\.toml \(theme\) \| Unsupported \|[^\n]*archway\.app\.v1[^\n]*Wasm Functions/,
  );

  const standalone = adapt(t, {
    "shopify.app.toml": `name = 'Standalone'\nembedded = false\n\n[access_scopes]\nscopes = 'read_orders'\n`,
  });
  assert.equal(standalone.status, 0, standalone.stderr);
  assert.doesNotMatch(standalone.stdout, /\| App Bridge \|/);
});

test("emits write-token guidance when write scopes or GraphQL mutations are present, and omits it for read-only apps", (t) => {
  const readOnly = adapt(t, {
    "shopify.app.toml": toml(""),
    "read.graphql": "query ReadOnly { products(first: 1) { nodes { id } } }\n",
  });
  assert.equal(readOnly.status, 0, readOnly.stderr);
  assert.doesNotMatch(readOnly.stdout, /Write authentication/);
  assert.equal(JSON.parse(readFileSync(readOnly.outPath, "utf8")).writeTokenGuidance, undefined);

  const withWriteScope = adapt(t, {
    "shopify.app.toml": `name = 'Writer'\n\n[access_scopes]\nscopes = 'read_products, write_products'\n`,
  });
  assert.equal(withWriteScope.status, 0, withWriteScope.stderr);
  assert.match(
    withWriteScope.stdout,
    /Write authentication[\s\S]*write scopes \(write_products\)[\s\S]*ARCHWAY_ADMIN_TOKEN is read-only by default[\s\S]*cmat_[\s\S]*cmk_[\s\S]*ARCHWAY_ADMIN_TOKEN_WRITES=1/,
  );
  const writeScopeCfg = JSON.parse(readFileSync(withWriteScope.outPath, "utf8"));
  assert.match(writeScopeCfg.writeTokenGuidance, /ARCHWAY_ADMIN_TOKEN is read-only by default.*cmat_.*cmk_.*ARCHWAY_ADMIN_TOKEN_WRITES=1/);

  const withMutation = adapt(t, {
    "shopify.app.toml": toml(""),
    "mutate.graphql": "mutation UpdateProd($id: ID!) { productUpdate(id: $id) { id } }\n",
  });
  assert.equal(withMutation.status, 0, withMutation.stderr);
  assert.match(
    withMutation.stdout,
    /Write authentication[\s\S]*GraphQL mutations \(UpdateProd\)[\s\S]*ARCHWAY_ADMIN_TOKEN is read-only by default[\s\S]*cmat_[\s\S]*cmk_[\s\S]*ARCHWAY_ADMIN_TOKEN_WRITES=1/,
  );
  const mutationCfg = JSON.parse(readFileSync(withMutation.outPath, "utf8"));
  assert.match(mutationCfg.writeTokenGuidance, /ARCHWAY_ADMIN_TOKEN is read-only by default/);
});
