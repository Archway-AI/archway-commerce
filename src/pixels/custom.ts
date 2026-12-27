// Custom pixels: the merchant's own pixel code, and the optional Google Tag Manager container, run on the checkout and thank-you
// pages in a sandbox. Pure: no database (src/pixels/store.ts stores them, src/pixels/frame-route.ts serves the sandbox).
//
// The sandbox. Each connected pixel runs in its own <iframe sandbox="allow-scripts"> (no allow-same-origin, so the frame's origin is opaque: it can
// read nothing of the page, its cookies or its storage). The frame is a real URL on this server (GET /checkouts/pixels/:orgId/:pixelId), never
// srcdoc or data:, because those inherit the page's policy. Its response carries its own policy (frameCsp): `sandbox allow-scripts`, so it stays
// opaque even when opened on its own; scripts only by hash (the runtime and the wrapped pixel code) or from the pixel's allowed hosts; requests
// and images only to those hosts; no frames, workers or forms. The page talks to the frame over one MessageChannel (assets/pixels.js and
// assets/pixel-runtime.js) and sends it only the fields listed in assets/pixels.js.
//
// Merchant input is hostile until parsed: every host is a lower-case DNS name that this module turns into `https://<host>` itself (an entity, a
// semicolon or a space can never reach a policy), and the code may not close its own <script> element.
import { createHash } from "node:crypto";
import { UserError } from "../admin/input.ts";

export type PixelKind = "custom" | "gtm";
export type PixelStatus = "connected" | "disconnected";

/**
 * What a shopper must have agreed to before the pixel is loaded and sent anything (Shopify's custom pixel "Customer privacy" settings).
 * `permission: "not_required"` still waits for analytics consent here: the pages build no event at all without it (assets/analytics.js).
 * Each purpose that is true must also be granted; marketing also lets the pixel receive the shopper's email, phone and addresses (assets/pixels.js).
 */
export type PixelPrivacy = { permission: "required" | "not_required"; analytics: boolean; marketing: boolean; preferences: boolean; saleOfData: boolean };

/** checkout.gtmContainerId, checkout.gtmServerUrl and checkout.gtmEmitGa4Events of the spec: one container per shop, run inside its own sandbox. */
export type GtmConfig = { containerId: string; serverUrl: string | null; emitGa4Events: boolean };

/** What an owner writes for one pixel. A custom pixel has code and no gtm; the GTM pixel has gtm and no code. */
export type PixelSpec = {
  name: string;
  kind: PixelKind;
  code: string | null;
  gtm: GtmConfig | null;
  privacy: PixelPrivacy;
  /** Hosts (lower-case DNS names) the pixel may load scripts and images from and send requests to. */
  allowedDomains: string[];
  /** Cookie names (or prefixes ending in *) beyond the built-in list that browser.cookie may read and set for this pixel. */
  cookieNames: string[];
};

export const PIXEL_LIMIT = 20;
export const CODE_MAX_CHARS = 100_000;
export const DOMAIN_LIMIT = 25;
export const COOKIE_NAME_LIMIT = 25;
const NAME_MAX = 100;

export const DEFAULT_PRIVACY: PixelPrivacy = Object.freeze({ permission: "required", analytics: true, marketing: true, preferences: false, saleOfData: false });
/** Where GTM loads its script from when the shop has no tagging server. */
export const GTM_HOST = "www.googletagmanager.com";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const DNS_NAME = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})+$`);
/** Names that only resolve inside a network. */
const INTERNAL_SUFFIX = /\.(?:local|localhost|internal|lan|intranet|corp|home|home\.arpa|arpa)$/;

/**
 * A host a pixel may reach: written as `host.example` or `https://host.example` (a trailing / is fine). Lower-case DNS name of two labels or more,
 * punycode for an international name. Refused: a wildcard, any other scheme, a port, a path, credentials, an IP address, localhost and internal names.
 */
