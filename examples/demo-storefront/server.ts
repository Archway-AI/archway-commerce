// Zero-dependency live demo headless storefront talking Shopify 2026-10 Storefront GraphQL
// to a running Archway Commerce engine (default http://127.0.0.1:4318).
// Run: node examples/demo-storefront/server.ts
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";

const DEFAULT_API_URL = "http://127.0.0.1:4318";
const DEFAULT_ADMIN_URL = "http://127.0.0.1:3713";
const DEFAULT_COMMERCE_PORT = 4318;
const DEFAULT_ADMIN_PORT = 3713;
const DEFAULT_API_VERSION = "2026-10";
const DEFAULT_STOREFRONT_TOKEN = "prototype-not-a-secret";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4321;
const MAX_GRAPHQL_BODY_BYTES = 64 * 1024;
const MAX_UPSTREAM_GRAPHQL_BYTES = 2 * 1024 * 1024;
const MAX_UPSTREAM_MEDIA_BYTES = 10 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 15_000;

const SAFE_API_VERSION = /^\d{4}-\d{2}$/;
const MAX_DEMO_SEGMENT_LENGTH = 80;
const SAFE_DEMO_FOLDER = /^[a-z0-9_-]{1,80}$/;
const SAFE_DEMO_SLUG = /^[a-z0-9_-]+\.(?:svg|jpg|png|webp)$/;
const SAFE_MEDIA_ORG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_MEDIA_FILE = /^[a-zA-Z0-9_-]{1,120}\.(?:svg|jpg|jpeg|png|webp|avif|gif)$/;
const SAFE_CODESPACE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SAFE_DNS_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CODESPACES_FORWARDED_HOST = /^([a-z0-9-]+)-(\d+)\.([a-z0-9.-]+)$/;

export type BrowserOriginOptions = {
  apiUrl?: string;
  publicApiUrl?: string;
  adminUrl?: string;
  commercePort?: number | string;
  adminPort?: number | string;
  storefrontPort?: number | string;
  codespaces?: string;
  codespaceName?: string;
  codespacesDomain?: string;
  requestHeaders?: Record<string, string | string[] | undefined>;
};

export type ResolvedBrowserOrigins = {
  publicApiUrl: string;
  adminUrl: string;
  rewriteApiOrigins: string[];
};

export type DemoStorefrontOptions = {
  apiUrl?: string;
  publicApiUrl?: string;
  adminUrl?: string;
  commercePort?: number | string;
  adminPort?: number | string;
  storefrontPort?: number | string;
  codespaces?: string;
  codespaceName?: string;
  codespacesDomain?: string;
  storefrontToken?: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  maxBodyBytes?: number;
};

export type ResolvedStorefrontConfig = {
  apiUrl: string;
  publicApiUrl: string;
  adminUrl: string;
  rewriteApiOrigins: string[];
  commercePort: number;
  adminPort: number;
  storefrontPort: number;
  explicitPublicApiUrl?: string;
  explicitAdminUrl?: string;
  codespaces?: string;
  codespaceName?: string;
  codespacesDomain?: string;
  storefrontToken: string;
  isDefaultDemoToken: boolean;
  apiVersion: string;
  maxBodyBytes: number;
};

type ClientConfig = {
  apiVersion: string;
  apiOrigin: string;
  rewriteApiOrigins: string[];
  publicApiUrl: string;
  adminUrl: string;
  playgroundUrl: string;
  tokenDisplay: string;
  demoDiscountCode: string;
  demoGiftCardCode: string;
  demoBuyerEmail: string;
};

type ValidatedGraphqlBody = {
  query: string;
  variables?: Record<string, unknown>;
  operationName?: string;
};

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body exceeds maximum allowed size");
  }
}

class UpstreamTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Upstream response exceeds ${maxBytes} byte limit`);
  }
}

export function normalizeHttpUrl(raw: string | undefined, fallback: string): string {
  const candidate = raw?.trim() || fallback;
  const parsed = URL.parse(candidate);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) {
    throw new Error(`Invalid HTTP(S) URL: ${JSON.stringify(candidate)}`);
  }
  return parsed.href.replace(/\/+$/, "");
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1" || normalized === "[::1]";
}

function isLoopbackUrl(urlStr: string): boolean {
  const parsed = URL.parse(urlStr);
  return Boolean(parsed && isLoopbackHostname(parsed.hostname));
}

function parsePortNumber(raw: number | string | undefined): number | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 1 && raw <= 65_535 ? raw : null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isInteger(num) && num >= 1 && num <= 65_535 ? num : null;
}

function portFromLoopbackUrl(urlStr: string): number | null {
  const parsed = URL.parse(urlStr);
  if (!parsed || !isLoopbackHostname(parsed.hostname)) return null;
  if (parsed.port) return parsePortNumber(parsed.port);
  return parsed.protocol === "https:" ? 443 : 80;
}

function firstHeaderValue(headers: Record<string, string | string[] | undefined>, name: string): string {
  const target = name.toLowerCase();
  let raw = headers[target];
  if (raw === undefined) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === target) {
        raw = v;
        break;
      }
    }
  }
  const str = Array.isArray(raw) ? raw[0] : raw;
  if (typeof str !== "string") return "";
  return str.split(",", 1)[0]?.trim() ?? "";
}

function isTrustedCodespacesDomain(domain: string, configuredDomain: string | null): boolean {
  if (!SAFE_DNS_DOMAIN.test(domain)) return false;
  if (domain === "app.github.dev" || domain === "preview.app.github.dev") return true;
  if (domain.endsWith(".app.github.dev") || domain.endsWith(".preview.app.github.dev")) return true;
  if (configuredDomain && SAFE_DNS_DOMAIN.test(configuredDomain) && domain === configuredDomain) return true;
  return false;
}

/**
 * Resolves browser-facing `publicApiUrl` (checkout/playground links) and `adminUrl`.
 *
 * Precedence:
 * 1. Explicit non-loopback `publicApiUrl` / `adminUrl` always wins.
 * 2. GitHub Codespaces env (`CODESPACES=true`, `CODESPACE_NAME`, `GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN`).
 * 3. Per-request Codespaces forwarded host (`x-forwarded-host`/`host` matching `<name>-<storefrontPort>.<trusted-domain>` over HTTPS).
 * 4. Configured loopback / local default.
 */
export function resolveBrowserOrigins(options: BrowserOriginOptions = {}): ResolvedBrowserOrigins {
  const apiUrl = normalizeHttpUrl(options.apiUrl, DEFAULT_API_URL);
  const configuredPublicApiUrl = normalizeHttpUrl(options.publicApiUrl, apiUrl);
  const configuredAdminUrl = normalizeHttpUrl(options.adminUrl, DEFAULT_ADMIN_URL);

  const hasExplicitNonLoopbackPublicApi = Boolean(options.publicApiUrl?.trim()) && !isLoopbackUrl(configuredPublicApiUrl);
  const hasExplicitNonLoopbackAdmin = Boolean(options.adminUrl?.trim()) && !isLoopbackUrl(configuredAdminUrl);

  const commercePort = parsePortNumber(options.commercePort) ?? portFromLoopbackUrl(configuredPublicApiUrl) ?? DEFAULT_COMMERCE_PORT;
  const adminPort = parsePortNumber(options.adminPort) ?? portFromLoopbackUrl(configuredAdminUrl) ?? DEFAULT_ADMIN_PORT;
  const storefrontPort = parsePortNumber(options.storefrontPort) ?? DEFAULT_PORT;

  const configuredDomainRaw = options.codespacesDomain?.trim().toLowerCase() ?? "";
  const configuredDomain = SAFE_DNS_DOMAIN.test(configuredDomainRaw) ? configuredDomainRaw : null;

  let derived: { name: string; domain: string } | null = null;
  if (options.codespaces?.trim() === "true") {
    const name = options.codespaceName?.trim().toLowerCase() ?? "";
    if (SAFE_CODESPACE_NAME.test(name) && configuredDomain) {
      derived = { name, domain: configuredDomain };
    }
  }

  if (!derived && options.requestHeaders) {
    const proto = firstHeaderValue(options.requestHeaders, "x-forwarded-proto").toLowerCase();
    if (proto === "https") {
      const host = (firstHeaderValue(options.requestHeaders, "x-forwarded-host") || firstHeaderValue(options.requestHeaders, "host")).toLowerCase();
      const match = CODESPACES_FORWARDED_HOST.exec(host);
      if (match) {
        const [, prefix, hostPort, domain] = match;
        if (
          prefix
          && domain
          && SAFE_CODESPACE_NAME.test(prefix)
          && hostPort === String(storefrontPort)
          && isTrustedCodespacesDomain(domain, configuredDomain)
        ) {
          derived = { name: prefix, domain };
        }
      }
    }
  }

  let publicApiUrl = configuredPublicApiUrl;
  let adminUrl = configuredAdminUrl;
  if (derived) {
    if (!hasExplicitNonLoopbackPublicApi) {
      publicApiUrl = `https://${derived.name}-${commercePort}.${derived.domain}`;
    }
    if (!hasExplicitNonLoopbackAdmin) {
      adminUrl = `https://${derived.name}-${adminPort}.${derived.domain}`;
    }
  }

  const rewriteSet = new Set<string>([new URL(apiUrl).origin]);
  if (publicApiUrl !== configuredPublicApiUrl) {
    rewriteSet.add(new URL(configuredPublicApiUrl).origin);
    rewriteSet.add(`http://127.0.0.1:${commercePort}`);
    rewriteSet.add(`http://localhost:${commercePort}`);
  }

  return {
    publicApiUrl,
    adminUrl,
    rewriteApiOrigins: [...rewriteSet],
  };
}

export function resolveConfig(options: DemoStorefrontOptions = {}): ResolvedStorefrontConfig {
  const apiUrl = normalizeHttpUrl(options.apiUrl, DEFAULT_API_URL);
  const configuredPublicApiUrl = normalizeHttpUrl(options.publicApiUrl, apiUrl);
  const configuredAdminUrl = normalizeHttpUrl(options.adminUrl, DEFAULT_ADMIN_URL);
  const commercePort = parsePortNumber(options.commercePort) ?? portFromLoopbackUrl(configuredPublicApiUrl) ?? DEFAULT_COMMERCE_PORT;
  const adminPort = parsePortNumber(options.adminPort) ?? portFromLoopbackUrl(configuredAdminUrl) ?? DEFAULT_ADMIN_PORT;
  const storefrontPort = parsePortNumber(options.storefrontPort) ?? DEFAULT_PORT;
  const origins = resolveBrowserOrigins({
    apiUrl,
    publicApiUrl: options.publicApiUrl,
    adminUrl: options.adminUrl,
    commercePort,
    adminPort,
    storefrontPort,
    codespaces: options.codespaces,
    codespaceName: options.codespaceName,
    codespacesDomain: options.codespacesDomain,
  });
  const apiVersion = (options.apiVersion?.trim() || DEFAULT_API_VERSION);
  if (!SAFE_API_VERSION.test(apiVersion)) {
    throw new Error(`Invalid apiVersion: ${JSON.stringify(apiVersion)} (expected YYYY-MM)`);
  }
  const storefrontToken = options.storefrontToken?.trim() || DEFAULT_STOREFRONT_TOKEN;
  const maxBodyBytes = options.maxBodyBytes ?? MAX_GRAPHQL_BODY_BYTES;
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024) {
    throw new Error(`Invalid maxBodyBytes: ${String(maxBodyBytes)}`);
  }
  return {
    apiUrl,
    publicApiUrl: origins.publicApiUrl,
    adminUrl: origins.adminUrl,
    rewriteApiOrigins: origins.rewriteApiOrigins,
    commercePort,
    adminPort,
    storefrontPort,
    explicitPublicApiUrl: options.publicApiUrl,
    explicitAdminUrl: options.adminUrl,
    codespaces: options.codespaces,
    codespaceName: options.codespaceName,
    codespacesDomain: options.codespacesDomain,
    storefrontToken,
    isDefaultDemoToken: storefrontToken === DEFAULT_STOREFRONT_TOKEN,
    apiVersion,
    maxBodyBytes,
  };
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

/**
 * Validates and normalizes an incoming `/media/...` request path before proxying to the engine.
 * Rejects traversal sequences (`..`), encoded separators (`%2e`, `%2f`, `%5c`), backslashes, and unexpected segments.
 */
