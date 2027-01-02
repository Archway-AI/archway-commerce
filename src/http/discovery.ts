import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Db } from "../db/client.ts";
import { isDeployedEnvironment } from "../ops/deployment.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import type { LimiterFactory } from "../orders/rate-limit.ts";
import { API_VERSION } from "./api-version.ts";
import { clientRetryAfter, throttled } from "./client-limit.ts";
import { escapeHtml } from "./html.ts";

export function readEngineVersion(packageUrl: URL = new URL("../../package.json", import.meta.url)): string {
  try {
    const pkg = JSON.parse(readFileSync(packageUrl, "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" && pkg.version.trim() ? pkg.version.trim() : "unknown";
  } catch {
    return "unknown";
  }
}

export const ENGINE_VERSION = readEngineVersion();

export type DiscoveryPayload = {
  service: "archway-commerce";
  version: string;
  apiVersion: string;
  endpoints: {
    health: string;
    ready: string;
    storefrontGraphql: string;
    adminGraphql: string;
    adminApi: string;
    ucpProfile: string;
    customerMcp: string;
    playground: string | null;
  };
};

export function isPlaygroundEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV !== "production" || env.ARCHWAY_ENABLE_PLAYGROUND === "1";
}

export function isLocalDemoMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isDeployedEnvironment(env);
}