export function parseHost(raw: unknown, field = "allowedDomains"): string {
  if (typeof raw !== "string") throw new UserError(400, "Expected a host name such as connect.facebook.net", { field });
  let text = raw.trim().toLowerCase();
  if (text.includes("*")) throw new UserError(400, "A wildcard is not allowed: list each host", { field });
  if (/^[a-z][a-z0-9+.-]*:/.test(text)) {
    if (!text.startsWith("https://")) throw new UserError(400, "Only https hosts are allowed", { field });
    text = text.slice("https://".length).replace(/\/$/, "");
  }
  if (!DNS_NAME.test(text)) throw new UserError(400, "Expected a host name such as connect.facebook.net, with no port, path or address", { field });
  if (/^\d+$/.test(text.slice(text.lastIndexOf(".") + 1))) throw new UserError(400, "An IP address is not allowed", { field });
  if (INTERNAL_SUFFIX.test(text)) throw new UserError(400, "An internal host name is not allowed", { field });
  return text;
}

/** A host stored earlier, checked again where it is used (a policy is built only from hosts that still parse). */
export const isAllowedHost = (host: unknown): host is string => {
  try {
    return parseHost(host) === host;
  } catch {
    return false;
  }
};

/**
 * A cookie the pixel's browser.cookie may never read or set, whatever the owner lists: the consent cookies (a pixel that wrote one would grant
 * consent for every pixel), Archway's own, Shopify's session and consent cookies, Stripe's, and anything named like a session, token or CSRF cookie.
 */
export const isProtectedCookie = (name: string): boolean =>
  /^(?:archway|_archway_cid(?:_server)?$|_cmp_|_tracking_consent|_shopify|__stripe|stripe|__host-|__secure-)/i.test(name) || /(?:session|token|csrf|xsrf|auth|secret|sid$)/i.test(name);

/** An owner's extra cookie name: letters, digits, _ . -, at most 64, or a prefix of at least 3 such characters and a final *. */
function parseCookieName(raw: unknown): string {
  if (typeof raw !== "string" || !/^[A-Za-z0-9_.-]{1,64}\*?$/.test(raw) || (raw.endsWith("*") && raw.length < 4)) {
    throw new UserError(400, "Expected a cookie name, or a prefix of at least 3 characters ending in *", { field: "cookieNames" });
  }
  if (isProtectedCookie(raw.replace(/\*$/, ""))) throw new UserError(400, `${raw} is a protected cookie: pixels may not read or set it`, { field: "cookieNames" });
  return raw;
}

function parseName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || name.length > NAME_MAX || /[\u0000-\u001f\u007f]/.test(name)) throw new UserError(400, `name must be 1 to ${NAME_MAX} characters`, { field: "name" });
  return name;
}

/**
 * The pixel's code. It is put inside a <script> element of the sandbox page, so it may not hold `</script` (which would end the element early) or
 * `<!--` (which changes how the browser reads the rest of the element). Neither changes what JavaScript can do; write "<\/script" in a string.
 * Line ends are stored as \n (lineEnds).
 */
export function parseCode(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw new UserError(400, "code is required", { field: "code" });
  if (raw.length > CODE_MAX_CHARS) throw new UserError(400, `code may be at most ${CODE_MAX_CHARS} characters`, { field: "code" });
  if (raw.includes("\0")) throw new UserError(400, "code may not contain a NUL character", { field: "code" });
  if (/<\/script|<!--/i.test(raw)) throw new UserError(400, 'code may not contain "</script" or "<!--"; write "<\\/script" inside a string', { field: "code" });
  return lineEnds(raw);
}

/** A browser reads \r\n and \r in a page as \n before it hashes a script against the policy, so the hash is taken over the same text. */
const lineEnds = (text: string) => text.replace(/\r\n?/g, "\n");

const bool = (value: unknown, field: string, fallback: boolean): boolean => {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean") throw new UserError(400, `${field} must be true or false`, { field });
  return value;
};