export function validateMediaProxyPath(rawPathname: string): string | null {
  if (!rawPathname.startsWith("/media/")) return null;
  if (rawPathname.includes("\\") || rawPathname.includes("\0")) return null;
  if (/%2e|%2f|%5c|%00|\.\./i.test(rawPathname)) return null;

  const segments = rawPathname.slice("/media/".length).split("/");
  if (segments.length === 3 && segments[0] === "demo") {
    const [, folder, slug] = segments;
    if (
      folder &&
      slug &&
      folder.length <= MAX_DEMO_SEGMENT_LENGTH &&
      slug.length <= MAX_DEMO_SEGMENT_LENGTH &&
      SAFE_DEMO_FOLDER.test(folder) &&
      SAFE_DEMO_SLUG.test(slug)
    ) {
      return `/media/demo/${folder}/${slug}`;
    }
    return null;
  }
  if (segments.length === 2) {
    const [orgId, filename] = segments;
    if (orgId && filename && SAFE_MEDIA_ORG.test(orgId) && SAFE_MEDIA_FILE.test(filename)) {
      return `/media/${orgId}/${filename}`;
    }
    return null;
  }
  return null;
}

function validateGraphqlPayload(parsed: unknown): { ok: true; value: ValidatedGraphqlBody } | { ok: false; error: string } {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.query !== "string" || !record.query.trim()) {
    return { ok: false, error: "Field 'query' must be a non-empty string" };
  }
  const out: ValidatedGraphqlBody = { query: record.query };
  if (record.variables !== undefined && record.variables !== null) {
    if (typeof record.variables !== "object" || Array.isArray(record.variables)) {
      return { ok: false, error: "Field 'variables' must be a JSON object" };
    }
    out.variables = record.variables as Record<string, unknown>;
  }
  if (record.operationName !== undefined && record.operationName !== null) {
    if (typeof record.operationName !== "string") {
      return { ok: false, error: "Field 'operationName' must be a string" };
    }
    out.operationName = record.operationName;
  }
  return { ok: true, value: out };
}

async function readBoundedBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new BodyTooLargeError();
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new BodyTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new UpstreamTooLargeError(maxBytes);
  }
  const body = response.body;
  if (!body) {
    return Buffer.alloc(0);
  }
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      total += buf.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new UpstreamTooLargeError(maxBytes);
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total);
  } catch (err) {
    if (!(err instanceof UpstreamTooLargeError)) {
      await reader.cancel().catch(() => {});
    }
    throw err;
  } finally {
    reader.releaseLock();
  }
}

function sendJson(res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'",
    ...extraHeaders,
  });
  res.end(body);
}

