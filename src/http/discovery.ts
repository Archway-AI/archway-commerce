// Engine discovery (GET /), database readiness (GET /ready), and development GraphQL explorer (GET /playground).
// Shopless deployment endpoints: never read or leak tenant rows, settings, or secrets.
import { randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Db } from "../db/client.ts";
import { API_VERSION } from "./api-version.ts";
import { escapeHtml } from "./html.ts";

export type DiscoveryPayload = {
  service: "archway-commerce";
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

/** Built-in GraphQL explorer is enabled outside production, or in production when explicitly opted in. */
export function isPlaygroundEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV !== "production" || env.ARCHWAY_ENABLE_PLAYGROUND === "1";
}

/** Public, zero-tenant discovery document for GET /. */
export function discoveryPayload(env: NodeJS.ProcessEnv = process.env): DiscoveryPayload {
  return {
    service: "archway-commerce",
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

/**
 * RFC 9110 Accept negotiation for GET /: returns true only when the client explicitly
 * accepts `text/html` with quality > 0 and at least as high as its JSON preference.
 */
export function prefersHtml(accept: string | undefined): boolean {
  if (!accept) return false;
  let htmlQ = -1;
  let htmlIdx = Number.POSITIVE_INFINITY;
  let jsonExactQ = -1;
  let jsonExactIdx = Number.POSITIVE_INFINITY;
  let jsonTypeQ = -1;
  let jsonTypeIdx = Number.POSITIVE_INFINITY;
  let anyQ = -1;
  let anyIdx = Number.POSITIVE_INFINITY;

  const parts = accept.split(",");
  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i]!.trim();
    if (!raw) continue;
    const segments = raw.split(";");
    const type = segments[0]!.trim().toLowerCase();
    if (!type) continue;
    let q = 1;
    let invalid = false;
    for (let j = 1; j < segments.length; j++) {
      const [k, v] = segments[j]!.split("=").map((s) => s.trim());
      if (k?.toLowerCase() === "q") {
        const parsed = Number(v);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          invalid = true;
          break;
        }
        q = parsed;
      }
    }
    if (invalid) continue;
    if (type === "text/html") {
      if (q > htmlQ) { htmlQ = q; htmlIdx = i; }
    } else if (type === "application/json") {
      if (q > jsonExactQ) { jsonExactQ = q; jsonExactIdx = i; }
    } else if (type === "application/*") {
      if (q > jsonTypeQ) { jsonTypeQ = q; jsonTypeIdx = i; }
    } else if (type === "*/*") {
      if (q > anyQ) { anyQ = q; anyIdx = i; }
    }
  }

  if (htmlQ <= 0) return false;
  const jsonQ = jsonExactQ >= 0 ? jsonExactQ : jsonTypeQ >= 0 ? jsonTypeQ : anyQ >= 0 ? anyQ : 0;
  const jsonIdx = jsonExactQ >= 0 ? jsonExactIdx : jsonTypeQ >= 0 ? jsonTypeIdx : anyIdx;
  if (htmlQ !== jsonQ) return htmlQ > jsonQ;
  return htmlIdx < jsonIdx;
}