export function parsePrivacy(raw: unknown): PixelPrivacy {
  if (raw === undefined) return { ...DEFAULT_PRIVACY };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new UserError(400, "privacy must be an object", { field: "privacy" });
  const p = raw as Record<string, unknown>;
  const unknown = Object.keys(p).filter((k) => !["permission", "analytics", "marketing", "preferences", "saleOfData"].includes(k));
  if (unknown.length) throw new UserError(400, `Unknown privacy setting: ${unknown[0]}`, { field: "privacy" });
  const permission = p.permission ?? DEFAULT_PRIVACY.permission;
  if (permission !== "required" && permission !== "not_required") throw new UserError(400, "privacy.permission must be required or not_required", { field: "privacy.permission" });
  if (permission === "not_required") return { permission, analytics: false, marketing: false, preferences: false, saleOfData: false };
  return {
    permission,
    analytics: bool(p.analytics, "privacy.analytics", DEFAULT_PRIVACY.analytics),
    marketing: bool(p.marketing, "privacy.marketing", DEFAULT_PRIVACY.marketing),
    preferences: bool(p.preferences, "privacy.preferences", DEFAULT_PRIVACY.preferences),
    saleOfData: bool(p.saleOfData, "privacy.saleOfData", DEFAULT_PRIVACY.saleOfData),
  };
}

export function parseGtm(raw: unknown): GtmConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new UserError(400, "gtm must be an object", { field: "gtm" });
  const g = raw as Record<string, unknown>;
  const unknown = Object.keys(g).filter((k) => !["containerId", "serverUrl", "emitGa4Events"].includes(k));
  if (unknown.length) throw new UserError(400, `Unknown gtm setting: ${unknown[0]}`, { field: "gtm" });
  if (typeof g.containerId !== "string" || !/^GTM-[A-Z0-9]{1,16}$/.test(g.containerId)) throw new UserError(400, "gtm.containerId must look like GTM-XXXXXXX", { field: "gtm.containerId" });
  let serverUrl: string | null = null;
  if (g.serverUrl !== undefined && g.serverUrl !== null && g.serverUrl !== "") {
    if (typeof g.serverUrl !== "string" || !g.serverUrl.trim().toLowerCase().startsWith("https://")) throw new UserError(400, "gtm.serverUrl must be an https address", { field: "gtm.serverUrl" });
    serverUrl = `https://${parseHost(g.serverUrl, "gtm.serverUrl")}`;
  }
  return { containerId: g.containerId, serverUrl, emitGa4Events: bool(g.emitGa4Events, "gtm.emitGa4Events", false) };
}

function list<T>(raw: unknown, field: string, limit: number, parse: (value: unknown) => T): T[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new UserError(400, `${field} must be a list`, { field });
  if (raw.length > limit) throw new UserError(400, `${field} may hold at most ${limit} entries`, { field });
  return [...new Set(raw.map(parse))];
}

const SPEC_KEYS = ["name", "kind", "code", "gtm", "privacy", "allowedDomains", "cookieNames"];

/** One pixel as an owner writes it. `fallback` is the stored pixel a PATCH starts from: a field left out keeps its value. */
export function parsePixelSpec(body: Record<string, unknown>, fallback?: PixelSpec): PixelSpec {
  const unknown = Object.keys(body).filter((k) => !SPEC_KEYS.includes(k) && k !== "expectedVersion" && k !== "status");
  if (unknown.length) throw new UserError(400, `Unknown field: ${unknown[0]}`, { field: unknown[0] });
  const kind = body.kind ?? fallback?.kind ?? "custom";
  if (kind !== "custom" && kind !== "gtm") throw new UserError(400, "kind must be custom or gtm", { field: "kind" });
  if (fallback && kind !== fallback.kind) throw new UserError(400, "kind cannot change: delete the pixel and add a new one", { field: "kind" });
  const has = (key: string) => key in body;
  const spec: PixelSpec = {
    name: has("name") || !fallback ? parseName(body.name) : fallback.name,
    kind,
    code: kind === "custom" ? (has("code") || !fallback ? parseCode(body.code) : fallback.code) : null,
    gtm: kind === "gtm" ? (has("gtm") || !fallback ? parseGtm(body.gtm) : fallback.gtm) : null,
    privacy: has("privacy") || !fallback ? parsePrivacy(body.privacy) : fallback.privacy,
    allowedDomains: has("allowedDomains") || !fallback ? list(body.allowedDomains, "allowedDomains", DOMAIN_LIMIT, (v) => parseHost(v)) : fallback.allowedDomains,
    cookieNames: has("cookieNames") || !fallback ? list(body.cookieNames, "cookieNames", COOKIE_NAME_LIMIT, parseCookieName) : fallback.cookieNames,
  };
  // null is what GET shows for the field the kind does not have, so a document read back is accepted.
  if (kind === "custom" && body.gtm != null) throw new UserError(400, "A custom pixel has code, not gtm", { field: "gtm" });
  if (kind === "gtm" && body.code != null) throw new UserError(400, "The GTM pixel's code is made by Archway from gtm", { field: "code" });
  return spec;
}