function renderStorefrontHtml(config: ResolvedStorefrontConfig, nonce: string): string {
  const playgroundUrl = `${config.publicApiUrl}/playground`;
  const adminOrdersUrl = `${config.adminUrl}/orders`;
  const clientConfig: ClientConfig = {
    apiVersion: config.apiVersion,
    apiOrigin: new URL(config.apiUrl).origin,
    rewriteApiOrigins: config.rewriteApiOrigins,
    publicApiUrl: config.publicApiUrl,
    adminUrl: config.adminUrl,
    playgroundUrl,
    tokenDisplay: config.isDefaultDemoToken ? DEFAULT_STOREFRONT_TOKEN : "$ARCHWAY_STOREFRONT_TOKEN",
    demoDiscountCode: "WELCOME10",
    demoGiftCardCode: "DEMO-GIFT-CARD-2026",
    demoBuyerEmail: "demo@example.com",
  };

  const safeAdminUrl = escapeHtml(config.adminUrl);
  const safeAdminOrdersUrl = escapeHtml(adminOrdersUrl);
  const safePlaygroundUrl = escapeHtml(playgroundUrl);
  const safeApiVersion = escapeHtml(config.apiVersion);
  const safePublicApiUrl = escapeHtml(config.publicApiUrl);

  return `<!doctype html>
<html lang="en" data-ds-surface="app">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>Archway Commerce — Live Storefront Demo</title>
<style nonce="${nonce}">
:root {
  color-scheme: light;
  --bg: #F8F7F5;
  --rail: #F3F2EF;
  --card: #FFFFFF;
  --skeleton: #F0F0ED;
  --hover: #ECEAE4;
  --line: #E5E3DD;
  --line-strong: #D4D0C8;
  --ink: #1C1917;
  --muted: #57534E;
  --dim: #78716C;
  --accent: #0F766E;
  --accent-hover: #115E59;
  --accent-soft: #EDF7F6;
  --accent-line: #B8DFDB;
  --danger: #B91C1C;
  --danger-soft: #FEF2F2;
  --danger-line: #FECACA;
  --warn: #B45309;
  --warn-soft: #FFFBEB;
  --warn-line: #FDE68A;
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 14px;
  --shadow-sm: 0 1px 2px rgba(28, 25, 23, 0.04);
  --shadow-md: 0 10px 30px rgba(28, 25, 23, 0.08);
  --shadow-drawer: -12px 0 40px rgba(28, 25, 23, 0.14);
  --font-sans: "Instrument Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --font-mono: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
}

*, *::before, *::after { box-sizing: border-box; }
html { font-size: 100%; -webkit-font-smoothing: antialiased; }
body {
  margin: 0;
  background: var(--bg);
  color: var(--ink);
  font: 14px/1.5 var(--font-sans);
  min-height: 100vh;
  overflow-x: clip;
}
body.inspector-open { padding-bottom: min(44vh, 420px); }
button, input, select { font: inherit; color: inherit; }
a { color: inherit; }
:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
.tabular { font-family: var(--font-sans); font-variant-numeric: tabular-nums; }
.mono { font-family: var(--font-mono); }
.hidden { display: none !important; }

.topbar {
  position: sticky;
  top: 0;
  z-index: 30;
  background: rgba(248, 247, 245, 0.92);
  backdrop-filter: blur(10px);
  border-bottom: 1px solid var(--line);
}
.topbar-inner {
  max-width: 1280px;
  margin: 0 auto;
  padding: 12px 24px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.brand {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.brand-mark {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  background: var(--ink);
  color: #FAFAF9;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.brand-text {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.brand-name {
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.02em;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  background: var(--accent-soft);
  border: 1px solid var(--accent-line);
  color: var(--accent);
  white-space: nowrap;
}
.status-pill.err {
  background: var(--danger-soft);
  border-color: var(--danger-line);
  color: var(--danger);
}
.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: currentColor;
}
.nav-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.nav-link, .btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 34px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--line-strong);
  background: var(--card);
  color: var(--ink);
  font-size: 13px;
  font-weight: 500;
  text-decoration: none;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, border-color 120ms ease, transform 120ms ease;
}
.nav-link:hover, .btn:hover { background: var(--hover); border-color: #C3BEB4; }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn-ink {
  background: var(--ink);
  border-color: var(--ink);
  color: #FAFAF9;
}
.btn-ink:hover { background: #2D2926; border-color: #2D2926; }
.btn-accent {
  background: var(--accent);
  border-color: var(--accent);
  color: #FFFFFF;
}
.btn-accent:hover { background: var(--accent-hover); border-color: var(--accent-hover); }
.btn-ghost {
  background: transparent;
  border-color: transparent;
  color: var(--muted);
}
.btn-ghost:hover { background: var(--hover); color: var(--ink); }
.btn-sm { height: 28px; padding: 0 9px; font-size: 12px; border-radius: 6px; }
.count-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--rail);
  border: 1px solid var(--line);
  color: var(--ink);
  font-size: 11px;
  font-weight: 600;
}
.btn-ink .count-badge {
  background: rgba(250, 250, 249, 0.16);
  border-color: rgba(250, 250, 249, 0.24);
  color: #FAFAF9;
}

.page {
  max-width: 1280px;
  margin: 0 auto;
  padding: 28px 24px 72px;
}
.hero {
  display: grid;
  grid-template-columns: minmax(0, 1.45fr) minmax(280px, 0.95fr);
  gap: 20px;
  align-items: stretch;
  margin-bottom: 26px;
}
.hero-copy {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  padding: 24px 26px;
  box-shadow: var(--shadow-sm);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 14px;
}
.kicker {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--accent);
}
.hero h1 {
  margin: 0;
  font-size: clamp(22px, 2.5vw, 30px);
  line-height: 1.18;
  font-weight: 600;
  letter-spacing: -0.025em;
}
.hero p {
  margin: 0;
  color: var(--muted);
  font-size: 14px;
  max-width: 60ch;
}
.hero-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  padding-top: 4px;
}
.meta-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--rail);
  border: 1px solid var(--line);
  font-size: 12px;
  color: var(--muted);
}
.meta-chip code {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--ink);
}
.hero-demo {
  background: var(--rail);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  padding: 22px 24px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 14px;
}
.hero-demo-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.015em;
}
.hero-demo-copy {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--muted);
}
.hero-demo-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
.hero-demo-steps {
  margin: 0;
  padding-left: 18px;
  color: var(--muted);
  font-size: 12.5px;
  display: grid;
  gap: 4px;
}
.hero-demo-steps code {
  font-family: var(--font-mono);
  font-size: 11.5px;
  color: var(--ink);
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 4px;
  padding: 1px 5px;
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 18px;
}
.toolbar-left {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  flex: 1;
  min-width: 0;
}
.search-input {
  width: min(300px, 100%);
  height: 36px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--line-strong);
  background: var(--card);
  font-size: 13.5px;
}
.search-input::placeholder { color: var(--dim); }
.filter-chips {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.chip {
  height: 30px;
  padding: 0 11px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--card);
  color: var(--muted);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.chip:hover { background: var(--hover); color: var(--ink); }
.chip[aria-pressed="true"] {
  background: var(--ink);
  border-color: var(--ink);
  color: #FAFAF9;
}
.catalog-summary {
  font-size: 12.5px;
  color: var(--dim);
  white-space: nowrap;
}

.alert {
  background: var(--card);
  border: 1px solid var(--danger-line);
  border-left: 3px solid var(--danger);
  border-radius: var(--radius-md);
  padding: 16px 18px;
  margin-bottom: 20px;
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.alert h2 { margin: 0 0 4px; font-size: 15px; font-weight: 600; color: var(--danger); }
.alert p { margin: 0; color: var(--muted); font-size: 13px; }
.alert pre {
  margin: 10px 0 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: var(--rail);
  border: 1px solid var(--line);
  font: 12px/1.4 var(--font-mono);
  overflow-x: auto;
}

.grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 272px), 1fr));
  gap: 20px;
}
.card {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  overflow: hidden;
  display: flex;
  flex-direction: column;
  box-shadow: var(--shadow-sm);
  transition: border-color 140ms ease, box-shadow 140ms ease;
}
.card:hover {
  border-color: var(--line-strong);
  box-shadow: 0 6px 20px rgba(28, 25, 23, 0.06);
}
.card-media {
  position: relative;
  aspect-ratio: 1 / 1;
  background: var(--skeleton);
  overflow: hidden;
  border-bottom: 1px solid var(--line);
}
.card-media img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  transition: transform 240ms ease;
}
.card:hover .card-media img { transform: scale(1.025); }
.card-badge-row {
  position: absolute;
  top: 10px;
  left: 10px;
  right: 10px;
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 6px;
  pointer-events: none;
}
.card-badge {
  padding: 3px 8px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.92);
  border: 1px solid var(--line);
  color: var(--muted);
  font-size: 11px;
  font-weight: 500;
  max-width: 72%;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.card-badge.sale {
  background: var(--accent);
  border-color: var(--accent);
  color: #FFFFFF;
}
.card-body {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  flex: 1;
}
.card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
}
.card-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  letter-spacing: -0.015em;
  line-height: 1.3;
}
.card-price-wrap {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  flex-shrink: 0;
}
.card-price {
  font-size: 14.5px;
  font-weight: 600;
  color: var(--ink);
  white-space: nowrap;
}
.card-compare {
  font-size: 12px;
  color: var(--dim);
  text-decoration: line-through;
  white-space: nowrap;
}
.card-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--muted);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.variant-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-top: 4px;
}
.variant-label {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--dim);
}
.variant-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.variant-pill {
  padding: 4px 9px;
  border-radius: 6px;
  border: 1px solid var(--line-strong);
  background: var(--bg);
  color: var(--ink);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.variant-pill:hover { background: var(--hover); }
.variant-pill[aria-pressed="true"] {
  background: var(--ink);
  border-color: var(--ink);
  color: #FAFAF9;
}
.variant-pill.unavailable {
  opacity: 0.5;
  text-decoration: line-through;
}
.variant-select {
  width: 100%;
  height: 32px;
  padding: 0 8px;
  border-radius: 6px;
  border: 1px solid var(--line-strong);
  background: var(--bg);
  font-size: 12.5px;
}
.card-cta {
  width: 100%;
  height: 36px;
  margin-top: auto;
  padding-top: 0;
}
.card-cta.added {
  background: var(--accent);
  border-color: var(--accent);
  color: #FFFFFF;
}
.skeleton-card {
  border: 1px solid var(--line);
  border-radius: var(--radius-lg);
  background: var(--card);
  overflow: hidden;
}
.skeleton-box {
  background: var(--skeleton);
  aspect-ratio: 1 / 1;
}
.skeleton-lines {
  padding: 16px;
  display: grid;
  gap: 10px;
}
.skeleton-line {
  height: 14px;
  border-radius: 6px;
  background: var(--skeleton);
}
.skeleton-line.short { width: 55%; }
.empty-state {
  grid-column: 1 / -1;
  background: var(--card);
  border: 1px dashed var(--line-strong);
  border-radius: var(--radius-lg);
  padding: 36px 24px;
  text-align: center;
  color: var(--muted);
}

.drawer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 50;
  background: rgba(28, 25, 23, 0.36);
  opacity: 0;
  pointer-events: none;
  transition: opacity 160ms ease;
}
.drawer-backdrop.open {
  opacity: 1;
  pointer-events: auto;
}
.cart-drawer {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 60;
  width: min(448px, 100vw);
  background: var(--card);
  border-left: 1px solid var(--line);
  box-shadow: var(--shadow-drawer);
  display: flex;
  flex-direction: column;
  transform: translateX(100%);
  visibility: hidden;
  transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1), visibility 0s linear 200ms;
}
.cart-drawer.open {
  transform: translateX(0);
  visibility: visible;
  transition: transform 200ms cubic-bezier(0.22, 1, 0.36, 1), visibility 0s linear 0s;
}
.drawer-head {
  padding: 16px 20px;
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.drawer-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
}
.drawer-head h2 {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.02em;
}
.drawer-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 16px 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.demo-bar {
  background: var(--accent-soft);
  border: 1px solid var(--accent-line);
  border-radius: var(--radius-md);
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.demo-bar-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.demo-bar strong {
  font-size: 13px;
  color: var(--accent-hover);
}
.demo-bar p {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
  line-height: 1.45;
}
.demo-bar-status {
  font-size: 12px;
  color: var(--accent-hover);
  font-weight: 500;
}
.demo-bar-status.warn { color: var(--warn); }
.drawer-error {
  background: var(--danger-soft);
  border: 1px solid var(--danger-line);
  border-radius: 8px;
  padding: 10px 12px;
  color: var(--danger);
  font-size: 12.5px;
}
.cart-lines {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.cart-empty {
  padding: 28px 16px;
  text-align: center;
  border: 1px dashed var(--line-strong);
  border-radius: var(--radius-md);
  color: var(--muted);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
.cart-line {
  display: grid;
  grid-template-columns: 58px minmax(0, 1fr);
  gap: 12px;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--line);
}
.cart-line:last-child { border-bottom: 0; padding-bottom: 0; }
.cart-thumb {
  width: 58px;
  height: 58px;
  border-radius: 8px;
  background: var(--skeleton);
  border: 1px solid var(--line);
  overflow: hidden;
}
.cart-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.cart-line-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.cart-line-top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
}
.cart-line-title {
  font-size: 13.5px;
  font-weight: 600;
  line-height: 1.3;
}
.cart-line-variant {
  font-size: 12px;
  color: var(--muted);
}
.cart-line-price {
  font-size: 13.5px;
  font-weight: 600;
  white-space: nowrap;
}
.cart-line-controls {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 4px;
}
.qty-stepper {
  display: inline-flex;
  align-items: center;
  border: 1px solid var(--line-strong);
  border-radius: 6px;
  background: var(--bg);
  overflow: hidden;
}
.qty-stepper button {
  width: 26px;
  height: 26px;
  border: 0;
  background: transparent;
  cursor: pointer;
  font-weight: 600;
}
.qty-stepper button:hover { background: var(--hover); }
.qty-stepper span {
  min-width: 26px;
  text-align: center;
  font-size: 12.5px;
  font-weight: 600;
}
.code-section {
  border-top: 1px solid var(--line);
  padding-top: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.code-row {
  display: flex;
  gap: 6px;
}
.code-row input {
  flex: 1;
  min-width: 0;
  height: 34px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--line-strong);
  background: var(--bg);
  font-size: 12.5px;
}
.applied-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.applied-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 8px;
  border-radius: 999px;
  background: var(--rail);
  border: 1px solid var(--line-strong);
  font-size: 11.5px;
}
.applied-pill.ok {
  background: var(--accent-soft);
  border-color: var(--accent-line);
  color: var(--accent-hover);
}
.applied-pill.warn {
  background: var(--warn-soft);
  border-color: var(--warn-line);
  color: var(--warn);
}
.applied-pill button {
  border: 0;
  background: transparent;
  cursor: pointer;
  padding: 0 2px;
  font-weight: 700;
  color: inherit;
}
.drawer-foot {
  border-top: 1px solid var(--line);
  padding: 16px 20px 18px;
  background: var(--bg);
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.summary-rows {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 13px;
}
.summary-row {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 12px;
  color: var(--muted);
}
.summary-row.savings { color: var(--accent-hover); }
.summary-row.total {
  padding-top: 8px;
  margin-top: 2px;
  border-top: 1px solid var(--line-strong);
  color: var(--ink);
  font-size: 16px;
  font-weight: 600;
}
.summary-row.total.zero-due .total-val { color: var(--accent); }
.checkout-btn {
  width: 100%;
  height: 40px;
  font-size: 14px;
  font-weight: 600;
}
.drawer-foot-links {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  font-size: 12px;
  color: var(--muted);
}
.drawer-foot-links a { text-decoration: underline; text-underline-offset: 2px; }

.wire-panel {
  position: fixed;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 45;
  height: min(44vh, 420px);
  background: var(--card);
  border-top: 1px solid var(--line-strong);
  box-shadow: 0 -10px 30px rgba(28, 25, 23, 0.1);
  display: flex;
  flex-direction: column;
  transform: translateY(100%);
  visibility: hidden;
  transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1), visibility 0s linear 180ms;
}
.wire-panel.open {
  transform: translateY(0);
  visibility: visible;
  transition: transform 180ms cubic-bezier(0.22, 1, 0.36, 1), visibility 0s linear 0s;
}
.wire-head {
  padding: 8px 16px;
  background: var(--rail);
  border-bottom: 1px solid var(--line);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}
.wire-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  font-weight: 600;
}
.wire-endpoint {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--muted);
  background: var(--card);
  border: 1px solid var(--line);
  padding: 2px 7px;
  border-radius: 5px;
}
.wire-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}
.wire-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 230px minmax(0, 1fr);
}
.wire-list {
  border-right: 1px solid var(--line);
  overflow-y: auto;
  background: var(--bg);
  padding: 6px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.wire-item {
  width: 100%;
  text-align: left;
  border: 1px solid transparent;
  border-radius: 7px;
  background: transparent;
  padding: 7px 9px;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 3px;
}
.wire-item:hover { background: var(--hover); }
.wire-item[aria-selected="true"] {
  background: var(--card);
  border-color: var(--line-strong);
  box-shadow: var(--shadow-sm);
}
.wire-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.wire-op {
  font-family: var(--font-mono);
  font-size: 11.5px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wire-status {
  font-family: var(--font-mono);
  font-size: 10.5px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  flex-shrink: 0;
}
.wire-status.err {
  background: var(--danger-soft);
  color: var(--danger);
}
.wire-item-meta {
  font-size: 11px;
  color: var(--dim);
  display: flex;
  justify-content: space-between;
  gap: 6px;
}
.wire-detail {
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.wire-meta-bar {
  padding: 6px 14px;
  border-bottom: 1px solid var(--line);
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--muted);
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}
.wire-panes {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 1px;
  background: var(--line);
}
.wire-pane {
  background: var(--card);
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.wire-pane-label {
  padding: 5px 12px;
  background: var(--bg);
  border-bottom: 1px solid var(--line);
  font-size: 11px;
  font-weight: 600;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.wire-pane pre {
  margin: 0;
  padding: 10px 12px;
  flex: 1;
  overflow: auto;
  font: 11.5px/1.48 var(--font-mono);
  color: var(--ink);
  white-space: pre-wrap;
  word-break: break-word;
}

.toast {
  position: fixed;
  left: 50%;
  bottom: 22px;
  z-index: 70;
  transform: translate(-50%, 16px);
  opacity: 0;
  pointer-events: none;
  background: var(--ink);
  color: #FAFAF9;
  padding: 9px 14px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 500;
  box-shadow: var(--shadow-md);
  transition: opacity 150ms ease, transform 150ms ease;
}
.toast.show { opacity: 1; transform: translate(-50%, 0); }

@media (max-width: 900px) {
  .hero { grid-template-columns: 1fr; }
  .wire-body { grid-template-columns: 1fr; grid-template-rows: auto 1fr; }
  .wire-list {
    border-right: 0;
    border-bottom: 1px solid var(--line);
    flex-direction: row;
    overflow-x: auto;
    overflow-y: hidden;
  }
  .wire-item { width: auto; min-width: 160px; flex-shrink: 0; }
  .wire-panes { grid-template-columns: 1fr; overflow-y: auto; }
}
@media (max-width: 600px) {
  .topbar-inner { padding: 10px 14px; }
  .page { padding: 18px 14px 64px; }
  .hero-copy, .hero-demo { padding: 18px; }
  .nav-link, .btn { padding: 0 10px; font-size: 12.5px; }
}
</style>
</head>
<body>
<header class="topbar">
  <div class="topbar-inner">
    <div class="brand">
      <span class="brand-mark" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
          <path d="M4 20V11a8 8 0 1 1 16 0v9" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>
          <path d="M9 20v-7a3 3 0 1 1 6 0v7" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>
        </svg>
      </span>
      <div class="brand-text">
        <span id="shop-name" class="brand-name">Archway Demo Storefront</span>
        <span id="engine-status" class="status-pill"><span class="status-dot"></span><span>Shopify ${safeApiVersion} Live</span></span>
      </div>
    </div>
    <nav class="nav-actions" aria-label="Storefront tools">
      <a class="nav-link" href="${safeAdminUrl}" target="_blank" rel="noopener noreferrer">Merchant Admin &#8599;</a>
      <a class="nav-link" href="${safePlaygroundUrl}" target="_blank" rel="noopener noreferrer">GraphQL Playground &#8599;</a>
      <button type="button" id="wire-toggle" class="btn" aria-expanded="false" aria-controls="wire-panel">
        <span>GraphQL Wire</span>
        <span id="wire-count" class="count-badge tabular">0</span>
      </button>
      <button type="button" id="cart-trigger" class="btn btn-ink" aria-expanded="false" aria-controls="cart-drawer">
        <span>Cart</span>
        <span id="cart-count" class="count-badge tabular">0</span>
        <span id="cart-trigger-total" class="tabular hidden"></span>
      </button>
    </nav>
  </div>
</header>

<main class="page">
  <section class="hero" aria-label="Demo storefront overview">
    <div class="hero-copy">
      <span class="kicker">Archway Commerce &middot; Zero-Dependency Headless Storefront</span>
      <h1>Live Shopify ${safeApiVersion} Storefront GraphQL in 30 seconds.</h1>
      <p>Every product, variant, discount, gift card, and hosted checkout link below executes live against your local Archway Commerce engine at <span class="mono">${safePublicApiUrl}</span> with zero <span class="mono">pnpm install</span>.</p>
      <div class="hero-meta">
        <span class="meta-chip">API <code>/api/${safeApiVersion}/graphql.json</code></span>
        <span class="meta-chip">Pricing <code>Rust / Wasm</code></span>
        <span class="meta-chip">Storage <code>PostgreSQL 18 RLS</code></span>
      </div>
    </div>
    <aside class="hero-demo" aria-label="30 second walkthrough">
      <div>
        <h2 class="hero-demo-title">Try a real $0 order without Stripe keys</h2>
        <p class="hero-demo-copy">Seeded demo promo + gift card let you complete Hosted Checkout end-to-end and inspect the order in Merchant Admin.</p>
      </div>
      <ol class="hero-demo-steps">
        <li>Add any product or run one-click demo cart.</li>
        <li>Apply <code>WELCOME10</code> + <code>DEMO-GIFT-CARD-2026</code> in Cart.</li>
        <li>Open Hosted Checkout, confirm, then check <a href="${safeAdminOrdersUrl}" target="_blank" rel="noopener noreferrer">Merchant Admin</a>.</li>
      </ol>
      <div class="hero-demo-actions">
        <button type="button" id="hero-demo-checkout" class="btn btn-accent">Try $0 demo checkout</button>
        <button type="button" id="hero-open-wire" class="btn">Watch GraphQL wire</button>
      </div>
    </aside>
  </section>

  <div id="catalog-error" class="alert hidden" role="alert"></div>

  <div class="toolbar">
    <div class="toolbar-left">
      <input id="catalog-search" class="search-input" type="search" autocomplete="off" placeholder="Search products, vendor, or type..." aria-label="Search catalog">
      <div id="type-filters" class="filter-chips" role="group" aria-label="Filter by product type"></div>
    </div>
    <span id="catalog-summary" class="catalog-summary tabular">Loading live catalog...</span>
  </div>

  <section id="product-grid" class="grid" aria-label="Products"></section>
</main>

<div id="drawer-backdrop" class="drawer-backdrop" aria-hidden="true"></div>
<aside id="cart-drawer" class="cart-drawer" role="dialog" aria-modal="true" aria-labelledby="cart-drawer-title" aria-hidden="true" inert>
  <div class="drawer-head">
    <div class="drawer-title-wrap">
      <h2 id="cart-drawer-title">Cart</h2>
      <span id="drawer-count" class="count-badge tabular">0</span>
    </div>
    <button type="button" id="cart-close" class="btn btn-sm btn-ghost" aria-label="Close cart">Close &#10005;</button>
  </div>
  <div class="drawer-scroll">
    <div class="demo-bar">
      <div class="demo-bar-head">
        <strong>One-click $0 demo checkout</strong>
        <button type="button" id="apply-demo-checkout" class="btn btn-sm btn-accent">Apply $0 demo</button>
      </div>
      <p>Runs real Storefront GraphQL mutations to apply <span class="mono">WELCOME10</span> (10% off), <span class="mono">DEMO-GIFT-CARD-2026</span> (100.00 balance), and demo buyer details.</p>
      <div id="demo-bar-status" class="demo-bar-status hidden" aria-live="polite"></div>
    </div>

    <div id="drawer-error" class="drawer-error hidden" role="alert"></div>
    <div id="cart-lines" class="cart-lines"></div>

    <div class="code-section">
      <form id="discount-form" class="code-row">
        <input id="discount-input" type="text" autocomplete="off" spellcheck="false" placeholder="Discount code (e.g. WELCOME10)" aria-label="Discount code">
        <button type="submit" class="btn btn-sm">Apply</button>
      </form>
      <div id="discount-pills" class="applied-pills"></div>

      <form id="giftcard-form" class="code-row">
        <input id="giftcard-input" type="text" autocomplete="off" spellcheck="false" placeholder="Gift card (e.g. DEMO-GIFT-CARD-2026)" aria-label="Gift card code">
        <button type="submit" class="btn btn-sm">Apply</button>
      </form>
      <div id="giftcard-pills" class="applied-pills"></div>
    </div>
  </div>
  <div class="drawer-foot">
    <div id="cart-summary" class="summary-rows"></div>
    <a id="checkout-link" class="btn btn-accent checkout-btn hidden" href="#" target="_blank" rel="noopener noreferrer">Open Hosted Checkout &#8599;</a>
    <button type="button" id="checkout-disabled" class="btn checkout-btn" disabled>Add an item to checkout</button>
    <div class="drawer-foot-links">
      <button type="button" id="drawer-open-wire" class="btn btn-sm btn-ghost">Inspect last GraphQL call</button>
      <a href="${safeAdminOrdersUrl}" target="_blank" rel="noopener noreferrer">Merchant Admin Orders &#8599;</a>
    </div>
  </div>
</aside>

<section id="wire-panel" class="wire-panel" aria-label="Shopify 2026-10 GraphQL Wire Inspector" aria-hidden="true" inert>
  <div class="wire-head">
    <div class="wire-title">
      <span>Shopify ${safeApiVersion} Wire Inspector</span>
      <span class="wire-endpoint">POST /api/${safeApiVersion}/graphql.json</span>
    </div>
    <div class="wire-actions">
      <button type="button" id="wire-copy-curl" class="btn btn-sm">Copy curl</button>
      <button type="button" id="wire-copy-json" class="btn btn-sm">Copy response</button>
      <button type="button" id="wire-clear" class="btn btn-sm btn-ghost">Clear</button>
      <button type="button" id="wire-close" class="btn btn-sm btn-ghost" aria-label="Close Wire Inspector">Close &#10005;</button>
    </div>
  </div>
  <div class="wire-body">
    <div id="wire-list" class="wire-list" role="listbox" aria-label="GraphQL operations"></div>
    <div class="wire-detail">
      <div id="wire-meta" class="wire-meta-bar">Execute any storefront action to inspect live Shopify ${safeApiVersion} GraphQL frames.</div>
      <div class="wire-panes">
        <div class="wire-pane">
          <div class="wire-pane-label">Request (Query &amp; Variables)</div>
          <pre id="wire-request">// Waiting for first GraphQL operation...</pre>
        </div>
        <div class="wire-pane">
          <div class="wire-pane-label">Response (JSON)</div>
          <pre id="wire-response">// Response payload appears here.</pre>
        </div>
      </div>
    </div>
  </div>
</section>

<div id="toast" class="toast" role="status" aria-live="polite"></div>

<script nonce="${nonce}">
(() => {
  const CONFIG = ${safeJsonForScript(clientConfig)};
  const CART_STORAGE_KEY = "archway_demo_storefront_cart_id:" + CONFIG.publicApiUrl;
  const MAX_WIRE_ENTRIES = 24;
  const MAX_DEMO_VARIANT_PRICE = 85;

  const CATALOG_QUERY = [
    "query StorefrontCatalog($first: Int!) {",
    "  shop {",
    "    name",
    "    description",
    "    paymentSettings { countryCode currencyCode }",
    "  }",
    "  products(first: $first) {",
    "    nodes {",
    "      id",
    "      handle",
    "      title",
    "      description(truncateAt: 140)",
    "      vendor",
    "      productType",
    "      availableForSale",
    "      featuredImage { url altText width height }",
    "      priceRange {",
    "        minVariantPrice { amount currencyCode }",
    "        maxVariantPrice { amount currencyCode }",
    "      }",
    "      variants(first: 12) {",
    "        nodes {",
    "          id",
    "          title",
    "          availableForSale",
    "          price { amount currencyCode }",
    "          compareAtPrice { amount currencyCode }",
    "          image { url altText width height }",
    "        }",
    "      }",
    "    }",
    "  }",
    "}",
  ].join("\\n");

  const CART_FIELDS = [
    "      id",
    "      checkoutUrl",
    "      totalQuantity",
    "      cost {",
    "        subtotalAmount { amount currencyCode }",
    "        totalAmount { amount currencyCode }",
    "        checkoutChargeAmount { amount currencyCode }",
    "      }",
    "      discountCodes { code applicable }",
    "      discountApplications {",
    "        totalAllocatedAmount { amount currencyCode }",
    "        ... on CartCodeDiscountApplication { code }",
    "        ... on CartAutomaticDiscountApplication { title }",
    "      }",
    "      appliedGiftCards {",
    "        id",
    "        lastCharacters",
    "        amountUsed { amount currencyCode }",
    "        balance { amount currencyCode }",
    "      }",
    "      buyerIdentity { email countryCode }",
    "      lines(first: 50) {",
    "        nodes {",
    "          id",
    "          quantity",
    "          cost {",
    "            amountPerQuantity { amount currencyCode }",
    "            subtotalAmount { amount currencyCode }",
    "            totalAmount { amount currencyCode }",
    "          }",
    "          merchandise {",
    "            ... on ProductVariant {",
    "              id",
    "              title",
    "              price { amount currencyCode }",
    "              image { url altText }",
    "              product {",
    "                title",
    "                handle",
    "                featuredImage { url altText }",
    "              }",
    "            }",
    "          }",
    "        }",
    "      }",
  ].join("\\n");

  const cartMutation = (header, call) => [
    header + " {",
    "  " + call + " {",
    "    cart {",
    CART_FIELDS,
    "    }",
    "    userErrors { field message }",
    "  }",
    "}",
  ].join("\\n");

  const CART_QUERY = [
    "query StorefrontCart($id: ID!) {",
    "  cart(id: $id) {",
    CART_FIELDS.replace(/^  /gm, ""),
    "  }",
    "}",
  ].join("\\n");
  const CART_CREATE = cartMutation("mutation CartCreate($input: CartInput)", "cartCreate(input: $input)");
  const CART_LINES_ADD = cartMutation("mutation CartLinesAdd($cartId: ID!, $lines: [CartLineInput!]!)", "cartLinesAdd(cartId: $cartId, lines: $lines)");
  const CART_LINES_UPDATE = cartMutation("mutation CartLinesUpdate($cartId: ID!, $lines: [CartLineUpdateInput!]!)", "cartLinesUpdate(cartId: $cartId, lines: $lines)");
  const CART_LINES_REMOVE = cartMutation("mutation CartLinesRemove($cartId: ID!, $lineIds: [ID!]!)", "cartLinesRemove(cartId: $cartId, lineIds: $lineIds)");
  const CART_DISCOUNTS_UPDATE = cartMutation("mutation CartDiscountCodesUpdate($cartId: ID!, $discountCodes: [String!]!)", "cartDiscountCodesUpdate(cartId: $cartId, discountCodes: $discountCodes)");
  const CART_GIFTCARDS_UPDATE = cartMutation("mutation CartGiftCardCodesUpdate($cartId: ID!, $giftCardCodes: [String!]!)", "cartGiftCardCodesUpdate(cartId: $cartId, giftCardCodes: $giftCardCodes)");
  const CART_BUYER_UPDATE = cartMutation("mutation CartBuyerIdentityUpdate($cartId: ID!, $buyerIdentity: CartBuyerIdentityInput!)", "cartBuyerIdentityUpdate(cartId: $cartId, buyerIdentity: $buyerIdentity)");

  const state = {
    shop: { name: "Archway Demo Storefront", countryCode: "CA", currencyCode: "CAD" },
    products: [],
    selectedVariants: new Map(),
    search: "",
    activeType: "All",
    cart: null,
    cartBusy: false,
    wire: [],
    selectedWireId: null,
  };

  const els = {
    shopName: document.getElementById("shop-name"),
    engineStatus: document.getElementById("engine-status"),
    wireToggle: document.getElementById("wire-toggle"),
    wireCount: document.getElementById("wire-count"),
    cartTrigger: document.getElementById("cart-trigger"),
    cartCount: document.getElementById("cart-count"),
    cartTriggerTotal: document.getElementById("cart-trigger-total"),
    heroDemoBtn: document.getElementById("hero-demo-checkout"),
    heroWireBtn: document.getElementById("hero-open-wire"),
    catalogError: document.getElementById("catalog-error"),
    catalogSearch: document.getElementById("catalog-search"),
    typeFilters: document.getElementById("type-filters"),
    catalogSummary: document.getElementById("catalog-summary"),
    productGrid: document.getElementById("product-grid"),
    drawerBackdrop: document.getElementById("drawer-backdrop"),
    cartDrawer: document.getElementById("cart-drawer"),
    drawerCount: document.getElementById("drawer-count"),
    cartClose: document.getElementById("cart-close"),
    applyDemoBtn: document.getElementById("apply-demo-checkout"),
    demoBarStatus: document.getElementById("demo-bar-status"),
    drawerError: document.getElementById("drawer-error"),
    cartLines: document.getElementById("cart-lines"),
    discountForm: document.getElementById("discount-form"),
    discountInput: document.getElementById("discount-input"),
    discountPills: document.getElementById("discount-pills"),
    giftcardForm: document.getElementById("giftcard-form"),
    giftcardInput: document.getElementById("giftcard-input"),
    giftcardPills: document.getElementById("giftcard-pills"),
    cartSummary: document.getElementById("cart-summary"),
    checkoutLink: document.getElementById("checkout-link"),
    checkoutDisabled: document.getElementById("checkout-disabled"),
    drawerOpenWire: document.getElementById("drawer-open-wire"),
    wirePanel: document.getElementById("wire-panel"),
    wireList: document.getElementById("wire-list"),
    wireMeta: document.getElementById("wire-meta"),
    wireRequest: document.getElementById("wire-request"),
    wireResponse: document.getElementById("wire-response"),
    wireCopyCurl: document.getElementById("wire-copy-curl"),
    wireCopyJson: document.getElementById("wire-copy-json"),
    wireClear: document.getElementById("wire-clear"),
    wireClose: document.getElementById("wire-close"),
    toast: document.getElementById("toast"),
  };

  let toastTimer = null;
  function showToast(message) {
    els.toast.textContent = message;
    els.toast.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove("show"), 2400);
  }

  function formatMoney(money) {
    if (!money || money.amount === undefined || money.amount === null) return "-";
    const currency = String(money.currencyCode || state.shop.currencyCode || "CAD").toUpperCase();
    const numeric = Number(money.amount);
    if (!Number.isFinite(numeric)) return String(money.amount) + " " + currency;
    try {
      return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency,
        currencyDisplay: "narrowSymbol",
      }).format(numeric) + " " + currency;
    } catch {
      return numeric.toFixed(2) + " " + currency;
    }
  }

  function isZeroMoney(money) {
    if (!money) return false;
    const n = Number(money.amount);
    return Number.isFinite(n) && n === 0;
  }

  function safeHttpUrl(raw) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
      return parsed.href;
    } catch {
      return null;
    }
  }

  function resolveCheckoutUrl(raw) {
    const safe = safeHttpUrl(raw);
    if (!safe) return null;
    try {
      const parsed = new URL(safe);
      const pubOrigin = new URL(CONFIG.publicApiUrl).origin;
      const rewriteOrigins = Array.isArray(CONFIG.rewriteApiOrigins) ? CONFIG.rewriteApiOrigins : [CONFIG.apiOrigin];
      if (parsed.origin === pubOrigin) {
        return parsed.href;
      }
      if (parsed.origin === CONFIG.apiOrigin || rewriteOrigins.includes(parsed.origin)) {
        return pubOrigin + parsed.pathname + parsed.search + parsed.hash;
      }
      return null;
    } catch {
      return null;
    }
  }

  function resolveMediaUrl(raw) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("/media/")) return trimmed;
    const safe = safeHttpUrl(trimmed);
    if (!safe) return null;
    try {
      const parsed = new URL(safe);
      const pubOrigin = new URL(CONFIG.publicApiUrl).origin;
      const rewriteOrigins = Array.isArray(CONFIG.rewriteApiOrigins) ? CONFIG.rewriteApiOrigins : [CONFIG.apiOrigin];
      if ((parsed.origin === CONFIG.apiOrigin || parsed.origin === pubOrigin || rewriteOrigins.includes(parsed.origin)) && parsed.pathname.startsWith("/media/")) {
        return parsed.pathname;
      }
      if (parsed.hostname === "media.archway.example" && parsed.pathname.startsWith("/demo/")) {
        return "/media" + parsed.pathname;
      }
      return parsed.href;
    } catch {
      return null;
    }
  }

  function fallbackPlaceholderSvg(label) {
    const initials = String(label || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 2) || "AC";
    return "data:image/svg+xml," + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400"><rect width="400" height="400" fill="#F0F0ED"/><rect x="36" y="36" width="328" height="328" rx="20" fill="#F8F7F5" stroke="#D4D0C8" stroke-width="2"/><text x="200" y="216" text-anchor="middle" font-family="system-ui,sans-serif" font-size="64" font-weight="600" fill="#78716C">' + initials + "</text></svg>"
    );
  }

  function demoAddressFor(countryCode) {
    const code = String(countryCode || "CA").trim().toUpperCase();
    if (code === "CA") {
      return { firstName: "Demo", lastName: "Shopper", address1: "150 Elgin St", city: "Ottawa", province: "ON", country: "CA", zip: "K2P 1L4" };
    }
    if (code === "US") {
      return { firstName: "Demo", lastName: "Shopper", address1: "123 Main St", city: "San Francisco", province: "CA", country: "US", zip: "94105" };
    }
    if (code === "GB") {
      return { firstName: "Demo", lastName: "Shopper", address1: "10 Downing St", city: "London", country: "GB", zip: "SW1A 2AA" };
    }
    return { firstName: "Demo", lastName: "Shopper", address1: "123 Demo St", city: "Demo City", country: code, zip: "10001" };
  }

  function extractOperationName(query) {
    const match = /\\b(?:query|mutation)\\s+([A-Za-z0-9_]+)/.exec(query);
    return match ? match[1] : "GraphQLOperation";
  }

  function recordWire(entry) {
    state.wire.unshift(entry);
    if (state.wire.length > MAX_WIRE_ENTRIES) state.wire.length = MAX_WIRE_ENTRIES;
    state.selectedWireId = entry.id;
    renderWireInspector();
  }

  async function storefrontRequest(query, variables = {}) {
    const operationName = extractOperationName(query);
    const started = performance.now();
    const res = await fetch("/api/storefront", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, variables, operationName }),
    });
    const raw = await res.text();
    let payload = null;
    try { payload = JSON.parse(raw); } catch {}
    const serverLatency = Number(res.headers.get("x-archway-latency-ms"));
    const latencyMs = Number.isFinite(serverLatency) ? serverLatency : Math.round(performance.now() - started);
    const apiVersion = res.headers.get("x-shopify-api-version") || CONFIG.apiVersion;
    const requestId = res.headers.get("x-request-id") || "";
    const hasGraphqlErrors = Boolean(payload && Array.isArray(payload.errors) && payload.errors.length > 0);

    recordWire({
      id: Date.now() + "-" + Math.random().toString(16).slice(2, 8),
      operationName,
      status: res.status,
      ok: res.ok && !hasGraphqlErrors,
      latencyMs,
      apiVersion,
      requestId,
      timestamp: new Date().toLocaleTimeString(),
      query,
      variables,
      response: payload !== null ? payload : raw,
    });

    if (!res.ok || hasGraphqlErrors || !payload || !payload.data) {
      const msg = payload && Array.isArray(payload.errors) && payload.errors.length
        ? payload.errors.map((e) => e.message).join("; ")
        : (payload && payload.error) || ("Storefront GraphQL answered HTTP " + res.status);
      throw new Error(msg);
    }
    return payload.data;
  }

  function checkUserErrors(step, userErrors) {
    if (!Array.isArray(userErrors) || userErrors.length === 0) return;
    throw new Error(userErrors.map((e) => (e.field && e.field.length ? e.field.join(".") + ": " : "") + e.message).join("; "));
  }

  function setCart(cart) {
    state.cart = cart;
    try {
      if (cart && cart.id) localStorage.setItem(CART_STORAGE_KEY, cart.id);
      else localStorage.removeItem(CART_STORAGE_KEY);
    } catch {}
    renderCart();
  }

  let lastFocusedBeforeCart = null;
  let lastFocusedBeforeWire = null;

  function focusableElementsIn(container) {
    return Array.from(container.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )).filter((el) => !el.classList.contains("hidden") && el.getClientRects().length > 0);
  }

  function openCartDrawer() {
    if (!els.cartDrawer.classList.contains("open")) {
      lastFocusedBeforeCart = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    els.drawerBackdrop.classList.add("open");
    els.cartDrawer.classList.add("open");
    els.cartDrawer.inert = false;
    els.cartDrawer.removeAttribute("inert");
    els.drawerBackdrop.setAttribute("aria-hidden", "false");
    els.cartDrawer.setAttribute("aria-hidden", "false");
    els.cartTrigger.setAttribute("aria-expanded", "true");
    els.cartClose.focus();
  }

  function closeCartDrawer(options = {}) {
    const restoreFocus = options.restoreFocus !== false;
    els.drawerBackdrop.classList.remove("open");
    els.cartDrawer.classList.remove("open");
    els.cartDrawer.inert = true;
    els.cartDrawer.setAttribute("inert", "");
    els.drawerBackdrop.setAttribute("aria-hidden", "true");
    els.cartDrawer.setAttribute("aria-hidden", "true");
    els.cartTrigger.setAttribute("aria-expanded", "false");
    if (restoreFocus) {
      const target = lastFocusedBeforeCart && lastFocusedBeforeCart.isConnected ? lastFocusedBeforeCart : els.cartTrigger;
      lastFocusedBeforeCart = null;
      if (target && typeof target.focus === "function") target.focus();
    } else {
      lastFocusedBeforeCart = null;
    }
  }

  function setWireOpen(open) {
    const wasOpen = els.wirePanel.classList.contains("open");
    if (open && !wasOpen) {
      lastFocusedBeforeWire = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    }
    els.wirePanel.classList.toggle("open", open);
    els.wirePanel.inert = !open;
    if (open) els.wirePanel.removeAttribute("inert");
    else els.wirePanel.setAttribute("inert", "");
    els.wirePanel.setAttribute("aria-hidden", String(!open));
    els.wireToggle.setAttribute("aria-expanded", String(open));
    document.body.classList.toggle("inspector-open", open);
    if (open) {
      els.wireClose.focus();
    } else if (wasOpen && (els.wirePanel.contains(document.activeElement) || document.activeElement === document.body)) {
      const target = lastFocusedBeforeWire && lastFocusedBeforeWire.isConnected ? lastFocusedBeforeWire : els.wireToggle;
      lastFocusedBeforeWire = null;
      if (target && typeof target.focus === "function") target.focus();
    }
  }

  function setDrawerError(message) {
    if (!message) {
      els.drawerError.classList.add("hidden");
      els.drawerError.textContent = "";
      return;
    }
    els.drawerError.textContent = message;
    els.drawerError.classList.remove("hidden");
  }

  function setDemoStatus(message, warn = false) {
    if (!message) {
      els.demoBarStatus.classList.add("hidden");
      els.demoBarStatus.textContent = "";
      return;
    }
    els.demoBarStatus.textContent = message;
    els.demoBarStatus.className = warn ? "demo-bar-status warn" : "demo-bar-status";
  }

  function renderSkeletons() {
    els.productGrid.replaceChildren();
    for (let i = 0; i < 8; i++) {
      const card = document.createElement("div");
      card.className = "skeleton-card";
      const box = document.createElement("div");
      box.className = "skeleton-box";
      const lines = document.createElement("div");
      lines.className = "skeleton-lines";
      const l1 = document.createElement("div");
      l1.className = "skeleton-line";
      const l2 = document.createElement("div");
      l2.className = "skeleton-line short";
      lines.append(l1, l2);
      card.append(box, lines);
      els.productGrid.append(card);
    }
  }

  function setEngineStatus(ok, text) {
    els.engineStatus.className = ok ? "status-pill" : "status-pill err";
    els.engineStatus.replaceChildren();
    const dot = document.createElement("span");
    dot.className = "status-dot";
    const span = document.createElement("span");
    span.textContent = text;
    els.engineStatus.append(dot, span);
  }

  function showCatalogError(message) {
    setEngineStatus(false, "Engine unreachable");
    els.catalogError.replaceChildren();
    const wrap = document.createElement("div");
    const h2 = document.createElement("h2");
    h2.textContent = "Could not load catalog from Archway Commerce";
    const p = document.createElement("p");
    p.textContent = message;
    const pre = document.createElement("pre");
    pre.textContent = "./scripts/quickstart.sh --prebuilt";
    wrap.append(h2, p, pre);
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "btn";
    retry.textContent = "Retry";
    retry.addEventListener("click", () => void loadCatalog());
    els.catalogError.append(wrap, retry);
    els.catalogError.classList.remove("hidden");
    els.catalogSummary.textContent = "Engine offline";
    els.productGrid.replaceChildren();
  }

  function renderTypeFilters() {
    els.typeFilters.replaceChildren();
    const types = new Set(["All"]);
    for (const product of state.products) {
      if (product.productType && product.productType.trim()) types.add(product.productType.trim());
    }
    for (const type of types) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chip";
      btn.textContent = type;
      btn.setAttribute("aria-pressed", String(state.activeType === type));
      btn.addEventListener("click", () => {
        state.activeType = type;
        renderTypeFilters();
        renderProducts();
      });
      els.typeFilters.append(btn);
    }
  }

  function activeVariantFor(product) {
    const variants = (product.variants && product.variants.nodes) || [];
    const chosenId = state.selectedVariants.get(product.id);
    return variants.find((v) => v.id === chosenId)
      || variants.find((v) => v.availableForSale)
      || variants[0]
      || null;
  }

  function renderProducts() {
    els.productGrid.replaceChildren();
    const needle = state.search.trim().toLowerCase();
    const filtered = state.products.filter((product) => {
      if (state.activeType !== "All" && (product.productType || "").trim() !== state.activeType) return false;
      if (!needle) return true;
      return [product.title, product.vendor, product.productType, product.description]
        .some((field) => String(field || "").toLowerCase().includes(needle));
    });

    els.catalogSummary.textContent = filtered.length + " of " + state.products.length + " products · " + state.shop.countryCode + " / " + state.shop.currencyCode;

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = state.products.length === 0
        ? "No products found in this shop. Run pnpm seed or ./scripts/quickstart.sh --prebuilt to seed the demo catalog."
        : "No products match your current filter.";
      els.productGrid.append(empty);
      return;
    }

    for (const product of filtered) {
      const variants = (product.variants && product.variants.nodes) || [];
      const variant = activeVariantFor(product);
      const card = document.createElement("article");
      card.className = "card";

      const media = document.createElement("div");
      media.className = "card-media";
      const img = document.createElement("img");
      const rawImgUrl = (variant && variant.image && variant.image.url) || (product.featuredImage && product.featuredImage.url);
      img.src = resolveMediaUrl(rawImgUrl) || fallbackPlaceholderSvg(product.title);
      img.alt = (variant && variant.image && variant.image.altText) || (product.featuredImage && product.featuredImage.altText) || product.title;
      img.loading = "lazy";
      img.addEventListener("error", () => {
        if (!img.dataset.fallback) {
          img.dataset.fallback = "1";
          img.src = fallbackPlaceholderSvg(product.title);
        }
      });
      media.append(img);

      const badges = document.createElement("div");
      badges.className = "card-badge-row";
      if (product.vendor || product.productType) {
        const badge = document.createElement("span");
        badge.className = "card-badge";
        badge.textContent = product.productType || product.vendor;
        badges.append(badge);
      }
      if (variant && variant.compareAtPrice && Number(variant.compareAtPrice.amount) > Number(variant.price.amount)) {
        const sale = document.createElement("span");
        sale.className = "card-badge sale";
        sale.textContent = "Sale";
        badges.append(sale);
      }
      if (badges.childElementCount > 0) media.append(badges);

      const body = document.createElement("div");
      body.className = "card-body";

      const head = document.createElement("div");
      head.className = "card-head";
      const title = document.createElement("h3");
      title.className = "card-title";
      title.textContent = product.title;
      const priceWrap = document.createElement("div");
      priceWrap.className = "card-price-wrap";
      const price = document.createElement("span");
      price.className = "card-price tabular";
      price.setAttribute("data-price", "");
      price.textContent = formatMoney(variant ? variant.price : product.priceRange && product.priceRange.minVariantPrice);
      priceWrap.append(price);
      if (variant && variant.compareAtPrice && Number(variant.compareAtPrice.amount) > Number(variant.price.amount)) {
        const compare = document.createElement("span");
        compare.className = "card-compare tabular";
        compare.textContent = formatMoney(variant.compareAtPrice);
        priceWrap.append(compare);
      }
      head.append(title, priceWrap);
      body.append(head);

      if (product.description) {
        const desc = document.createElement("p");
        desc.className = "card-desc";
        desc.textContent = product.description;
        body.append(desc);
      }

      const showVariants = variants.length > 1 || (variants.length === 1 && variants[0].title !== "Default Title");
      if (showVariants) {
        const vSec = document.createElement("div");
        vSec.className = "variant-section";
        const vLabel = document.createElement("span");
        vLabel.className = "variant-label";
        vLabel.textContent = "Variant";
        vSec.append(vLabel);

        if (variants.length <= 6) {
          const pills = document.createElement("div");
          pills.className = "variant-pills";
          for (const candidate of variants) {
            const pill = document.createElement("button");
            pill.type = "button";
            pill.className = "variant-pill" + (candidate.availableForSale ? "" : " unavailable");
            pill.textContent = candidate.title;
            pill.setAttribute("aria-pressed", String(variant && candidate.id === variant.id));
            pill.addEventListener("click", () => {
              state.selectedVariants.set(product.id, candidate.id);
              renderProducts();
            });
            pills.append(pill);
          }
          vSec.append(pills);
        } else {
          const select = document.createElement("select");
          select.className = "variant-select";
          select.setAttribute("aria-label", "Select variant for " + product.title);
          for (const candidate of variants) {
            const opt = document.createElement("option");
            opt.value = candidate.id;
            opt.textContent = candidate.title + (candidate.availableForSale ? "" : " (Sold out)");
            if (variant && candidate.id === variant.id) opt.selected = true;
            select.append(opt);
          }
          select.addEventListener("change", () => {
            state.selectedVariants.set(product.id, select.value);
            renderProducts();
          });
          vSec.append(select);
        }
        body.append(vSec);
      }

      const cta = document.createElement("button");
      cta.type = "button";
      cta.className = "btn btn-ink card-cta";
      if (!variant || !variant.availableForSale) {
        cta.disabled = true;
        cta.textContent = "Sold out";
      } else {
        cta.textContent = "Add to cart";
        cta.addEventListener("click", async () => {
          cta.disabled = true;
          cta.textContent = "Adding...";
          try {
            await addToCart(variant.id, 1);
            cta.classList.add("added");
            cta.textContent = "Added to cart";
            showToast("Added " + product.title + " to cart");
            openCartDrawer();
            setTimeout(() => {
              cta.classList.remove("added");
              cta.textContent = "Add to cart";
              cta.disabled = false;
            }, 900);
          } catch (err) {
            cta.textContent = "Add to cart";
            cta.disabled = false;
            setDrawerError(err instanceof Error ? err.message : String(err));
            openCartDrawer();
          }
        });
      }
      body.append(cta);
      card.append(media, body);
      els.productGrid.append(card);
    }
  }

  let pendingCartCreate = null;
  let cartMutationQueue = Promise.resolve();

  function enqueueCartMutation(task) {
    const run = cartMutationQueue.then(task, task);
    cartMutationQueue = run.catch(() => {});
    return run;
  }

  async function ensureCart() {
    if (state.cart && state.cart.id) return state.cart;
    if (pendingCartCreate) return pendingCartCreate;
    pendingCartCreate = (async () => {
      const data = await storefrontRequest(CART_CREATE, { input: {} });
      checkUserErrors("cartCreate", data.cartCreate && data.cartCreate.userErrors);
      if (!data.cartCreate || !data.cartCreate.cart) throw new Error("cartCreate returned no cart");
      setCart(data.cartCreate.cart);
      return data.cartCreate.cart;
    })();
    try {
      return await pendingCartCreate;
    } finally {
      pendingCartCreate = null;
    }
  }

  function addToCart(merchandiseId, quantity) {
    return enqueueCartMutation(async () => {
      setDrawerError("");
      const cart = await ensureCart();
      const data = await storefrontRequest(CART_LINES_ADD, {
        cartId: cart.id,
        lines: [{ merchandiseId, quantity }],
      });
      checkUserErrors("cartLinesAdd", data.cartLinesAdd && data.cartLinesAdd.userErrors);
      if (!data.cartLinesAdd || !data.cartLinesAdd.cart) throw new Error("cartLinesAdd returned no cart");
      setCart(data.cartLinesAdd.cart);
      return data.cartLinesAdd.cart;
    });
  }

  async function removeLineUnlocked(lineId) {
    if (!state.cart) return;
    const data = await storefrontRequest(CART_LINES_REMOVE, {
      cartId: state.cart.id,
      lineIds: [lineId],
    });
    checkUserErrors("cartLinesRemove", data.cartLinesRemove && data.cartLinesRemove.userErrors);
    if (data.cartLinesRemove && data.cartLinesRemove.cart) setCart(data.cartLinesRemove.cart);
  }

  function updateLineQuantity(lineId, nextQuantity) {
    return enqueueCartMutation(async () => {
      if (!state.cart) return;
      setDrawerError("");
      try {
        if (nextQuantity <= 0) {
          await removeLineUnlocked(lineId);
          return;
        }
        const data = await storefrontRequest(CART_LINES_UPDATE, {
          cartId: state.cart.id,
          lines: [{ id: lineId, quantity: nextQuantity }],
        });
        checkUserErrors("cartLinesUpdate", data.cartLinesUpdate && data.cartLinesUpdate.userErrors);
        if (data.cartLinesUpdate && data.cartLinesUpdate.cart) setCart(data.cartLinesUpdate.cart);
      } catch (err) {
        setDrawerError(err instanceof Error ? err.message : String(err));
      }
    });
  }

  function removeLine(lineId) {
    return enqueueCartMutation(async () => {
      if (!state.cart) return;
      setDrawerError("");
      try {
        await removeLineUnlocked(lineId);
      } catch (err) {
        setDrawerError(err instanceof Error ? err.message : String(err));
      }
    });
  }

  function updateDiscountCodes(codes) {
    return enqueueCartMutation(async () => {
      setDrawerError("");
      const cart = await ensureCart();
      const data = await storefrontRequest(CART_DISCOUNTS_UPDATE, {
        cartId: cart.id,
        discountCodes: codes,
      });
      checkUserErrors("cartDiscountCodesUpdate", data.cartDiscountCodesUpdate && data.cartDiscountCodesUpdate.userErrors);
      if (data.cartDiscountCodesUpdate && data.cartDiscountCodesUpdate.cart) setCart(data.cartDiscountCodesUpdate.cart);
      return data.cartDiscountCodesUpdate && data.cartDiscountCodesUpdate.cart;
    });
  }

  function updateGiftCardCodes(codes) {
    return enqueueCartMutation(async () => {
      setDrawerError("");
      const cart = await ensureCart();
      const data = await storefrontRequest(CART_GIFTCARDS_UPDATE, {
        cartId: cart.id,
        giftCardCodes: codes,
      });
      checkUserErrors("cartGiftCardCodesUpdate", data.cartGiftCardCodesUpdate && data.cartGiftCardCodesUpdate.userErrors);
      if (data.cartGiftCardCodesUpdate && data.cartGiftCardCodesUpdate.cart) setCart(data.cartGiftCardCodesUpdate.cart);
      return data.cartGiftCardCodesUpdate && data.cartGiftCardCodesUpdate.cart;
    });
  }

  function pickDemoVariant() {
    const available = [];
    for (const product of state.products) {
      for (const variant of (product.variants && product.variants.nodes) || []) {
        const numeric = Number(variant.price && variant.price.amount);
        if (variant.availableForSale && Number.isFinite(numeric)) {
          available.push({ variant, product, numeric });
        }
      }
    }
    if (available.length === 0) return null;
    const affordable = available.filter((x) => x.numeric > 0 && x.numeric <= MAX_DEMO_VARIANT_PRICE).sort((a, b) => a.numeric - b.numeric);
    if (affordable.length > 0) return affordable[0];
    return available.sort((a, b) => a.numeric - b.numeric)[0];
  }

  async function applyZeroDollarDemoCheckout() {
    if (state.cartBusy) return;
    state.cartBusy = true;
    els.applyDemoBtn.disabled = true;
    els.heroDemoBtn.disabled = true;
    setDrawerError("");
    openCartDrawer();
    try {
      let cart = state.cart;
      const hasLines = Boolean(cart && cart.lines && cart.lines.nodes && cart.lines.nodes.length > 0);
      if (!hasLines) {
        const pick = pickDemoVariant();
        if (!pick) throw new Error("No available product variant found to build a demo cart.");
        setDemoStatus("Adding " + pick.product.title + " to cart...");
        cart = await addToCart(pick.variant.id, 1);
      }
      setDemoStatus("Applying " + CONFIG.demoDiscountCode + " via cartDiscountCodesUpdate...");
      cart = await updateDiscountCodes([CONFIG.demoDiscountCode]);

      setDemoStatus("Applying " + CONFIG.demoGiftCardCode + " via cartGiftCardCodesUpdate...");
      cart = await updateGiftCardCodes([CONFIG.demoGiftCardCode]);

      setDemoStatus("Setting demo buyer identity via cartBuyerIdentityUpdate...");
      const countryCode = state.shop.countryCode || "CA";
      cart = await enqueueCartMutation(async () => {
        const currentCart = await ensureCart();
        const buyerData = await storefrontRequest(CART_BUYER_UPDATE, {
          cartId: currentCart.id,
          buyerIdentity: {
            email: CONFIG.demoBuyerEmail,
            countryCode,
            deliveryAddressPreferences: [{ deliveryAddress: demoAddressFor(countryCode) }],
          },
        });
        checkUserErrors("cartBuyerIdentityUpdate", buyerData.cartBuyerIdentityUpdate && buyerData.cartBuyerIdentityUpdate.userErrors);
        if (buyerData.cartBuyerIdentityUpdate && buyerData.cartBuyerIdentityUpdate.cart) {
          setCart(buyerData.cartBuyerIdentityUpdate.cart);
          return buyerData.cartBuyerIdentityUpdate.cart;
        }
        return currentCart;
      });

      if (cart && isZeroMoney(cart.cost && cart.cost.totalAmount)) {
        setDemoStatus("Ready: total due is 0.00. Click Open Hosted Checkout to place your live order.");
        showToast("$0 demo cart ready for Hosted Checkout");
      } else {
        const remaining = formatMoney(cart && cart.cost && cart.cost.totalAmount);
        setDemoStatus(
          "Codes applied (" + remaining + " still due). Lower cart quantity below 100.00 or issue a fresh gift card in Merchant Admin.",
          true
        );
      }
    } catch (err) {
      setDemoStatus("");
      setDrawerError(err instanceof Error ? err.message : String(err));
    } finally {
      state.cartBusy = false;
      els.applyDemoBtn.disabled = false;
      els.heroDemoBtn.disabled = false;
    }
  }

  function renderCart() {
    const cart = state.cart;
    const totalQty = (cart && cart.totalQuantity) || 0;
    els.cartCount.textContent = String(totalQty);
    els.drawerCount.textContent = String(totalQty);
    if (totalQty > 0 && cart && cart.cost && cart.cost.totalAmount) {
      els.cartTriggerTotal.textContent = formatMoney(cart.cost.totalAmount);
      els.cartTriggerTotal.classList.remove("hidden");
    } else {
      els.cartTriggerTotal.classList.add("hidden");
      els.cartTriggerTotal.textContent = "";
    }

    const lines = (cart && cart.lines && cart.lines.nodes) || [];
    els.cartLines.replaceChildren();
    if (lines.length === 0) {
      const empty = document.createElement("div");
      empty.className = "cart-empty";
      const p = document.createElement("div");
      p.textContent = "Your cart is empty.";
      const addSample = document.createElement("button");
      addSample.type = "button";
      addSample.className = "btn btn-sm";
      addSample.textContent = "Add a demo product";
      addSample.addEventListener("click", async () => {
        const pick = pickDemoVariant();
        if (!pick) return;
        try {
          await addToCart(pick.variant.id, 1);
          showToast("Added " + pick.product.title);
        } catch (err) {
          setDrawerError(err instanceof Error ? err.message : String(err));
        }
      });
      empty.append(p, addSample);
      els.cartLines.append(empty);
    } else {
      for (const line of lines) {
        const merch = line.merchandise || {};
        const productTitle = (merch.product && merch.product.title) || "Product";
        const variantTitle = merch.title && merch.title !== "Default Title" ? merch.title : "";
        const imgRaw = (merch.image && merch.image.url) || (merch.product && merch.product.featuredImage && merch.product.featuredImage.url);

        const row = document.createElement("div");
        row.className = "cart-line";

        const thumb = document.createElement("div");
        thumb.className = "cart-thumb";
        const img = document.createElement("img");
        img.src = resolveMediaUrl(imgRaw) || fallbackPlaceholderSvg(productTitle);
        img.alt = productTitle;
        thumb.append(img);

        const main = document.createElement("div");
        main.className = "cart-line-main";

        const top = document.createElement("div");
        top.className = "cart-line-top";
        const titleBox = document.createElement("div");
        const titleEl = document.createElement("div");
        titleEl.className = "cart-line-title";
        titleEl.textContent = productTitle;
        titleBox.append(titleEl);
        if (variantTitle) {
          const vEl = document.createElement("div");
          vEl.className = "cart-line-variant";
          vEl.textContent = variantTitle;
          titleBox.append(vEl);
        }
        const priceEl = document.createElement("div");
        priceEl.className = "cart-line-price tabular";
        priceEl.setAttribute("data-price", "");
        priceEl.textContent = formatMoney(line.cost && line.cost.totalAmount);
        top.append(titleBox, priceEl);

        const controls = document.createElement("div");
        controls.className = "cart-line-controls";
        const stepper = document.createElement("div");
        stepper.className = "qty-stepper";
        const dec = document.createElement("button");
        dec.type = "button";
        dec.textContent = "-";
        dec.setAttribute("aria-label", "Decrease quantity of " + productTitle);
        dec.addEventListener("click", () => void updateLineQuantity(line.id, line.quantity - 1));
        const qtySpan = document.createElement("span");
        qtySpan.className = "tabular";
        qtySpan.textContent = String(line.quantity);
        const inc = document.createElement("button");
        inc.type = "button";
        inc.textContent = "+";
        inc.setAttribute("aria-label", "Increase quantity of " + productTitle);
        inc.addEventListener("click", () => void updateLineQuantity(line.id, line.quantity + 1));
        stepper.append(dec, qtySpan, inc);

        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "btn btn-sm btn-ghost";
        removeBtn.textContent = "Remove";
        removeBtn.addEventListener("click", () => void removeLine(line.id));
        controls.append(stepper, removeBtn);

        main.append(top, controls);
        row.append(thumb, main);
        els.cartLines.append(row);
      }
    }

    els.discountPills.replaceChildren();
    const discountCodes = (cart && cart.discountCodes) || [];
    for (const dc of discountCodes) {
      const pill = document.createElement("span");
      pill.className = "applied-pill " + (dc.applicable ? "ok" : "warn");
      const label = document.createElement("span");
      label.className = "mono";
      label.textContent = dc.code + (dc.applicable ? "" : " (not applicable)");
      const rm = document.createElement("button");
      rm.type = "button";
      rm.textContent = "×";
      rm.setAttribute("aria-label", "Remove discount " + dc.code);
      rm.addEventListener("click", () => {
        const next = discountCodes.map((d) => d.code).filter((c) => c !== dc.code);
        void updateDiscountCodes(next);
      });
      pill.append(label, rm);
      els.discountPills.append(pill);
    }

    els.giftcardPills.replaceChildren();
    const giftCards = (cart && cart.appliedGiftCards) || [];
    for (const gc of giftCards) {
      const pill = document.createElement("span");
      pill.className = "applied-pill ok";
      const label = document.createElement("span");
      label.textContent = "Gift card •••• " + gc.lastCharacters + " (-" + formatMoney(gc.amountUsed) + ", " + formatMoney(gc.balance) + " left)";
      const rm = document.createElement("button");
      rm.type = "button";
      rm.textContent = "×";
      rm.setAttribute("aria-label", "Clear gift cards");
      rm.addEventListener("click", () => void updateGiftCardCodes([]));
      pill.append(label, rm);
      els.giftcardPills.append(pill);
    }

    els.cartSummary.replaceChildren();
    const addSummaryRow = (labelText, valueText, className = "") => {
      const row = document.createElement("div");
      row.className = "summary-row" + (className ? " " + className : "");
      const l = document.createElement("span");
      l.textContent = labelText;
      const v = document.createElement("span");
      v.className = "tabular" + (className.includes("total") ? " total-val" : "");
      v.setAttribute("data-price", "");
      v.textContent = valueText;
      row.append(l, v);
      els.cartSummary.append(row);
    };

    if (cart && cart.cost && lines.length > 0) {
      addSummaryRow("Subtotal", formatMoney(cart.cost.subtotalAmount));
      for (const app of cart.discountApplications || []) {
        const label = app.code ? "Discount (" + app.code + ")" : (app.title || "Discount");
        addSummaryRow(label, "-" + formatMoney(app.totalAllocatedAmount), "savings");
      }
      for (const gc of giftCards) {
        addSummaryRow("Gift card •••• " + gc.lastCharacters, "-" + formatMoney(gc.amountUsed), "savings");
      }
      const zeroClass = isZeroMoney(cart.cost.totalAmount) ? "total zero-due" : "total";
      addSummaryRow("Total due", formatMoney(cart.cost.totalAmount), zeroClass);
    } else {
      addSummaryRow("Total due", formatMoney({ amount: "0.00", currencyCode: state.shop.currencyCode }), "total");
    }

    const checkoutHref = cart && lines.length > 0 ? resolveCheckoutUrl(cart.checkoutUrl) : null;
    if (checkoutHref) {
      els.checkoutLink.href = checkoutHref;
      els.checkoutLink.textContent = isZeroMoney(cart.cost && cart.cost.totalAmount)
        ? "Complete $0 Hosted Checkout ↗"
        : "Open Hosted Checkout ↗";
      els.checkoutLink.classList.remove("hidden");
      els.checkoutDisabled.classList.add("hidden");
    } else {
      els.checkoutLink.removeAttribute("href");
      els.checkoutLink.classList.add("hidden");
      els.checkoutDisabled.classList.remove("hidden");
    }
  }

  function shellSingleQuote(text) {
    return "'" + String(text).replace(/'/g, "'\\\\''") + "'";
  }

  function selectedWireEntry() {
    return state.wire.find((item) => item.id === state.selectedWireId) || state.wire[0] || null;
  }

  function renderWireInspector() {
    els.wireCount.textContent = String(state.wire.length);
    els.wireList.replaceChildren();
    if (state.wire.length === 0) {
      const empty = document.createElement("div");
      empty.style.padding = "12px";
      empty.style.fontSize = "12px";
      empty.style.color = "var(--dim)";
      empty.textContent = "No GraphQL frames yet.";
      els.wireList.append(empty);
      els.wireMeta.textContent = "Execute any storefront action to inspect live Shopify " + CONFIG.apiVersion + " GraphQL frames.";
      els.wireRequest.textContent = "// Waiting for first GraphQL operation...";
      els.wireResponse.textContent = "// Response payload appears here.";
      return;
    }

    const selected = selectedWireEntry();
    for (const item of state.wire) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "wire-item";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(Boolean(selected && item.id === selected.id)));
      const top = document.createElement("div");
      top.className = "wire-item-top";
      const op = document.createElement("span");
      op.className = "wire-op";
      op.textContent = item.operationName;
      const st = document.createElement("span");
      st.className = "wire-status" + (item.ok ? "" : " err");
      st.textContent = String(item.status);
      top.append(op, st);
      const meta = document.createElement("div");
      meta.className = "wire-item-meta";
      const lat = document.createElement("span");
      lat.textContent = item.latencyMs + " ms";
      const ts = document.createElement("span");
      ts.textContent = item.timestamp;
      meta.append(lat, ts);
      btn.append(top, meta);
      btn.addEventListener("click", () => {
        state.selectedWireId = item.id;
        renderWireInspector();
      });
      els.wireList.append(btn);
    }

    if (selected) {
      const parts = [
        selected.operationName,
        "HTTP " + selected.status,
        selected.latencyMs + " ms",
        "X-Shopify-API-Version: " + selected.apiVersion,
        "X-Shopify-Storefront-Access-Token: " + CONFIG.tokenDisplay,
      ];
      if (selected.requestId) parts.push("req=" + selected.requestId);
      els.wireMeta.textContent = parts.join("  ·  ");
      els.wireRequest.textContent = selected.query + "\\n\\n// Variables\\n" + JSON.stringify(selected.variables || {}, null, 2);
      els.wireResponse.textContent = typeof selected.response === "string"
        ? selected.response
        : JSON.stringify(selected.response, null, 2);
    }
  }

  async function copyText(text, successLabel) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const tmp = document.createElement("textarea");
        tmp.value = text;
        document.body.append(tmp);
        tmp.select();
        document.execCommand("copy");
        tmp.remove();
      }
      showToast(successLabel);
    } catch {
      showToast("Could not copy to clipboard");
    }
  }

  async function restoreSavedCart() {
    let savedId = null;
    try { savedId = localStorage.getItem(CART_STORAGE_KEY); } catch {}
    if (!savedId) return;
    try {
      const data = await storefrontRequest(CART_QUERY, { id: savedId });
      if (data.cart) setCart(data.cart);
      else setCart(null);
    } catch {
      setCart(null);
    }
  }

  async function loadCatalog() {
    els.catalogError.classList.add("hidden");
    renderSkeletons();
    try {
      const data = await storefrontRequest(CATALOG_QUERY, { first: 20 });
      const shopName = (data.shop && data.shop.name) || "Archway Demo Storefront";
      const countryCode = (data.shop && data.shop.paymentSettings && data.shop.paymentSettings.countryCode) || "CA";
      const currencyCode = (data.shop && data.shop.paymentSettings && data.shop.paymentSettings.currencyCode) || "CAD";
      state.shop = { name: shopName, countryCode, currencyCode };
      state.products = (data.products && data.products.nodes) || [];
      els.shopName.textContent = shopName;
      document.title = shopName + " — Archway Commerce Demo";
      setEngineStatus(true, "Shopify " + CONFIG.apiVersion + " Live");
      renderTypeFilters();
      renderProducts();
      renderCart();
    } catch (err) {
      showCatalogError(err instanceof Error ? err.message : String(err));
    }
  }

  els.catalogSearch.addEventListener("input", () => {
    state.search = els.catalogSearch.value;
    renderProducts();
  });
  els.cartTrigger.addEventListener("click", () => openCartDrawer());
  els.cartClose.addEventListener("click", () => closeCartDrawer());
  els.drawerBackdrop.addEventListener("click", () => closeCartDrawer());
  els.applyDemoBtn.addEventListener("click", () => void applyZeroDollarDemoCheckout());
  els.heroDemoBtn.addEventListener("click", () => void applyZeroDollarDemoCheckout());
  els.wireToggle.addEventListener("click", () => setWireOpen(!els.wirePanel.classList.contains("open")));
  els.heroWireBtn.addEventListener("click", () => setWireOpen(true));
  els.drawerOpenWire.addEventListener("click", () => {
    closeCartDrawer({ restoreFocus: false });
    setWireOpen(true);
  });
  els.wireClose.addEventListener("click", () => setWireOpen(false));
  els.wireClear.addEventListener("click", () => {
    state.wire = [];
    state.selectedWireId = null;
    renderWireInspector();
  });
  els.wireCopyJson.addEventListener("click", () => {
    const selected = selectedWireEntry();
    if (!selected) return;
    const body = typeof selected.response === "string" ? selected.response : JSON.stringify(selected.response, null, 2);
    void copyText(body, "Copied GraphQL response JSON");
  });
  els.wireCopyCurl.addEventListener("click", () => {
    const selected = selectedWireEntry();
    if (!selected) return;
    const url = CONFIG.publicApiUrl + "/api/" + CONFIG.apiVersion + "/graphql.json";
    const cmd = [
      "curl -sS -X POST " + shellSingleQuote(url) + " \\\\",
      '  -H "Content-Type: application/json" \\\\',
      '  -H "X-Shopify-Storefront-Access-Token: ' + CONFIG.tokenDisplay + '" \\\\',
      "  --data-raw " + shellSingleQuote(JSON.stringify({ query: selected.query, variables: selected.variables || {} })),
    ].join("\\n");
    void copyText(cmd, "Copied curl command");
  });
  els.discountForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = els.discountInput.value.trim();
    if (!code) return;
    const existing = ((state.cart && state.cart.discountCodes) || []).map((d) => d.code);
    const merged = existing.includes(code) ? existing : [...existing, code];
    try {
      await updateDiscountCodes(merged);
      els.discountInput.value = "";
      showToast("Updated discount codes");
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : String(err));
    }
  });
  els.giftcardForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const code = els.giftcardInput.value.trim();
    if (!code) return;
    try {
      await updateGiftCardCodes([code]);
      els.giftcardInput.value = "";
      showToast("Applied gift card");
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : String(err));
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (els.cartDrawer.classList.contains("open")) closeCartDrawer();
      else if (els.wirePanel.classList.contains("open")) setWireOpen(false);
    } else if (e.key === "Tab" && els.cartDrawer.classList.contains("open")) {
      const focusables = focusableElementsIn(els.cartDrawer);
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (e.shiftKey && (document.activeElement === first || !els.cartDrawer.contains(document.activeElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (document.activeElement === last || !els.cartDrawer.contains(document.activeElement))) {
        e.preventDefault();
        first.focus();
      }
    }
  });

  renderCart();
  renderWireInspector();
  void loadCatalog().then(() => restoreSavedCart());
})();
</script>
</body>
</html>`;
}