function landingHtml(payload: DiscoveryPayload, nonce: string): string {
  const rows: [string, string, boolean][] = [
    ["Health", payload.endpoints.health, true],
    ["Readiness", payload.endpoints.ready, true],
    ["Storefront GraphQL", payload.endpoints.storefrontGraphql, false],
    ["Admin GraphQL", payload.endpoints.adminGraphql, false],
    ["Admin REST API", payload.endpoints.adminApi, false],
    ["UCP Business Profile", payload.endpoints.ucpProfile, true],
    ["Customer Accounts MCP", payload.endpoints.customerMcp, false],
  ];
  if (payload.endpoints.playground) {
    rows.push(["GraphQL Playground", payload.endpoints.playground, true]);
  }
  const list = rows.map(([label, path, link]) => {
    const safeLabel = escapeHtml(label);
    const safePath = escapeHtml(path);
    const value = link ? `<a href="${safePath}"><code>${safePath}</code></a>` : `<code>${safePath}</code>`;
    return `<tr><th>${safeLabel}</th><td>${value}</td></tr>`;
  }).join("");

  const playgroundCta = payload.endpoints.playground
    ? `<p class="cta"><a class="btn" href="${escapeHtml(payload.endpoints.playground)}">Open GraphQL Playground</a></p>`
    : "";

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
.badge{display:inline-block;padding:.15rem .5rem;border-radius:999px;background:var(--code);border:1px solid var(--line);font:600 .78rem/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}
table{width:100%;border-collapse:collapse;margin:1rem 0 0}
th,td{text-align:left;padding:.6rem .25rem;border-top:1px solid var(--line);vertical-align:baseline}
th{width:40%;font-weight:500;color:var(--muted)}
code{font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);padding:.15rem .4rem;border-radius:6px}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
.cta{margin:1.25rem 0 0}
.btn{display:inline-block;padding:.55rem .95rem;border-radius:8px;background:var(--accent);color:#fff;font-weight:600;font-size:.9rem}
.btn:hover{text-decoration:none;opacity:.92}
</style>
</head>
<body>
<main>
  <h1>Archway Commerce</h1>
  <p class="meta">Open-source commerce engine &middot; Shopify API <span class="badge">${escapeHtml(payload.apiVersion)}</span></p>
  <table><tbody>${list}</tbody></table>
  ${playgroundCta}
</main>
</body>
</html>`;
}

function playgroundHtml(nonce: string): string {
  const version = escapeHtml(API_VERSION);
  const storefrontEndpoint = `/api/${API_VERSION}/graphql.json`;
  const adminEndpoint = `/admin/api/${API_VERSION}/graphql.json`;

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
.grid{flex:1;display:grid;grid-template-columns:1fr 1fr;gap:1px;background:var(--line);min-height:0}
@media(max-width:900px){.grid{grid-template-columns:1fr}}
.pane{background:var(--panel);display:flex;flex-direction:column;min-height:0;padding:.9rem 1.1rem;gap:.75rem}
label{display:block;font-size:12px;font-weight:600;color:var(--muted);margin-bottom:.3rem}
input,textarea{width:100%;background:var(--input);color:var(--fg);border:1px solid var(--line);border-radius:8px;padding:.55rem .7rem;font:13px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}
textarea{resize:vertical}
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
.hint{color:var(--muted);font-size:12px}
</style>
</head>
<body>
<header>
  <div class="brand">
    <span>Archway Commerce Playground</span>
    <span class="pill">${version}</span>
    <a href="/">Discovery</a>
  </div>
  <div class="controls">
    <div class="seg" role="group" aria-label="GraphQL API">
      <button type="button" id="mode-storefront" aria-pressed="true">Storefront ${version}</button>
      <button type="button" id="mode-admin" aria-pressed="false">Admin ${version}</button>
    </div>
    <button type="button" id="run" class="run">Run (Ctrl/Cmd+Enter)</button>
  </div>
</header>
<div class="presets">
  <span>Starter queries:</span>
  <button type="button" class="preset" data-preset="shopProducts">Shop + Products</button>
  <button type="button" class="preset" data-preset="cartCreate">Cart Create</button>
  <button type="button" class="preset" data-preset="adminOrders">Admin Orders</button>
  <span class="hint" id="endpoint-label">POST ${escapeHtml(storefrontEndpoint)}</span>
</div>
<div class="grid">
  <section class="pane">
    <div>
      <label for="token" id="token-label">X-Shopify-Storefront-Access-Token</label>
      <input id="token" type="password" autocomplete="off" spellcheck="false" placeholder="Paste access token (kept in memory only)">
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
    <pre id="output">// Press Run or Ctrl/Cmd+Enter to execute a GraphQL operation.</pre>
  </section>
</div>
<script nonce="${nonce}">
(() => {
  const ENDPOINTS = {
    storefront: {
      url: ${JSON.stringify(storefrontEndpoint)},
      header: "X-Shopify-Storefront-Access-Token",
    },
    admin: {
      url: ${JSON.stringify(adminEndpoint)},
      header: "X-Shopify-Access-Token",
    },
  };

  const PRESETS = {
    shopProducts: {
      mode: "storefront",
      query: [
        "query ShopAndProducts {",
        "  shop {",
        "    name",
        "    primaryDomain { url }",
        "  }",
        "  products(first: 6) {",
        "    nodes {",
        "      id",
        "      handle",
        "      title",
        "      priceRange {",
        "        minVariantPrice { amount currencyCode }",
        "      }",
        "    }",
        "  }",
        "}",
      ].join("\\n"),
      variables: "{}",
    },
    cartCreate: {
      mode: "storefront",
      query: [
        "mutation CartCreate($lines: [CartLineInput!]) {",
        "  cartCreate(input: { lines: $lines }) {",
        "    cart {",
        "      id",
        "      checkoutUrl",
        "      totalQuantity",
        "    }",
        "    userErrors { field message }",
        "  }",
        "}",
      ].join("\\n"),
      variables: JSON.stringify({ lines: [] }, null, 2),
    },
    adminOrders: {
      mode: "admin",
      query: [
        "query AdminOrders {",
        "  orders(first: 10) {",
        "    nodes {",
        "      id",
        "      name",
        "      createdAt",
        "      displayFinancialStatus",
        "      totalPriceSet {",
        "        shopMoney { amount currencyCode }",
        "      }",
        "    }",
        "  }",
        "}",
      ].join("\\n"),
      variables: "{}",
    },
  };

  let mode = "storefront";
  const tokens = { storefront: "", admin: "" };

  const btnStorefront = document.getElementById("mode-storefront");
  const btnAdmin = document.getElementById("mode-admin");
  const btnRun = document.getElementById("run");
  const tokenInput = document.getElementById("token");
  const tokenLabel = document.getElementById("token-label");
  const endpointLabel = document.getElementById("endpoint-label");
  const queryEl = document.getElementById("query");
  const variablesEl = document.getElementById("variables");
  const headersEl = document.getElementById("headers");
  const statusEl = document.getElementById("status");
  const timingEl = document.getElementById("timing");
  const metaEl = document.getElementById("meta");
  const costEl = document.getElementById("cost");
  const outputEl = document.getElementById("output");

  function setMode(next) {
    tokens[mode] = tokenInput.value;
    mode = next;
    btnStorefront.setAttribute("aria-pressed", String(mode === "storefront"));
    btnAdmin.setAttribute("aria-pressed", String(mode === "admin"));
    tokenLabel.textContent = ENDPOINTS[mode].header;
    endpointLabel.textContent = "POST " + ENDPOINTS[mode].url;
    tokenInput.value = tokens[mode];
  }

  function applyPreset(name) {
    const preset = PRESETS[name];
    if (!preset) return;
    if (preset.mode !== mode) setMode(preset.mode);
    queryEl.value = preset.query;
    variablesEl.value = preset.variables;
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
    const rawHeaders = headersEl.value.trim();
    if (rawHeaders) {
      try {
        const parsed = JSON.parse(rawHeaders);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Headers must be a JSON object");
        }
        extraHeaders = parsed;
      } catch (err) {
        statusEl.textContent = "Invalid Headers JSON";
        statusEl.className = "pill err";
        outputEl.textContent = String(err);
        return;
      }
    }

    const reqHeaders = Object.assign({ "Content-Type": "application/json" }, extraHeaders);
    const token = tokenInput.value.trim();
    if (token) reqHeaders[ENDPOINTS[mode].header] = token;

    btnRun.disabled = true;
    statusEl.textContent = "Running...";
    statusEl.className = "pill";
    timingEl.textContent = "";
    metaEl.textContent = "";
    costEl.classList.remove("visible");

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

      const hasErrors = Boolean(parsed && Array.isArray(parsed.errors) && parsed.errors.length > 0);
      statusEl.textContent = "HTTP " + res.status;
      statusEl.className = res.ok && !hasErrors ? "pill ok" : "pill err";
      timingEl.textContent = elapsed + " ms";
      const reqId = res.headers.get("x-request-id");
      const apiVer = res.headers.get("x-shopify-api-version");
      metaEl.textContent = [apiVer ? "api=" + apiVer : "", reqId ? "req=" + reqId : ""].filter(Boolean).join(" ");
      renderCost(parsed);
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
  document.querySelectorAll("[data-preset]").forEach((btn) => {
    btn.addEventListener("click", () => applyPreset(btn.getAttribute("data-preset")));
  });
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      runQuery();
    }
  });

  applyPreset("shopProducts");
})();
</script>
</body>
</html>`;
}

export function discoveryRoutes(db: Db, env: NodeJS.ProcessEnv = process.env): Hono {
  const app = new Hono();

  app.get("/", (c) => {
    const payload = discoveryPayload(env);
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Vary", "Accept");
    if (prefersHtml(c.req.header("accept"))) {
      const nonce = randomBytes(16).toString("base64");
      c.header(
        "Content-Security-Policy",
        `default-src 'none'; style-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'`,
      );
      c.header("Referrer-Policy", "no-referrer");
      return c.html(landingHtml(payload, nonce));
    }
    return c.json(payload);
  });

  app.get("/ready", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    try {
      await db.execute(sql`select 1`);
      return c.json({ ok: true }, 200);
    } catch {
      return c.json({ ok: false }, 503);
    }
  });

  app.get("/playground", (c) => {
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
    if (!isPlaygroundEnabled(env)) {
      return c.json({ error: "not found" }, 404);
    }
    const nonce = randomBytes(16).toString("base64");
    c.header(
      "Content-Security-Policy",
      `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'`,
    );
    c.header("Referrer-Policy", "no-referrer");
    return c.html(playgroundHtml(nonce));
  });

  return app;
}