/** The hosts a pixel's sandbox may reach: its list, plus GTM's own script host (its tagging server's, when it has one). */
export function effectiveHosts(p: Pick<PixelSpec, "kind" | "gtm" | "allowedDomains">): string[] {
  const own = p.allowedDomains.filter(isAllowedHost);
  if (p.kind !== "gtm" || !p.gtm) return own;
  const gtmHost = p.gtm.serverUrl ? p.gtm.serverUrl.slice("https://".length) : GTM_HOST;
  return [...new Set([...own, ...(isAllowedHost(gtmHost) ? [gtmHost] : [])])];
}

/** JSON that is safe inside a <script> element. */
const scriptJson = (value: unknown) => JSON.stringify(value).replace(/</g, "\\u003c");

/**
 * The GTM pixel's code: Consent Mode v2 defaults (everything denied) pushed before the container loads, then the shopper's own answer, then the
 * container itself, then each checkout event into dataLayer (and GA4's ecommerce events when emitGa4Events is on). It runs in the sandbox like any
 * pixel, so the container's tags reach only the listed hosts and none of the page.
 */
export function gtmCode(gtm: GtmConfig): string {
  const origin = gtm.serverUrl ?? `https://${GTM_HOST}`;
  return `var w = self; w.dataLayer = w.dataLayer || [];
function gtag() { w.dataLayer.push(arguments); }
var g = function (v) { return v === true ? "granted" : "denied"; };
gtag("consent", "default", { ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied", analytics_storage: "denied", functionality_storage: "denied", personalization_storage: "denied", security_storage: "granted", wait_for_update: 500 });
var consent = function (c) { c = c || {}; gtag("consent", "update", { analytics_storage: g(c.analyticsProcessingAllowed), ad_storage: g(c.marketingAllowed), ad_user_data: g(c.marketingAllowed), ad_personalization: g(c.marketingAllowed), functionality_storage: g(c.preferencesProcessingAllowed), personalization_storage: g(c.preferencesProcessingAllowed) }); };
consent(init.customerPrivacy);
customerPrivacy.subscribe("visitorConsentCollected", function (e) { consent(e && e.customerPrivacy); });
w.dataLayer.push({ "gtm.start": Date.now(), event: "gtm.js" });
var s = document.createElement("script"); s.async = true; s.src = ${scriptJson(origin)} + "/gtm.js?id=" + ${scriptJson(gtm.containerId)}; document.head.appendChild(s);
var GA4 = { checkout_started: "begin_checkout", checkout_shipping_info_submitted: "add_shipping_info", payment_info_submitted: "add_payment_info", checkout_completed: "purchase" };
var emitGa4 = ${gtm.emitGa4Events ? "true" : "false"};
analytics.subscribe("all_standard_events", function (event) {
  var c = (event.data && event.data.checkout) || {};
  w.dataLayer.push({ event: event.name, event_id: event.id, client_id: event.clientId, checkout: c });
  if (!emitGa4 || !GA4[event.name]) return;
  var money = function (m) { return m && typeof m.amount === "number" ? m.amount : 0; };
  w.dataLayer.push({ ecommerce: null });
  w.dataLayer.push({ event: GA4[event.name], event_id: event.id, ecommerce: {
    transaction_id: event.name === "checkout_completed" && c.order ? c.order.id : undefined,
    currency: c.currencyCode, value: money(c.totalPrice), tax: money(c.totalTax), shipping: money(c.shippingLine && c.shippingLine.price),
    items: (c.lineItems || []).map(function (l) { var v = l.variant || {}; return { item_id: v.sku || v.id, item_name: l.title, item_variant: v.title, price: money(v.price), quantity: l.quantity }; })
  } });
});`;
}

const sha256 = (text: string) => `'sha256-${createHash("sha256").update(text, "utf8").digest("base64")}'`;