async function handleStorefrontProxy(
  req: IncomingMessage,
  res: ServerResponse,
  config: ResolvedStorefrontConfig,
  fetchImpl: typeof fetch,
): Promise<void> {
  if (req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed; use POST" }, { allow: "POST" });
    return;
  }

  const contentType = String(req.headers["content-type"] ?? "").trim().toLowerCase();
  const mediaType = contentType.split(";", 1)[0]?.trim() ?? "";
  if (mediaType !== "application/json") {
    sendJson(res, 415, { error: "Content-Type must be application/json" });
    return;
  }

  let rawBody: Buffer;
  try {
    rawBody = await readBoundedBody(req, config.maxBodyBytes);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      sendJson(res, 413, { error: `Payload exceeds ${config.maxBodyBytes} byte limit` });
      return;
    }
    sendJson(res, 400, { error: "Failed to read request body" });
    return;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody.toString("utf8"));
  } catch {
    sendJson(res, 400, { error: "Request body must be valid JSON" });
    return;
  }

  const validated = validateGraphqlPayload(parsedJson);
  if (!validated.ok) {
    sendJson(res, 400, { error: validated.error });
    return;
  }

  const upstreamUrl = `${config.apiUrl}/api/${config.apiVersion}/graphql.json`;
  const started = performance.now();
  let upstreamRes: Response;
  try {
    upstreamRes = await fetchImpl(upstreamUrl, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-shopify-storefront-access-token": config.storefrontToken,
      },
      body: JSON.stringify(validated.value),
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    const reason = err instanceof Error ? err.message : String(err);
    sendJson(
      res,
      502,
      { error: `Could not reach Archway Commerce at ${config.apiUrl}: ${reason}` },
      {
        "x-archway-latency-ms": String(latencyMs),
        "server-timing": `storefront;dur=${latencyMs}`,
      },
    );
    return;
  }

  const latencyMs = Math.max(0, Math.round(performance.now() - started));
  const timingHeaders = {
    "x-archway-latency-ms": String(latencyMs),
    "server-timing": `storefront;dur=${latencyMs}`,
  };

  if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
    await upstreamRes.body?.cancel().catch(() => {});
    sendJson(
      res,
      502,
      { error: `Upstream Storefront GraphQL returned unexpected redirect (HTTP ${upstreamRes.status})` },
      timingHeaders,
    );
    return;
  }

  const upstreamContentType = (upstreamRes.headers.get("content-type") ?? "").toLowerCase();
  if (upstreamContentType && !upstreamContentType.includes("json")) {
    await upstreamRes.body?.cancel().catch(() => {});
    sendJson(
      res,
      502,
      { error: `Upstream Storefront GraphQL returned non-JSON response (HTTP ${upstreamRes.status})` },
      timingHeaders,
    );
    return;
  }

  let responseBytes: Buffer;
  try {
    responseBytes = await readBoundedBytes(upstreamRes, MAX_UPSTREAM_GRAPHQL_BYTES);
  } catch (err) {
    const message = err instanceof UpstreamTooLargeError
      ? `Upstream Storefront GraphQL response exceeded ${MAX_UPSTREAM_GRAPHQL_BYTES} byte limit`
      : "Failed to read upstream Storefront GraphQL response";
    sendJson(res, 502, { error: message }, timingHeaders);
    return;
  }

  const headers: Record<string, string> = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'",
    "x-archway-latency-ms": String(latencyMs),
    "server-timing": `storefront;dur=${latencyMs}`,
    "x-shopify-api-version": upstreamRes.headers.get("x-shopify-api-version") ?? config.apiVersion,
  };
  const requestId = upstreamRes.headers.get("x-request-id");
  if (requestId) headers["x-request-id"] = requestId;

  res.writeHead(upstreamRes.status, headers);
  res.end(responseBytes);
}