export function resolveAdminUrl(env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.ARCHWAY_ADMIN_ORIGIN?.trim();
  if (explicit) {
    const parsed = URL.parse(explicit);
    if (parsed && (parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password) {
      return parsed.origin;
    }
  }
  if (!isLocalDemoMode(env)) return null;
  const rawPort = env.ADMIN_PORT?.trim();
  const port = rawPort && /^\d+$/.test(rawPort) && Number(rawPort) >= 1 && Number(rawPort) <= 65535 ? rawPort : "3713";
  return `http://127.0.0.1:${port}`;
}

export function discoveryPayload(env: NodeJS.ProcessEnv = process.env): DiscoveryPayload {
  return {
    service: "archway-commerce",
    version: ENGINE_VERSION,
    apiVersion: API_VERSION,
    endpoints: {
      health: "/health",
      ready: "/ready",
      storefrontGraphql: `/api/${API_VERSION}/graphql.json`,
      adminGraphql: `/admin/api/${API_VERSION}/graphql.json`,
      adminApi: "/admin/v1",
      ucpProfile: "/.well-known/ucp",
      customerMcp: "/customer/api/mcp",
      playground: isPlaygroundEnabled(env) ? "/playground" : null,
    },
  };
}

import { prefersHtml } from "./content-negotiation.ts";
export { prefersHtml };

function landingHtml(payload: DiscoveryPayload, nonce: string, adminUrl: string | null): string {
  const rows: [string, string, boolean, string?][] = [
    ["Health", payload.endpoints.health, true],
    ["Readiness", payload.endpoints.ready, true],
    ["Storefront GraphQL", payload.endpoints.storefrontGraphql, false],
    ["Admin GraphQL", payload.endpoints.adminGraphql, false],
    ["Admin REST API", payload.endpoints.adminApi, false],
    ["UCP Business Profile", payload.endpoints.ucpProfile, false, "verified shop host required"],
    ["Customer Accounts MCP", payload.endpoints.customerMcp, false],
  ];
  if (payload.endpoints.playground) {
    rows.push(["GraphQL Playground", payload.endpoints.playground, true]);
  }
  if (adminUrl) {
    rows.push(["Merchant Admin", adminUrl, true]);
  }
  const list = rows.map(([label, path, link, note]) => {
    const safeLabel = escapeHtml(label);
    const safePath = escapeHtml(path);
    const isExternal = path.startsWith("http://") || path.startsWith("https://");
    const rel = isExternal ? ' rel="noopener noreferrer"' : "";
    const value = link ? `<a href="${safePath}"${rel}><code>${safePath}</code></a>` : `<code>${safePath}</code>`;
    const suffix = note ? ` <span class="note">(${escapeHtml(note)})</span>` : "";
    return `<tr><th>${safeLabel}</th><td>${value}${suffix}</td></tr>`;
  }).join("");

  const ctas: string[] = [];
  if (payload.endpoints.playground) {
    ctas.push(`<a class="btn" href="${escapeHtml(payload.endpoints.playground)}">Open GraphQL Playground</a>`);
  }
  if (adminUrl) {
    ctas.push(`<a class="btn btn-secondary" href="${escapeHtml(adminUrl)}" rel="noopener noreferrer">Open Merchant Admin</a>`);
  }
  const ctaMarkup = ctas.length > 0 ? `<p class="cta">${ctas.join("")}</p>` : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Archway Commerce Engine</title>
<style nonce="${nonce}">
:root{color-scheme:light dark;--bg:#0b0d10;--panel:#13171d;--line:#252c36;--fg:#eef2f6;--muted:#9aa5b4;--accent:#3b82f6;--code:#1a2029}
@media(prefers-color-scheme:light){:root{--bg:#f8fafc;--panel:#ffffff;--line:#e2e8f0;--fg:#0f172a;--muted:#475569;--accent:#2563eb;--code:#f1f5f9}}
*{box-sizing:border-box}
body{margin:0;padding:2.5rem 1.25rem;font:15px/1.55 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:44rem;margin:0 auto;background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:1.75rem 2rem}
h1{margin:0 0 .25rem;font-size:1.35rem;letter-spacing:-.01em}
.meta{margin:0 0 1.25rem;color:var(--muted);font-size:.9rem}
.note{color:var(--muted);font-size:.82rem}
.badge{display:inline-block;padding:.15rem .5rem;border-radius:999px;background:var(--code);border:1px solid var(--line);font:600 .78rem/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}
table{width:100%;border-collapse:collapse;margin:1rem 0 0}
th,td{text-align:left;padding:.6rem .25rem;border-top:1px solid var(--line);vertical-align:baseline}
th{width:40%;font-weight:500;color:var(--muted)}
code{font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);padding:.15rem .4rem;border-radius:6px}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
.cta{display:flex;flex-wrap:wrap;gap:.65rem;margin:1.25rem 0 0}
.btn{display:inline-block;padding:.55rem .95rem;border-radius:8px;background:var(--accent);color:#fff;font-weight:600;font-size:.9rem}
.btn:hover{text-decoration:none;opacity:.92}
.btn-secondary{background:var(--code);color:var(--fg);border:1px solid var(--line)}
.btn-secondary:hover{border-color:var(--accent)}
</style>
</head>
<body>
<main>
  <h1>Archway Commerce</h1>
  <p class="meta">Open-source commerce engine &middot; Shopify API <span class="badge">${escapeHtml(payload.apiVersion)}</span></p>
  <table><tbody>${list}</tbody></table>
  ${ctaMarkup}
</main>
</body>
</html>`;
}

export const PLAYGROUND_DEMO_CART_MUTATION = [
  "mutation DemoCartCheckout($input: CartInput!) {",
  "  cartCreate(input: $input) {",
  "    cart {",
  "      id",
  "      checkoutUrl",
  "      totalQuantity",
  "      cost {",
  "        subtotalAmount { amount currencyCode }",
  "        totalAmount { amount currencyCode }",
  "      }",
  "      discountCodes { code applicable }",
  "      appliedGiftCards {",
  "        lastCharacters",
  "        amountUsed { amount currencyCode }",
  "        balance { amount currencyCode }",
  "      }",
  "    }",
  "    userErrors { field message }",
  "  }",
  "}",
].join("\n");

export const PLAYGROUND_INTROSPECTION_QUERY = [
  "query PlaygroundSchemaExplorer {",
  "  __schema {",
  "    queryType { name }",
  "    mutationType { name }",
  "    types {",
  "      kind",
  "      name",
  "      fields {",
  "        name",
  "        args { name type { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } } } }",
  "        type { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } } }",
  "      }",
  "      inputFields { name type { kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } } } }",
  "      enumValues { name }",
  "    }",
  "  }",
  "}",
].join("\n");

function playgroundHtml(nonce: string, opts: { localDemo: boolean; adminUrl: string | null }): string {
  const version = escapeHtml(API_VERSION);
  const storefrontEndpoint = `/api/${API_VERSION}/graphql.json`;
  const adminEndpoint = `/admin/api/${API_VERSION}/graphql.json`;
  const adminLink = opts.adminUrl
    ? `\n    <a href="${escapeHtml(opts.adminUrl)}" target="_blank" rel="noopener noreferrer">Merchant Admin</a>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Archway Commerce GraphQL Playground</title>
<style nonce="${nonce}">
:root{color-scheme:dark light;--bg:#0b0d10;--panel:#12161c;--input:#0e1116;--line:#242b35;--fg:#eef2f6;--muted:#8f9aa8;--accent:#3b82f6;--ok:#16a34a;--err:#dc2626}
@media(prefers-color-scheme:light){:root{--bg:#f8fafc;--panel:#ffffff;--input:#f8fafc;--line:#cbd5e1;--fg:#0f172a;--muted:#475569;--accent:#2563eb;--ok:#15803d;--err:#b91c1c}}
*{box-sizing:border-box}
body{margin:0;font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:var(--bg);color:var(--fg);min-height:100vh;display:flex;flex-direction:column}
header{display:flex;flex-wrap:wrap;gap:.75rem;align-items:center;justify-content:space-between;padding:.75rem 1.25rem;background:var(--panel);border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:.6rem;font-weight:600}
.brand a{color:var(--muted);text-decoration:none;font-size:.85rem;font-weight:400}
.controls{display:flex;flex-wrap:wrap;gap:.5rem;align-items:center}
.seg{display:inline-flex;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--input)}
.seg button{border:0;background:transparent;color:var(--muted);padding:.42rem .75rem;font:500 13px/1.2 inherit;cursor:pointer}
.seg button[aria-pressed="true"]{background:var(--accent);color:#fff}
.presets{display:flex;flex-wrap:wrap;gap:.4rem;align-items:center;padding:.55rem 1.25rem;background:var(--panel);border-bottom:1px solid var(--line)}
.presets span{color:var(--muted);font-size:12px;margin-right:.25rem}
.preset{border:1px solid var(--line);background:var(--input);color:var(--fg);padding:.3rem .65rem;border-radius:6px;font:500 12px/1.2 inherit;cursor:pointer}
.preset:hover{border-color:var(--accent)}
.run{border:0;background:var(--accent);color:#fff;padding:.45rem .95rem;border-radius:8px;font:600 13px/1.2 inherit;cursor:pointer}
.run:disabled{opacity:.6;cursor:wait}
.workspace{flex:1;display:flex;min-height:0}
.grid{flex:1;display:grid;grid-template-columns:1fr 1fr;gap:1px;background:var(--line);min-height:0}
@media(max-width:900px){.grid{grid-template-columns:1fr}}
.pane{background:var(--panel);display:flex;flex-direction:column;min-height:0;padding:.9rem 1.1rem;gap:.75rem}
label{display:block;font-size:12px;font-weight:600;color:var(--muted);margin-bottom:.3rem}
input,textarea{width:100%;background:var(--input);color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:.55rem .7rem;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}
textarea{resize:vertical}
.token-row{display:flex;gap:.4rem;align-items:stretch}
.token-row input{flex:1;min-width:0}
.token-row .preset{white-space:nowrap}
.token-hint{margin-top:.3rem}
.hidden{display:none!important}
.query-wrap{display:flex;flex-direction:column;flex:1}
#query{min-height:17rem;flex:1}
#variables,#headers{min-height:4.5rem}
.row{display:grid;grid-template-columns:1fr 1fr;gap:.75rem}
@media(max-width:600px){.row{grid-template-columns:1fr}}
.bar{display:flex;flex-wrap:wrap;gap:.6rem;align-items:center;justify-content:space-between;font-size:12px;color:var(--muted)}
.pill{display:inline-block;padding:.15rem .5rem;border-radius:999px;border:1px solid var(--line);font:600 12px/1.3 ui-monospace,SFMono-Regular,Menlo,monospace}
.pill.ok{border-color:var(--ok);color:var(--ok)}
.pill.err{border-color:var(--err);color:var(--err)}
pre{margin:0;flex:1;min-height:18rem;overflow:auto;background:var(--input);border:1px solid var(--line);border-radius:8px;padding:.85rem;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;word-break:break-word}
.cost{display:none;flex-wrap:wrap;gap:.5rem;padding:.55rem .75rem;border:1px solid var(--line);border-radius:8px;background:var(--input);font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}
.cost.visible{display:flex}
.banner{display:none;flex-wrap:wrap;gap:.6rem;align-items:center;justify-content:space-between;padding:.55rem .75rem;border:1px solid var(--ok);border-radius:8px;background:var(--input);font-size:13px}
.banner.visible{display:flex}
.banner a{display:inline-block;padding:.35rem .75rem;border-radius:6px;background:var(--ok);color:#fff;font-weight:600;text-decoration:none;font-size:12px}
.banner a:hover{opacity:.9}
.hint{color:var(--muted);font-size:12px}
.schema-drawer{width:22rem;max-width:100%;background:var(--panel);border-left:1px solid var(--line);display:flex;flex-direction:column;min-height:0;padding:.9rem 1rem;gap:.65rem}
@media(max-width:1100px){.workspace{flex-direction:column}.schema-drawer{width:100%;border-left:0;border-top:1px solid var(--line);max-height:24rem}}
.schema-head{display:flex;gap:.4rem;align-items:center;justify-content:space-between}
.schema-head strong{font-size:13px}
.schema-actions{display:flex;gap:.35rem}
.schema-list{flex:1;overflow:auto;display:flex;flex-direction:column;gap:.35rem;padding-right:.2rem}
.schema-type{border:1px solid var(--line);border-radius:6px;background:var(--input);padding:.35rem .55rem;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}
.schema-type summary{cursor:pointer;font-weight:600;list-style-position:inside}
.schema-kind{color:var(--muted);font-weight:400;margin-left:.35rem}
.schema-fields{margin:.35rem 0 0;padding-left:.85rem;list-style:none;display:flex;flex-direction:column;gap:.2rem}
.schema-fields li{color:var(--fg);word-break:break-word}
.schema-field-type{color:var(--muted)}
</style>
</head>
<body>
<header>
  <div class="brand">
    <span>Archway Commerce Playground</span>
    <span class="pill">${version}</span>
    <a href="/">Discovery</a>${adminLink}
  </div>
  <div class="controls">
    <div class="seg" role="group" aria-label="GraphQL API">
      <button type="button" id="mode-storefront" aria-pressed="true">Storefront ${version}</button>
      <button type="button" id="mode-admin" aria-pressed="false">Admin ${version}</button>
    </div>
    <button type="button" id="copy-curl" class="preset">Copy as curl</button>
    <button type="button" id="toggle-schema" class="preset" aria-expanded="false" aria-controls="schema-drawer">Schema Explorer</button>
    <button type="button" id="run" class="run">Run (Ctrl/Cmd+Enter)</button>
  </div>
</header>
<div class="presets">
  <span>Starter queries:</span>
  <button type="button" class="preset" data-preset="shopProducts">Shop + Products</button>
  <button type="button" class="preset" data-preset="cartCreate">Demo Cart + Checkout</button>
  <button type="button" class="preset" data-preset="adminOrders">Admin Orders</button>
  <span class="hint" id="endpoint-label">POST ${escapeHtml(storefrontEndpoint)}</span>
</div>
<div class="workspace">
  <div class="grid">
    <section class="pane">
      <div>
        <label for="token" id="token-label">X-Shopify-Storefront-Access-Token</label>
        <div class="token-row">
          <input id="token" type="password" autocomplete="off" spellcheck="false" placeholder="Paste access token (kept in memory only)">
          <button type="button" id="toggle-token" class="preset" aria-pressed="false">Show</button>
          <button type="button" id="fill-demo-token" class="preset">Fill demo token</button>
        </div>
        <div id="token-hint" class="hint token-hint"></div>
      </div>
      <div class="query-wrap">
        <label for="query">Query / Mutation</label>
        <textarea id="query" spellcheck="false"></textarea>
      </div>
      <div class="row">
        <div>
          <label for="variables">Variables (JSON)</label>
          <textarea id="variables" spellcheck="false">{}</textarea>
        </div>
        <div>
          <label for="headers">Extra Headers (JSON)</label>
          <textarea id="headers" spellcheck="false">{}</textarea>
        </div>
      </div>
    </section>
    <section class="pane">
      <div class="bar">
        <div>
          <span id="status" class="pill">Ready</span>
          <span id="timing"></span>
        </div>
        <span id="meta"></span>
      </div>
      <div id="cost" class="cost" aria-label="Query cost"></div>
      <div id="checkout-banner" class="banner" aria-live="polite"></div>
      <pre id="output">// Press Run or Ctrl/Cmd+Enter to execute a GraphQL operation.</pre>
    </section>
  </div>
  <aside id="schema-drawer" class="schema-drawer hidden" aria-label="Schema Explorer">
    <div class="schema-head">
      <strong>Schema Explorer</strong>
      <div class="schema-actions">
        <button type="button" id="schema-refresh" class="preset">Introspect</button>
        <button type="button" id="schema-close" class="preset">Close</button>
      </div>
    </div>
    <input id="schema-filter" type="search" autocomplete="off" spellcheck="false" placeholder="Filter types and fields...">
    <div id="schema-status" class="hint">Open to introspect the selected endpoint.</div>
    <div id="schema-list" class="schema-list"></div>
  </aside>
</div>
<script nonce="${nonce}">
(() => {
  const LOCAL_DEMO_MODE = ${JSON.stringify(opts.localDemo)};
  const DEMO_STOREFRONT_TOKEN = "prototype-not-a-secret";
  const DEMO_VARIANT_PLACEHOLDER = "<auto-filled from catalog>";
  const DEMO_DISCOUNT_CODE = "WELCOME10";
  const DEMO_GIFT_CARD_CODE = "DEMO-GIFT-CARD-2026";
  const DEMO_BUYER_EMAIL = "demo@example.com";
  const MAX_DEMO_VARIANT_PRICE = 85;
  const DEMO_CATALOG_LOOKUP_QUERY = [
    "query PlaygroundDemoVariant {",
    "  shop { paymentSettings { countryCode } }",
    "  products(first: 10) {",
    "    nodes {",
    "      title",
    "      variants(first: 5) {",
    "        nodes {",
    "          id",
    "          availableForSale",
    "          price { amount currencyCode }",
    "        }",
    "      }",
    "    }",
    "  }",
    "}",
  ].join("\\n");

  const ENDPOINTS = {
    storefront: {
      url: ${JSON.stringify(storefrontEndpoint)},
      header: "X-Shopify-Storefront-Access-Token",
      envPlaceholder: "$ARCHWAY_STOREFRONT_TOKEN",
      hint: LOCAL_DEMO_MODE
        ? "Demo storefront token prefilled for the local seeded shop. Kept in memory only."
        : "Paste your Storefront API access token (kept in memory only).",
    },
    admin: {
      url: ${JSON.stringify(adminEndpoint)},
      header: "X-Shopify-Access-Token",
      envPlaceholder: "$ARCHWAY_OWNER_KEY",
      hint: "Paste your cmk_... owner key from quickstart (kept in memory only).",
    },
  };

  const SENSITIVE_HEADERS = new Set([
    "authorization",
    "cookie",
    "x-shopify-storefront-access-token",
    "shopify-storefront-private-token",
    "x-shopify-access-token",
    "x-archway-admin-session",
  ]);

  const INTROSPECTION_QUERY = ${JSON.stringify(PLAYGROUND_INTROSPECTION_QUERY)};
  const DEMO_CART_MUTATION = ${JSON.stringify(PLAYGROUND_DEMO_CART_MUTATION)};

  function demoAddressFor(countryCode) {
    const code = String(countryCode || "CA").trim().toUpperCase() || "CA";
    if (code === "CA") {
      return {
        firstName: "Demo",
        lastName: "Shopper",
        address1: "150 Elgin St",
        city: "Ottawa",
        province: "ON",
        country: "CA",
        zip: "K2P 1L4",
      };
    }
    if (code === "US") {
      return {
        firstName: "Demo",
        lastName: "Shopper",
        address1: "123 Main St",
        city: "San Francisco",
        province: "CA",
        country: "US",
        zip: "94105",
      };
    }
    if (code === "GB") {
      return {
        firstName: "Demo",
        lastName: "Shopper",
        address1: "10 Downing St",
        city: "London",
        country: "GB",
        zip: "SW1A 2AA",
      };
    }
    return {
      firstName: "Demo",
      lastName: "Shopper",
      address1: "123 Demo St",
      city: "Demo City",
      country: code,
      zip: "10001",
    };
  }

  function demoCartVariables(variantId, countryCode) {
    const code = String(countryCode || "CA").trim().toUpperCase() || "CA";
    return {
      input: {
        lines: [{ merchandiseId: variantId, quantity: 1 }],
        discountCodes: [DEMO_DISCOUNT_CODE],
        giftCardCodes: [DEMO_GIFT_CARD_CODE],
        buyerIdentity: {
          email: DEMO_BUYER_EMAIL,
          countryCode: code,
          deliveryAddressPreferences: [{ deliveryAddress: demoAddressFor(code) }],
        },
      },
    };
  }

  function pickDemoVariant(products) {
    const available = [];
    for (const product of products || []) {
      const nodes = product && product.variants && Array.isArray(product.variants.nodes) ? product.variants.nodes : [];
      for (const variant of nodes) {
        if (!variant || !variant.availableForSale || !variant.id) continue;
        const amount = Number(variant.price && variant.price.amount);
        if (!Number.isFinite(amount)) continue;
        available.push({ id: variant.id, numericPrice: amount });
      }
    }
    if (!available.length) return null;
    const positiveAffordable = available
      .filter((v) => v.numericPrice > 0 && v.numericPrice <= MAX_DEMO_VARIANT_PRICE)
      .sort((a, b) => a.numericPrice - b.numericPrice);
    if (positiveAffordable.length) return positiveAffordable[0].id;
    const anyAffordable = available
      .filter((v) => v.numericPrice <= MAX_DEMO_VARIANT_PRICE)
      .sort((a, b) => a.numericPrice - b.numericPrice);
    if (anyAffordable.length) return anyAffordable[0].id;
    return available.sort((a, b) => a.numericPrice - b.numericPrice)[0].id;
  }

  const PRESETS = {
    shopProducts: {
      mode: "storefront",
      query: [
        "query ShopAndProducts {",
        "  shop {",
        "    name",
        "    primaryDomain { url }",
        "    paymentSettings { countryCode currencyCode }",
        "  }",
        "  products(first: 6) {",
        "    nodes {",
        "      id",
        "      handle",
        "      title",
        "      priceRange {",
        "        minVariantPrice { amount currencyCode }",
        "      }",
        "      variants(first: 2) {",
        "        nodes {",
        "          id",
        "          title",
        "          availableForSale",
        "          price { amount currencyCode }",
        "        }",
        "      }",
        "    }",
        "  }",
        "}",
      ].join("\\n"),
      variables: "{}",
    },
    cartCreate: {
      mode: "storefront",
      query: DEMO_CART_MUTATION,
      variables: JSON.stringify(demoCartVariables(DEMO_VARIANT_PLACEHOLDER, "CA"), null, 2),
    },
    adminOrders: {
      mode: "admin",
      query: [
        "query AdminOverview {",
        "  shop {",
        "    name",
        "    currencyCode",
        "  }",
        "  products(first: 5) {",
        "    nodes {",
        "      id",
        "      title",
        "      handle",
        "      status",
        "    }",
        "  }",
        "  orders(first: 5) {",
        "    nodes {",
        "      id",
        "      name",
        "    }",
        "  }",
        "}",
      ].join("\\n"),
      variables: "{}",
    },
  };

  let mode = "storefront";
  const tokens = { storefront: LOCAL_DEMO_MODE ? DEMO_STOREFRONT_TOKEN : "", admin: "" };
  const schemaCache = { storefront: null, admin: null };
  let demoSeedCache = null;
  let demoSeedInFlight = null;
  let copyTimer = null;

  const btnStorefront = document.getElementById("mode-storefront");
  const btnAdmin = document.getElementById("mode-admin");
  const btnRun = document.getElementById("run");
  const btnCopyCurl = document.getElementById("copy-curl");
  const btnToggleToken = document.getElementById("toggle-token");
  const btnFillDemo = document.getElementById("fill-demo-token");
  const btnToggleSchema = document.getElementById("toggle-schema");
  const btnSchemaRefresh = document.getElementById("schema-refresh");
  const btnSchemaClose = document.getElementById("schema-close");
  const tokenInput = document.getElementById("token");
  const tokenLabel = document.getElementById("token-label");
  const tokenHint = document.getElementById("token-hint");
  const endpointLabel = document.getElementById("endpoint-label");
  const queryEl = document.getElementById("query");
  const variablesEl = document.getElementById("variables");
  const headersEl = document.getElementById("headers");
  const statusEl = document.getElementById("status");
  const timingEl = document.getElementById("timing");
  const metaEl = document.getElementById("meta");
  const costEl = document.getElementById("cost");
  const checkoutBannerEl = document.getElementById("checkout-banner");
  const outputEl = document.getElementById("output");
  const schemaDrawer = document.getElementById("schema-drawer");
  const schemaFilterEl = document.getElementById("schema-filter");
  const schemaStatusEl = document.getElementById("schema-status");
  const schemaListEl = document.getElementById("schema-list");

  function setMode(next) {
    tokens[mode] = tokenInput.value;
    mode = next;
    btnStorefront.setAttribute("aria-pressed", String(mode === "storefront"));
    btnAdmin.setAttribute("aria-pressed", String(mode === "admin"));
    tokenLabel.textContent = ENDPOINTS[mode].header;
    tokenHint.textContent = ENDPOINTS[mode].hint;
    endpointLabel.textContent = "POST " + ENDPOINTS[mode].url;
    tokenInput.value = tokens[mode];
    btnFillDemo.classList.toggle("hidden", mode !== "storefront" || !LOCAL_DEMO_MODE);
    if (!schemaDrawer.classList.contains("hidden")) {
      if (schemaCache[mode]) renderSchema(schemaCache[mode]);
      else void loadSchema(false);
    }
  }

  function cacheDemoSeedFromCatalog(data) {
    if (!data || typeof data !== "object") return null;
    const products = data.products && Array.isArray(data.products.nodes) ? data.products.nodes : null;
    if (!products) return null;
    const variantId = pickDemoVariant(products);
    if (!variantId) return null;
    const rawCountry = data.shop && data.shop.paymentSettings && data.shop.paymentSettings.countryCode;
    const countryCode = typeof rawCountry === "string" && rawCountry.trim() ? rawCountry.trim().toUpperCase() : "CA";
    demoSeedCache = { variantId, countryCode };
    return demoSeedCache;
  }

  async function resolveDemoVariant() {
    if (demoSeedCache) return demoSeedCache;
    if (demoSeedInFlight) return demoSeedInFlight;
    const storefrontToken = (mode === "storefront" ? tokenInput.value : tokens.storefront).trim()
      || (LOCAL_DEMO_MODE ? DEMO_STOREFRONT_TOKEN : "");
    if (!storefrontToken) return null;
    demoSeedInFlight = (async () => {
      try {
        const res = await fetch(ENDPOINTS.storefront.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Shopify-Storefront-Access-Token": storefrontToken,
          },
          body: JSON.stringify({ query: DEMO_CATALOG_LOOKUP_QUERY }),
        });
        if (!res.ok) return null;
        const parsed = await res.json().catch(() => null);
        return cacheDemoSeedFromCatalog(parsed && parsed.data);
      } catch {
        return null;
      } finally {
        demoSeedInFlight = null;
      }
    })();
    return demoSeedInFlight;
  }

  async function populateDemoCartVariables() {
    const seed = await resolveDemoVariant();
    if (!seed) return null;
    if (variablesEl.value.includes(DEMO_VARIANT_PLACEHOLDER)) {
      try {
        const parsed = JSON.parse(variablesEl.value);
        if (parsed && parsed.input && Array.isArray(parsed.input.lines) && parsed.input.lines[0] && parsed.input.lines[0].merchandiseId === DEMO_VARIANT_PLACEHOLDER) {
          variablesEl.value = JSON.stringify(demoCartVariables(seed.variantId, seed.countryCode), null, 2);
        }
      } catch {}
    }
    return seed;
  }

  function applyPreset(name) {
    const preset = PRESETS[name];
    if (!preset) return;
    if (preset.mode !== mode) setMode(preset.mode);
    queryEl.value = preset.query;
    if (name === "cartCreate" && demoSeedCache) {
      variablesEl.value = JSON.stringify(demoCartVariables(demoSeedCache.variantId, demoSeedCache.countryCode), null, 2);
      return;
    }
    variablesEl.value = preset.variables;
    if (name === "cartCreate") {
      void populateDemoCartVariables();
    }
  }

  function parseExtraHeaders() {
    const rawHeaders = headersEl.value.trim();
    if (!rawHeaders) return {};
    const parsed = JSON.parse(rawHeaders);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Headers must be a JSON object");
    }
    return parsed;
  }

  function buildHeaders(extraHeaders) {
    const reqHeaders = new Headers();
    reqHeaders.set("Content-Type", "application/json");
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v !== undefined && v !== null) reqHeaders.set(k, String(v));
    }
    const token = tokenInput.value.trim();
    if (token) reqHeaders.set(ENDPOINTS[mode].header, token);
    return reqHeaders;
  }

  function safeCheckoutUrl(val) {
    if (typeof val !== "string") return null;
    const trimmed = val.trim();
    const httpPrefix = "http:" + "//";
    const httpsPrefix = "https:" + "//";
    if (!trimmed.startsWith(httpPrefix) && !trimmed.startsWith(httpsPrefix)) return null;
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
    } catch {
      return null;
    }
  }

  function findCheckoutUrl(value, depth) {
    if (!value || typeof value !== "object" || depth > 8) return null;
    if (Array.isArray(value)) {
      for (const item of value) {
        const hit = findCheckoutUrl(item, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    if (typeof value.checkoutUrl === "string") {
      const safe = safeCheckoutUrl(value.checkoutUrl);
      if (safe) return safe;
    }
    for (const child of Object.values(value)) {
      const hit = findCheckoutUrl(child, depth + 1);
      if (hit) return hit;
    }
    return null;
  }

  function renderCheckoutBanner(parsed) {
    checkoutBannerEl.replaceChildren();
    const url = parsed && typeof parsed === "object" && parsed.data ? findCheckoutUrl(parsed.data, 0) : null;
    if (!url) {
      checkoutBannerEl.classList.remove("visible");
      return;
    }
    const label = document.createElement("span");
    label.textContent = "Hosted checkout URL returned by response";
    const link = document.createElement("a");
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = "Open hosted checkout";
    checkoutBannerEl.appendChild(label);
    checkoutBannerEl.appendChild(link);
    checkoutBannerEl.classList.add("visible");
  }

  function renderCost(parsed) {
    costEl.replaceChildren();
    const cost = parsed && typeof parsed === "object" && parsed.extensions && parsed.extensions.cost;
    if (!cost || typeof cost !== "object") {
      costEl.classList.remove("visible");
      return;
    }
    const items = [];
    if (typeof cost.requestedQueryCost === "number") items.push("requested: " + cost.requestedQueryCost);
    if (typeof cost.actualQueryCost === "number") items.push("actual: " + cost.actualQueryCost);
    const ts = cost.throttleStatus;
    if (ts && typeof ts === "object") {
      if (typeof ts.currentlyAvailable === "number" && typeof ts.maximumAvailable === "number") {
        items.push("bucket: " + ts.currentlyAvailable + "/" + ts.maximumAvailable);
      }
      if (typeof ts.restoreRate === "number") items.push("restore: " + ts.restoreRate + "/s");
    }
    if (!items.length) {
      costEl.classList.remove("visible");
      return;
    }
    for (const text of items) {
      const span = document.createElement("span");
      span.className = "pill";
      span.textContent = text;
      costEl.appendChild(span);
    }
    costEl.classList.add("visible");
  }

  function shellSingleQuote(text) {
    return "'" + String(text).replace(/'/g, "'\\\\''") + "'";
  }

  function buildCurlCommand() {
    let variables = {};
    try {
      const rawVars = variablesEl.value.trim();
      if (rawVars) variables = JSON.parse(rawVars);
    } catch {}
    let extra = {};
    try { extra = parseExtraHeaders(); } catch {}
    const endpoint = ENDPOINTS[mode];
    const url = window.location.origin + endpoint.url;
    const activeToken = tokenInput.value.trim();
    const usePublicDemoToken = LOCAL_DEMO_MODE && mode === "storefront" && activeToken === DEMO_STOREFRONT_TOKEN;
    const authHeaderLine = usePublicDemoToken
      ? "  -H " + shellSingleQuote(endpoint.header + ": " + DEMO_STOREFRONT_TOKEN) + " \\\\"
      : '  -H "' + endpoint.header + ": " + endpoint.envPlaceholder + '" \\\\';
    const lines = [
      "curl -sS -X POST " + shellSingleQuote(url) + " \\\\",
      '  -H "Content-Type: application/json" \\\\',
      authHeaderLine,
    ];
    for (const [k, v] of Object.entries(extra)) {
      if (SENSITIVE_HEADERS.has(k.toLowerCase()) || k.toLowerCase() === "content-type") continue;
      if (v === undefined || v === null) continue;
      lines.push("  -H " + shellSingleQuote(k + ": " + String(v)) + " \\\\");
    }
    lines.push("  --data-raw " + shellSingleQuote(JSON.stringify({ query: queryEl.value, variables })));
    return lines.join("\\n");
  }

  async function copyAsCurl() {
    if (variablesEl.value.includes(DEMO_VARIANT_PLACEHOLDER)) {
      await populateDemoCartVariables();
    }
    const cmd = buildCurlCommand();
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(cmd);
      } else {
        const tmp = document.createElement("textarea");
        tmp.value = cmd;
        document.body.appendChild(tmp);
        tmp.select();
        document.execCommand("copy");
        tmp.remove();
      }
      btnCopyCurl.textContent = "Copied curl";
    } catch {
      btnCopyCurl.textContent = "Copy failed";
    }
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { btnCopyCurl.textContent = "Copy as curl"; }, 1800);
  }

  function formatTypeRef(ref) {
    if (!ref) return "Unknown";
    if (ref.kind === "NON_NULL") return formatTypeRef(ref.ofType) + "!";
    if (ref.kind === "LIST") return "[" + formatTypeRef(ref.ofType) + "]";
    return ref.name || "Unknown";
  }

  function renderSchema(schema) {
    schemaListEl.replaceChildren();
    const filter = schemaFilterEl.value.trim().toLowerCase();
    const queryName = schema.queryType && schema.queryType.name;
    const mutationName = schema.mutationType && schema.mutationType.name;
    const visibleTypes = (schema.types || []).filter((t) => t && t.name && !t.name.startsWith("__"));
    visibleTypes.sort((a, b) => {
      const rank = (name) => (name === queryName ? 0 : name === mutationName ? 1 : 2);
      const diff = rank(a.name) - rank(b.name);
      return diff !== 0 ? diff : a.name.localeCompare(b.name);
    });

    let renderedCount = 0;
    const MAX_TYPES = 120;
    for (const type of visibleTypes) {
      const nameMatches = !filter || type.name.toLowerCase().includes(filter);
      const rawItems = type.fields || type.inputFields || type.enumValues || [];
      const matchingItems = nameMatches
        ? rawItems
        : rawItems.filter((item) => item && item.name && item.name.toLowerCase().includes(filter));
      if (!nameMatches && matchingItems.length === 0) continue;
      if (renderedCount >= MAX_TYPES) break;
      renderedCount++;

      const details = document.createElement("details");
      details.className = "schema-type";
      if ((type.name === queryName || type.name === mutationName) && (!filter || matchingItems.length > 0)) {
        details.open = true;
      } else if (filter && matchingItems.length > 0) {
        details.open = true;
      }

      const summary = document.createElement("summary");
      summary.textContent = type.name;
      const kindSpan = document.createElement("span");
      kindSpan.className = "schema-kind";
      kindSpan.textContent = type.kind;
      summary.appendChild(kindSpan);
      details.appendChild(summary);

      if (matchingItems.length > 0) {
        const ul = document.createElement("ul");
        ul.className = "schema-fields";
        for (const item of matchingItems.slice(0, 60)) {
          const li = document.createElement("li");
          const args = Array.isArray(item.args) && item.args.length
            ? "(" + item.args.map((a) => a.name + ": " + formatTypeRef(a.type)).join(", ") + ")"
            : "";
          li.textContent = item.name + args;
          if (item.type) {
            const typeSpan = document.createElement("span");
            typeSpan.className = "schema-field-type";
            typeSpan.textContent = ": " + formatTypeRef(item.type);
            li.appendChild(typeSpan);
          }
          ul.appendChild(li);
        }
        details.appendChild(ul);
      }
      schemaListEl.appendChild(details);
    }
    schemaStatusEl.textContent = renderedCount
      ? "Showing " + renderedCount + " of " + visibleTypes.length + " types (" + mode + ")"
      : "No matching types or fields.";
  }

  async function loadSchema(force) {
    if (!force && schemaCache[mode]) {
      renderSchema(schemaCache[mode]);
      return;
    }
    let extra = {};
    try { extra = parseExtraHeaders(); } catch {}
    const reqHeaders = buildHeaders(extra);
    schemaStatusEl.textContent = "Introspecting " + ENDPOINTS[mode].url + "...";
    schemaListEl.replaceChildren();
    try {
      const res = await fetch(ENDPOINTS[mode].url, {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify({ query: INTROSPECTION_QUERY }),
      });
      const parsed = await res.json().catch(() => null);
      const schema = parsed && parsed.data && parsed.data.__schema;
      if (!res.ok || !schema) {
        const msg = (parsed && parsed.errors && parsed.errors[0] && parsed.errors[0].message)
          || ("HTTP " + res.status + " (enter a valid token to introspect)");
        schemaStatusEl.textContent = "Introspection failed: " + msg;
        return;
      }
      schemaCache[mode] = schema;
      renderSchema(schema);
    } catch (err) {
      schemaStatusEl.textContent = "Introspection error: " + String(err);
    }
  }

  async function runQuery() {
    let variables = {};
    const rawVars = variablesEl.value.trim();
    if (rawVars) {
      try {
        variables = JSON.parse(rawVars);
      } catch (err) {
        statusEl.textContent = "Invalid Variables JSON";
        statusEl.className = "pill err";
        outputEl.textContent = String(err);
        return;
      }
    }

    let extraHeaders = {};
    try {
      extraHeaders = parseExtraHeaders();
    } catch (err) {
      statusEl.textContent = "Invalid Headers JSON";
      statusEl.className = "pill err";
      outputEl.textContent = String(err);
      return;
    }

    const reqHeaders = buildHeaders(extraHeaders);

    if (
      mode === "storefront"
      && variables
      && typeof variables === "object"
      && variables.input
      && typeof variables.input === "object"
      && Array.isArray(variables.input.lines)
      && variables.input.lines[0]
      && variables.input.lines[0].merchandiseId === DEMO_VARIANT_PLACEHOLDER
    ) {
      const seed = await resolveDemoVariant();
      if (seed) {
        variables.input.lines[0].merchandiseId = seed.variantId;
        if (variables.input.buyerIdentity && variables.input.buyerIdentity.email === DEMO_BUYER_EMAIL) {
          variables.input.buyerIdentity.countryCode = seed.countryCode;
          variables.input.buyerIdentity.deliveryAddressPreferences = [{ deliveryAddress: demoAddressFor(seed.countryCode) }];
        }
        variablesEl.value = JSON.stringify(variables, null, 2);
      }
    }

    btnRun.disabled = true;
    statusEl.textContent = "Running...";
    statusEl.className = "pill";
    timingEl.textContent = "";
    metaEl.textContent = "";
    costEl.classList.remove("visible");
    checkoutBannerEl.classList.remove("visible");

    const started = performance.now();
    try {
      const res = await fetch(ENDPOINTS[mode].url, {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify({ query: queryEl.value, variables }),
      });
      const elapsed = Math.round(performance.now() - started);
      const raw = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch {}
      if (mode === "storefront" && res.ok && parsed && parsed.data) {
        cacheDemoSeedFromCatalog(parsed.data);
      }

      const hasErrors = Boolean(parsed && Array.isArray(parsed.errors) && parsed.errors.length > 0);
      statusEl.textContent = "HTTP " + res.status;
      statusEl.className = res.ok && !hasErrors ? "pill ok" : "pill err";
      timingEl.textContent = elapsed + " ms";
      const reqId = res.headers.get("x-request-id");
      const apiVer = res.headers.get("x-shopify-api-version");
      metaEl.textContent = [apiVer ? "api=" + apiVer : "", reqId ? "req=" + reqId : ""].filter(Boolean).join(" ");
      renderCost(parsed);
      renderCheckoutBanner(parsed);
      outputEl.textContent = parsed ? JSON.stringify(parsed, null, 2) : raw;
    } catch (err) {
      statusEl.textContent = "Network Error";
      statusEl.className = "pill err";
      outputEl.textContent = String(err);
    } finally {
      btnRun.disabled = false;
    }
  }

  btnStorefront.addEventListener("click", () => setMode("storefront"));
  btnAdmin.addEventListener("click", () => setMode("admin"));
  btnRun.addEventListener("click", runQuery);
  btnCopyCurl.addEventListener("click", () => void copyAsCurl());
  btnToggleToken.addEventListener("click", () => {
    const showing = tokenInput.type === "text";
    tokenInput.type = showing ? "password" : "text";
    btnToggleToken.textContent = showing ? "Show" : "Hide";
    btnToggleToken.setAttribute("aria-pressed", String(!showing));
  });
  btnFillDemo.addEventListener("click", () => {
    if (mode !== "storefront") setMode("storefront");
    tokenInput.value = DEMO_STOREFRONT_TOKEN;
    tokens.storefront = DEMO_STOREFRONT_TOKEN;
    tokenInput.focus();
  });
  btnToggleSchema.addEventListener("click", () => {
    const open = schemaDrawer.classList.toggle("hidden") === false;
    btnToggleSchema.setAttribute("aria-expanded", String(open));
    if (open) void loadSchema(false);
  });
  btnSchemaRefresh.addEventListener("click", () => void loadSchema(true));
  btnSchemaClose.addEventListener("click", () => {
    schemaDrawer.classList.add("hidden");
    btnToggleSchema.setAttribute("aria-expanded", "false");
  });
  schemaFilterEl.addEventListener("input", () => {
    if (schemaCache[mode]) renderSchema(schemaCache[mode]);
  });
  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => applyPreset(btn.getAttribute("data-preset")));
  });
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      runQuery();
    }
  });

  tokenInput.value = tokens.storefront;
  setMode("storefront");
  applyPreset("shopProducts");
})();
</script>
</body>
</html>`;
}

const READY_CACHE_MS = 1500;

export function discoveryRoutes(db: Db, env: NodeJS.ProcessEnv = process.env, limiter: LimiterFactory = makeLimiter): Hono {
  const app = new Hono();
  const readyLimiter = limiter({ name: "ready-probe", max: 60, windowMs: 60_000 });
  let readyInFlight: Promise<boolean> | undefined;
  let readyOkUntil = 0;

  app.get("/", (c) => {
    const payload = discoveryPayload(env);
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Archway-Version", ENGINE_VERSION);
    c.header("Vary", "Accept");
    if (prefersHtml(c.req.header("accept"))) {
      const nonce = randomBytes(16).toString("base64");
      c.header(
        "Content-Security-Policy",
        `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'`,
      );
      c.header("Referrer-Policy", "no-referrer");
      return c.html(landingHtml(payload, nonce, resolveAdminUrl(env)));
    }
    return c.json(payload);
  });

  app.get("/ready", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Archway-Version", ENGINE_VERSION);
    const wait = await clientRetryAfter(c, readyLimiter);
    if (wait) return throttled(c, wait);
    if (performance.now() < readyOkUntil) {
      return c.json({ ok: true }, 200);
    }
    if (!readyInFlight) {
      readyInFlight = (async () => {
        try {
          await db.execute(sql`select 1`);
          readyOkUntil = performance.now() + READY_CACHE_MS;
          return true;
        } catch {
          readyOkUntil = 0;
          return false;
        } finally {
          readyInFlight = undefined;
        }
      })();
    }
    const ok = await readyInFlight;
    return c.json({ ok }, ok ? 200 : 503);
  });

  app.get("/playground", (c) => {
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("X-Archway-Version", ENGINE_VERSION);
    if (!isPlaygroundEnabled(env)) {
      return c.json({ error: "not found" }, 404);
    }
    const nonce = randomBytes(16).toString("base64");
    c.header(
      "Content-Security-Policy",
      `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'`,
    );
    c.header("Referrer-Policy", "no-referrer");
    return c.html(playgroundHtml(nonce, { localDemo: isLocalDemoMode(env), adminUrl: resolveAdminUrl(env) }));
  });

  return app;
}