/** The pixel's code wrapped so it runs with Shopify's custom pixel globals once the page has sent `init` (assets/pixel-runtime.js). */
export const wrappedCode = (code: string) => `self.__archwayPixel(function (analytics, browser, init, customerPrivacy) {\n${code}\n});`;

export type FramePixel = Pick<PixelSpec, "kind" | "code" | "gtm" | "allowedDomains"> & { settings?: Record<string, unknown> };

/** The sandbox page of one pixel and the policy it is served with. `runtime` is assets/pixel-runtime.js. */
export function pixelFrame(pixel: FramePixel, runtime: string): { html: string; csp: string } {
  const code = lineEnds(pixel.kind === "gtm" && pixel.gtm ? gtmCode(pixel.gtm) : pixel.code ?? "");
  // Checked again here: a stored value is not trusted to have passed parseCode (a row written by hand, an older rule).
  // Bind settings outside the callback so the pixel's directives and local names are unchanged.
  const wrapped = wrappedCode(code);
  const config = pixel.settings && JSON.stringify(JSON.stringify(pixel.settings)).replaceAll("<", "\\u003c");
  const script = /<\/script|<!--/i.test(code) ? "" : config
    ? `(function (settings) {\n${wrapped}\n})(JSON.parse(${config}));` : wrapped;
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>pixel</title></head><body><script>${runtime}</script>${script ? `<script>${script}</script>` : ""}</body></html>`;
  return { html, csp: frameCsp(effectiveHosts(pixel), [runtime, ...(script ? [script] : [])]) };
}

/** The sandbox's policy: opaque origin, the given scripts by hash, and the hosts for scripts, requests and images; nothing else. */
export function frameCsp(hosts: readonly string[], scripts: readonly string[]): string {
  const sources = hosts.filter(isAllowedHost).map((h) => `https://${h}`);
  const or = (xs: string[]) => (xs.length ? xs.join(" ") : "'none'");
  return [
    "sandbox allow-scripts",
    "default-src 'none'",
    `script-src ${or([...scripts.map(sha256), ...sources])}`,
    `connect-src ${or(sources)}`,
    `img-src ${or(sources)}`,
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'",
  ].join("; ");
}

/**
 * A page's policy with this server's sandbox frames allowed (frame-src 'self'), for a page that has connected pixels. Nothing else changes: the
 * page's own scripts, requests and images stay as they were, so a pixel's hosts never reach the page that holds the payment form.
 */
export function withPixelFrames(csp: string): string {
  const parts = csp.split("; ");
  const at = parts.findIndex((p) => p.startsWith("frame-src "));
  if (at < 0) return [...parts, "frame-src 'self'"].join("; ");
  const sources = parts[at].split(" ").slice(1).filter((s) => s !== "'none'");
  if (!sources.includes("'self'")) parts[at] = `frame-src 'self' ${sources.join(" ")}`.trim();
  return parts.join("; ");
}

/** What the checkout and thank-you pages carry for each connected pixel (data-pixels): its frame's address and what it needs consent for. */
export type PagePixel = { id: string; src: string; privacy: Omit<PixelPrivacy, "permission">; cookieNames: string[] };

export const frameSrc = (orgId: string, pixelId: string) => `/checkouts/pixels/${orgId}/${pixelId}`;

export const pagePixel = (orgId: string, p: { id: string; privacy: PixelPrivacy; cookieNames: string[] }): PagePixel => ({
  id: p.id,
  src: frameSrc(orgId, p.id),
  privacy: { analytics: p.privacy.analytics, marketing: p.privacy.marketing, preferences: p.privacy.preferences, saleOfData: p.privacy.saleOfData },
  cookieNames: p.cookieNames.filter((n) => !isProtectedCookie(n.replace(/\*$/, ""))),
});

/** The page's data-pixels: the shop's name and currency (Shopify's init.data.shop) and its connected pixels. */
export type PagePixels = { shop: { name: string; currencyCode: string }; pixels: PagePixel[] };

/** A stored privacy value, parsed again; one that no longer parses asks for every purpose (fail closed: the pixel runs only with full consent). */
export function storedPrivacy(raw: unknown): PixelPrivacy {
  try {
    return parsePrivacy(raw);
  } catch {
    return { permission: "required", analytics: true, marketing: true, preferences: true, saleOfData: true };
  }
}