async function handleMediaProxy(
  req: IncomingMessage,
  res: ServerResponse,
  rawPathname: string,
  config: ResolvedStorefrontConfig,
  fetchImpl: typeof fetch,
): Promise<void> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: "Method not allowed" }, { allow: "GET, HEAD" });
    return;
  }

  const safePath = validateMediaProxyPath(rawPathname);
  if (!safePath) {
    sendJson(res, 400, { error: "Invalid media path" });
    return;
  }

  const upstreamHeaders: Record<string, string> = {};
  if (typeof req.headers["if-none-match"] === "string") {
    upstreamHeaders["if-none-match"] = req.headers["if-none-match"];
  }

  let upstreamRes: Response;
  try {
    upstreamRes = await fetchImpl(`${config.apiUrl}${safePath}`, {
      method: req.method,
      redirect: "manual",
      headers: upstreamHeaders,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch {
    sendJson(res, 502, { error: "Upstream media service unreachable" });
    return;
  }

  if (upstreamRes.status >= 300 && upstreamRes.status < 400 && upstreamRes.status !== 304) {
    await upstreamRes.body?.cancel().catch(() => {});
    sendJson(res, 502, { error: `Upstream media service returned unexpected redirect (HTTP ${upstreamRes.status})` });
    return;
  }

  const contentType = upstreamRes.headers.get("content-type") ?? "application/octet-stream";
  const outHeaders: Record<string, string> = {
    "content-type": contentType,
    "cache-control": upstreamRes.headers.get("cache-control") ?? "public, max-age=3600",
    "x-content-type-options": "nosniff",
    "content-security-policy": contentType.toLowerCase().includes("svg") ? "default-src 'none'; sandbox" : "default-src 'none'",
  };
  const etag = upstreamRes.headers.get("etag");
  if (etag) outHeaders.etag = etag;

  if (upstreamRes.status === 304 || req.method === "HEAD") {
    await upstreamRes.body?.cancel().catch(() => {});
    res.writeHead(upstreamRes.status, outHeaders);
    res.end();
    return;
  }

  let body: Buffer;
  try {
    body = await readBoundedBytes(upstreamRes, MAX_UPSTREAM_MEDIA_BYTES);
  } catch (err) {
    const message = err instanceof UpstreamTooLargeError
      ? `Upstream media response exceeded ${MAX_UPSTREAM_MEDIA_BYTES} byte limit`
      : "Failed to read upstream media response";
    sendJson(res, 502, { error: message });
    return;
  }
  res.writeHead(upstreamRes.status, outHeaders);
  res.end(body);
}

export function createDemoStorefrontServer(options: DemoStorefrontOptions = {}): Server {
  const config = resolveConfig(options);
  const fetchImpl = options.fetchImpl ?? fetch;

  return createServer(async (req, res) => {
    try {
      const rawUrl = req.url ?? "/";
      const queryIndex = rawUrl.indexOf("?");
      const rawPathname = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;

      if (rawPathname === "/health") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          sendJson(res, 405, { error: "Method not allowed" }, { allow: "GET, HEAD" });
          return;
        }
        const payload = JSON.stringify({ ok: true, service: "archway-demo-storefront", apiVersion: config.apiVersion });
        res.writeHead(200, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(req.method === "HEAD" ? undefined : payload);
        return;
      }

      if (rawPathname === "/" || rawPathname === "/index.html") {
        if (req.method !== "GET" && req.method !== "HEAD") {
          sendJson(res, 405, { error: "Method not allowed" }, { allow: "GET, HEAD" });
          return;
        }
        const nonce = randomBytes(16).toString("base64");
        const requestOrigins = resolveBrowserOrigins({
          apiUrl: config.apiUrl,
          publicApiUrl: config.explicitPublicApiUrl,
          adminUrl: config.explicitAdminUrl,
          commercePort: config.commercePort,
          adminPort: config.adminPort,
          storefrontPort: config.storefrontPort,
          codespaces: config.codespaces,
          codespaceName: config.codespaceName,
          codespacesDomain: config.codespacesDomain,
          requestHeaders: req.headers,
        });
        const html = renderStorefrontHtml(
          {
            ...config,
            publicApiUrl: requestOrigins.publicApiUrl,
            adminUrl: requestOrigins.adminUrl,
            rewriteApiOrigins: requestOrigins.rewriteApiOrigins,
          },
          nonce,
        );
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          "content-security-policy": [
            "default-src 'self'",
            `script-src 'nonce-${nonce}'`,
            `style-src 'nonce-${nonce}'`,
            "img-src 'self' https: http: data:",
            "connect-src 'self'",
            "base-uri 'none'",
            "frame-ancestors 'none'",
          ].join("; "),
        });
        res.end(req.method === "HEAD" ? undefined : html);
        return;
      }

      if (rawPathname === "/api/storefront") {
        await handleStorefrontProxy(req, res, config, fetchImpl);
        return;
      }

      if (rawPathname.startsWith("/media/")) {
        await handleMediaProxy(req, res, rawPathname, config, fetchImpl);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "Internal storefront server error" });
      } else {
        res.end();
      }
    }
  });
}

if (import.meta.main) {
  const host = process.env.HOST?.trim() || DEFAULT_HOST;
  const port = Number(process.env.PORT ?? DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error(`Invalid PORT: ${JSON.stringify(process.env.PORT)}`);
  }
  const serverOptions: DemoStorefrontOptions = {
    apiUrl: process.env.ARCHWAY_API_URL,
    publicApiUrl: process.env.ARCHWAY_PUBLIC_API_URL ?? process.env.ARCHWAY_PUBLIC_URL,
    adminUrl: process.env.ADMIN_BASE_URL,
    commercePort: process.env.COMMERCE_PORT,
    adminPort: process.env.ADMIN_PORT,
    storefrontPort: process.env.STOREFRONT_PORT ?? port,
    codespaces: process.env.CODESPACES,
    codespaceName: process.env.CODESPACE_NAME,
    codespacesDomain: process.env.GITHUB_CODESPACES_PORT_FORWARDING_DOMAIN,
    storefrontToken: process.env.ARCHWAY_STOREFRONT_TOKEN,
    apiVersion: process.env.ARCHWAY_API_VERSION,
  };
  const config = resolveConfig(serverOptions);
  const server = createDemoStorefrontServer(serverOptions);
  server.listen(port, host, () => {
    const displayHost = host === "0.0.0.0" ? "127.0.0.1" : host;
    console.log(`Archway Demo Storefront listening on http://${displayHost}:${port}`);
    console.log(`  Storefront GraphQL upstream: ${config.apiUrl}/api/${config.apiVersion}/graphql.json`);
    console.log(`  GraphQL Playground:          ${config.publicApiUrl}/playground`);
    console.log(`  Merchant Admin:              ${config.adminUrl}`);
  });
}
