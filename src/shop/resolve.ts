import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { ignoredReason, readShopSettings, sealedOf, settingsFromEnv, shopSettingsFrom } from "./settings.ts";
import { shopDeksFor } from "./shop-keys.ts";
import type { ShopSettings } from "./settings.ts";
import { findOrgByStorefrontToken } from "../catalog/port.ts";
import { withTx, type Db, type Queryable } from "../db/client.ts";
import { cartOrgs, checkoutHandleOrg, checkoutSessionOrgs, domainShop } from "../db/preorg.ts";
import { withOrg } from "../db/org-scope.ts";
import { signedOut } from "../governance/session-revocations.ts";
import { prepared } from "../db/prepared.ts";
import { shops } from "../db/schema.ts";
import { parse as parseCookie } from "hono/utils/cookie";
import { oauthCredential } from "../customer/http.ts";
import { looksLikeAppToken } from "../apps/secrets.ts";
import { findAppByClientId, resolveAppToken } from "../apps/store.ts";
import type { ShopHint } from "../apps/store.ts";
import { hasBearer } from "../http/bearer.ts";
import { findClient, principalOf } from "../customer/store.ts";
import type { Principal } from "../customer/store.ts";
import { COOKIE, sessionClaim, sessionValid } from "../orders/session.ts";
import { MAX_BODY_BYTES, MAX_CHECKOUT_BEACON_BYTES, MAX_CONSENT_BYTES } from "../collect/validate.ts";
import type { SharedToken } from "../governance/auth.ts";
import { accessForAnyOrgKey, accessForKey, personById, personForSignIn } from "../governance/keys.ts";
import type { Scope } from "../governance/keys.ts";
import type { Actor } from "../governance/port.ts";

export type Via = "appToken" | "appClient" | "storefrontToken" | "customerSession" | "oauthClient" | "staffKey" | "adminPage" | "shippingWebhook" | "stripeWebhook" | "deploymentShop" | "capability" | "host";
type StaffAccess = { kind: "key"; actor: Actor; scopes: Scope[] };

// Tests listen here to learn which kind a request used. Nothing listens in production.
let listener: ((via: Via) => void) | undefined;
/** Calls `on` with the kind of every resolution made until the returned function is called. */
export function observeResolutions(on: (via: Via) => void): () => void {
  listener = on;
  return () => { listener = undefined; };
}
const used = (via: Via) => listener?.(via);

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** The org a Storefront access token belongs to, or null (also for no token). */
export async function resolveByStorefrontToken(db: Db, token: string | null | undefined): Promise<string | null> {
  used("storefrontToken");
  const selected = await storefrontShop(db, token);
  return selected.kind === "shop" ? selected.orgId : null;
}

/** The customer, and so the org, a Customer Account access token belongs to, or null. */
export async function resolveByCustomerSession(db: Db, token: string | null | undefined, now: Date): Promise<Principal | null> {
  used("customerSession");
  return token ? principalOf(db, token, now) : null;
}

/** The Customer Account client (which names its org) with this client id, or undefined. */
export async function resolveByOAuthClient(db: Db, clientId: string | null | undefined) {
  used("oauthClient");
  return clientId ? findClient(db, clientId) : undefined;
}

/**
 * The actor a bearer credential stands for in the org the URL names, or null. A person's or an agent's key counts only for the org it belongs
 * to; the shared admin token counts only for the one shop it is bound to (ARCHWAY_ADMIN_TOKEN_ORG) and stands for no one in particular.
 */
export async function resolveByStaffKey(db: Queryable, orgIdInPath: string, authorization: string | undefined, shared: { token?: string; orgId?: string; writes?: boolean } | undefined,
  opts: { anyOrg?: boolean } = {}): Promise<{ kind: "shared"; orgId: string; writes: boolean } | StaffAccess | null> {
  used("staffKey");
  const orgId = orgIdInPath.toLowerCase();
  // The shared admin token is bound to one shop: on any other shop's path it is no credential at all.
  // `anyOrg` (GET /admin/v1/me, whose path names no shop): a key counts in the org that owns it, the shared token in the shop it is bound to.
  if (/^Bearer cmplat_/i.test(authorization ?? "")) return null;
  const bound = shared?.orgId?.toLowerCase();
  if (hasBearer(authorization, shared?.token)) return bound && (orgId === bound || (opts.anyOrg && !orgId)) ? { kind: "shared", orgId: bound, writes: !!shared!.writes } : null;
  const given = /^Bearer ([^\s,]+)$/i.exec(authorization ?? "")?.[1];
  const access = !given ? null : UUID.test(orgId) ? await accessForKey(db, orgId, given) : opts.anyOrg && !orgId ? await accessForAnyOrgKey(db, given) : null;
  return access ? { kind: "key", actor: access.actor, scopes: access.scopes } : null;
}

/**
 * The app (and so the shop) a client id belongs to, or undefined. The install and token routes name their shop this way. A platform app's client id
 * is shared by the shops that installed it (GR-19), so for one the request's host or its `shop` parameter must name the shop as well.
 */
export async function resolveByAppClient(db: Db, clientId: string | null | undefined, hint: ShopHint = {}) {
  used("appClient");
  return findAppByClientId(db, clientId, hint);
}

/** The grant an app's access token stands for (its installation, its scopes, its shop), or null. */
export async function resolveByAppToken(db: Db, token: string | null | undefined) {
  used("appToken");
  return token && looksLikeAppToken(token) ? resolveAppToken(db, token) : null;
}

export async function adminSessionPerson(db: Db, cookie: string | undefined, now: number) {
  const claim = sessionClaim(cookie, now);
  if (!claim || !UUID.test(claim.orgId) || !UUID.test(claim.id)) return null;
  const person = await personById(db, claim.orgId, claim.id, new Date(now));
  if (!person || !sessionValid(cookie, person, now)) return null;
  if (await withOrg(person.orgId, () => signedOut(db, person.orgId, claim.sid))) return null;
  return { ...person, sid: claim.sid, expiresAt: claim.expires * 1000 };
}

export async function adminSignInPerson(db: Db, key: string, hostname: string, now: Date) {
  const person = await personForSignIn(db, key, now);
  if (!person) return null;
  const domain = await verifiedDomain(db, hostname);
  if (domain && domain.orgId !== person.orgId) return null;
  return await activeShop(db, person.orgId) ? person : null;
}

/** A signed-in staff member may open only the active shop their session names. */
export async function resolveAdminPageShop(db: Db, asked: string | undefined) {
  used("adminPage");
  return activeShop(db, asked);
}

const activeShopRow = prepared<[orgId: string], { orgId: string; name: string }>("shop_active_by_org",
  sql`select s.org_id as "orgId", s.name from base.cm__shops s where s.org_id = $1 and s.disabled_at is null`);

async function activeShop(db: Db, orgId: string | undefined | null) {
  if (!orgId || !UUID.test(orgId)) return undefined;
  const [shop] = await activeShopRow(db, orgId);
  return shop;
}

export async function resolveShippingWebhookShop(db: Db, orgId: string) {
  used("shippingWebhook");
  return (await activeShop(db, orgId))?.orgId ?? null;
}

/** A legacy endpoint is explicitly pinned by migration to the original shop. */
export async function resolveStripeWebhookShop(db: Db, name?: string): Promise<string | null> {
  used("stripeWebhook");
  const target = name === undefined ? eq(shops.legacyStripeWebhook, true)
    : UUID.test(name) ? or(eq(shops.orgId, name), eq(shops.handle, name)) : eq(shops.handle, name);
  const rows = await db.select({ orgId: shops.orgId }).from(shops).where(and(target, isNull(shops.disabledAt))).limit(2);
  return rows.length === 1 ? rows[0].orgId : null;
}

export async function resolveCheckoutHandleShop(db: Db, handle: string, orgId?: string): Promise<string | null> {
  used("capability");
  if (!/^[a-f0-9]{64}$/.test(handle)) return null;
  return await checkoutHandleOrg(db, handle, orgId) ?? null;
}

function developmentShop(): string | undefined {
  return process.env.NODE_ENV === "development" && process.env.VERCEL_ENV !== "production" && process.env.ARCHWAY_ENV !== "production"
    ? process.env.ARCHWAY_SHOP_ORG_ID : undefined;
}

/** A storefront credential takes precedence over a host. A known host can only serve its own shop. */
export async function resolveDeploymentShop(db: Db, opts: { orgId?: string; token?: string | null; hostname?: string } = {}): Promise<string | null> {
  used("deploymentShop");
  if (opts.token != null) {
    const selected = await storefrontShop(db, opts.token, opts.hostname);
    return selected.kind === "shop" ? selected.orgId : null;
  }
  const domain = opts.hostname ? await verifiedDomain(db, opts.hostname) : undefined;
  const requested = opts.orgId ?? domain?.orgId ?? developmentShop();
  if (domain && (domain.disabledAt || domain.orgId !== requested)) return null;
  return (await activeShop(db, requested))?.orgId ?? null;
}

/**
 * The shop a verified custom domain names. An IP address is never one: the only way a domain is bound (cm.shop.domain_set, domainInput in
 * executors.ts) refuses an IP literal, so a request to the engine's own address (127.0.0.1, [::1], a pod's IP) is answered without a lookup.
 */
async function verifiedDomain(db: Db, hostname: string) {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || isIP(host.replace(/^\[(.*)\]$/, "$1")) !== 0) return undefined;
  return domainShop(db, host);
}

/** Only the same read request can reuse a verified key. Writes recheck credentials at dispatch. */
export function staffKeyAnswer(req: Request, access: StaffAccess) {
  if (req.method !== "GET" && req.method !== "HEAD") return;
  return {
    via: "staffKey" as const,
    accessFor: (request: Request, orgId: string) => request === req && orgId === access.actor.orgId ? access : undefined,
  };
}

/** How the router chose a request's shop, when a route asks the same question again: that route takes the answer instead (`routedShopOf`). */
export type ShopAnswer = { via: "storefrontToken" } | { via: "stripeWebhook"; name: string | undefined } | { via: "sitemap" }
  | NonNullable<ReturnType<typeof staffKeyAnswer>>;
/** What the router learnt of the request's shop: how it chose it, and the brand fields read when routing a checkout page. */
export type RoutedShop = { orgId: string; answer?: ShopAnswer; brand?: { name: string; wide: string | null; square: string | null } };
const routedShop = Symbol("routed shop");
/** The env the router dispatches a request with, carrying what it learnt of the shop (none: the env as it is). */
export const withRoutedShop = (env: unknown, shop: RoutedShop) =>
  shop.answer || shop.brand ? Object.assign({}, env, { [routedShop]: { orgId: shop.orgId, answer: shop.answer, brand: shop.brand } }) : env;
/** What the router learnt of the request's shop, if it said (withRoutedShop). */
export const routedShopOf = (env: unknown): RoutedShop | undefined => (env as { [routedShop]?: RoutedShop } | undefined)?.[routedShop];

export type RequestedShop =
  | { kind: "shop"; orgId: string; publicSettings?: ShopSettings; catalogVersion?: string }
  | { kind: "shopless" }
  | { kind: "refused"; status: 401 | 404 | 413 };
/** requestShop's answer with what the router learnt on the way, for the routes (withRoutedShop). */
export type RoutedRequest = Exclude<RequestedShop, { kind: "shop" }>
  | (Extract<RequestedShop, { kind: "shop" }> & RoutedShop & { adminSettings?: ShopSettings });

type RoutingOptions = { shared?: SharedToken; catalog?: boolean };

const refused = (status: 401 | 404 | 413): RequestedShop => ({ kind: "refused", status });

async function storefrontShop(db: Db, token: string | null | undefined, hostname?: string, includePublicSettings = false, catalog = false): Promise<RequestedShop> {
  if (!token) return refused(401);
  const match = await findOrgByStorefrontToken(db, sha256(token), hostname?.toLowerCase().replace(/\.$/, ""), catalog);
  if (!match) return refused(401);
  if (match.domainOrgId && match.domainOrgId !== match.orgId) return refused(404);
  if (!includePublicSettings) return { kind: "shop", orgId: match.orgId };
  // The public part of the shop's URLs: what a cart's checkout address is built from. A name the shop did not set is left out.
  // The same rule as expandSettings (ignoredReason): an address that is not text or does not parse as http(s) is left out, as the engine path leaves it out.
  const urls = Object.fromEntries(Object.entries({
    publicUrl: match.publicUrl, storefrontOrigin: match.storefrontOrigin, storefrontUrl: match.storefrontUrl, checkoutUrl: match.checkoutUrl,
  }).filter(([name, v]) => ignoredReason(`urls.${name}`, v) === null)) as ShopSettings["urls"];
  return { kind: "shop", orgId: match.orgId, catalogVersion: match.catalogVersion, publicSettings: { ...settingsFromEnv({}), urls } };
}

/** Read a routing hint without consuming the request that the handler will authenticate. */
async function routingBody(req: Request, maxBytes: number): Promise<string | null> {
  if (Number(req.headers.get("content-length")) > maxBytes) return null;
  const reader = req.clone().body?.getReader();
  if (!reader) return "";
  let size = 0;
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks).toString("utf8");
    size += value.byteLength;
    if (size > maxBytes) { void reader.cancel(); return null; }
    chunks.push(value);
  }
}

function jsonField(encoded: string | null | undefined, field: string): string | undefined {
  if (!encoded || encoded.length > 8192) return undefined;
  try {
    const value = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"))?.[field];
    return typeof value === "string" ? value : undefined;
  } catch { return undefined; }
}

/** The largest checkout page JSON body the router reads for its proof (the Adyen return's cap; the grant's handler caps lower). */
const PAGE_PROOF_BYTES = 16 * 1024;

/** The proof a checkout page's JSON body names its checkout by: exactly one of the cart's key or a well-formed checkout handle. */
function pageProof(raw: string | null): { key: string } | { handle: string } | null {
  if (raw === null) return null;
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return null; }
  if (!body || typeof body !== "object") return null;
  const { key, h } = body as { key?: unknown; h?: unknown };
  const hasKey = typeof key === "string" && key !== "" && key.length <= 255;
  const hasHandle = typeof h === "string" && /^[a-f0-9]{64}$/.test(h);
  if (hasKey === hasHandle || (h !== undefined && !hasHandle) || (key !== undefined && !hasKey)) return null;
  return hasKey ? { key: key as string } : { handle: h as string };
}

const APPLE_FILE = "/.well-known/apple-developer-merchantid-domain-association";

/** The first host of X-Forwarded-Host, lower case, without a port: the host the shopper typed, as the closest proxy reports it. */
function forwardedHost(req: Request): string {
  return (req.headers.get("x-forwarded-host") ?? "").split(",")[0].trim().toLowerCase().replace(/:\d+$/, "");
}

/** Choose configuration before dispatch. Signatures, sessions, scopes and approvals are still enforced by their handlers. */
export async function requestShop(db: Db, req: Request, options: RoutingOptions = {}): Promise<RequestedShop> {
  const routed = await routeRequest(db, req, options);
  if (routed.kind !== "shop") return routed;
  const { answer: _answer, brand: _brand, adminSettings: _settings, ...shop } = routed;
  return shop;
}

/** requestShop, keeping what it learnt of the shop on the way: the router passes it to the routes (withRoutedShop). */
export async function routeRequest(db: Db, req: Request, options: RoutingOptions & { prepareAdmin?: boolean } = {}): Promise<RoutedRequest> {
  const url = new URL(req.url);
  const path = url.pathname;
  const q = url.searchParams;
  const express = /^\/checkout\/express\/(config|quote|session)$/.test(path);
  if (req.method === "POST" && /^\/webhooks\/(?:stripe\/connect|paypal\/partner)(?:\/(test|live))?$/.test(path)) return { kind: "shopless" };
  if (req.method === "POST" && /^\/webhooks\/shipping\/platform\/[^/]+$/.test(path)) return { kind: "shopless" };
  if (/^\/checkouts\/cn\/[^/]+\/3ds$/.test(path) || path === "/health" || path.startsWith("/internal/") || path.startsWith("/checkout-assets/")
    || path.startsWith("/admin/v1/platform/") || /^\/admin\/sign-(in|out)$/.test(path)
    || (req.method === "OPTIONS" && !express) || (path === "/api/ucp/mcp" && ["GET", "HEAD"].includes(req.method))
    || ((path.startsWith("/cart/") || path.startsWith("/buy/") || path === "/checkout") && !["GET", "HEAD"].includes(req.method))
    || (req.method === "POST" && /^\/checkouts\/cn\/[^/]+(?:\/discount)?$/.test(path))) return { kind: "shopless" };

  const graphql = /^\/api\/[^/]+\/graphql\.json$/.test(path);
  const feed = path.startsWith("/feeds/");
  const headerToken = req.headers.get("X-Shopify-Storefront-Access-Token") ?? req.headers.get("Shopify-Storefront-Private-Token");
  // An agent's ACP request names its shop by the storefront token, as a Bearer credential or in the Storefront headers.
  const acp = path.startsWith("/api/acp/");
  if (graphql || feed || acp || (path === "/api/collect" && headerToken !== null)) {
    used("storefrontToken");
    const bearer = acp ? /^Bearer\s+([^\s,]+)$/i.exec(req.headers.get("authorization") ?? "")?.[1] : undefined;
    const token = bearer ?? headerToken ?? (feed ? q.get("token") : null);
    return storefrontShop(db, token, url.hostname, graphql, graphql && options.catalog);
  }
  // Behind a proxy (the shop's own domain forwards checkout paths here) the request names the API's host, and the shopper's host arrives as
  // X-Forwarded-Host. Only the Apple Pay file may take its shop from it: the file is public and carries no credential, and Apple checks it on
  // the shop's domain. Every other route learns its shop from a credential, a capability or the host itself.
  const domain = (await verifiedDomain(db, url.hostname))
    ?? (path === APPLE_FILE ? await verifiedDomain(db, forwardedHost(req)) : undefined);
  if (domain?.disabledAt) return refused(404);
  const authorization = req.headers.get("authorization") ?? undefined;
  let orgId: string | undefined | null;
  let failStatus: 401 | 404 = 404;
  let answer: ShopAnswer | undefined;
  let checkoutPage = false;
  if (path.startsWith("/admin/v1/")) {
    const asked = /^\/admin\/v1\/orgs\/([^/]+)/.exec(path)?.[1] ?? "";
    const resolveStaff = async (reader: Queryable): Promise<RoutedShop | undefined> => {
      const key = await resolveByStaffKey(reader, asked, authorization, options.shared, { anyOrg: path === "/admin/v1/me" });
      if (!key) return;
      return key.kind === "key" ? { orgId: key.actor.orgId, answer: staffKeyAnswer(req, key) } : { orgId: key.orgId };
    };
    // Read settings only after authentication. Their active-shop join also supplies the routing check.
    if (options.prepareAdmin && authorization && req.method === "GET" && UUID.test(asked)
      && /^\/admin\/v1\/orgs\/[^/]+\/products(?:\/[^/]+)?$/.test(path)) {
      return withTx(db, async (tx): Promise<RoutedRequest> => {
        const staff = await resolveStaff(tx);
        if (!staff) return refused(401);
        if (domain && domain.orgId !== staff.orgId) return refused(404);
        const rows = await readShopSettings(tx, staff.orgId);
        if (!rows.length) return refused(404);
        return { kind: "shop", ...staff, adminSettings: shopSettingsFrom(db, staff.orgId, rows, await shopDeksFor(tx, staff.orgId, sealedOf(rows))) };
      }, { orgId: asked, accessMode: "read only" });
    }
    const staff = await resolveStaff(db);
    orgId = staff?.orgId;
    answer = staff?.answer;
    failStatus = 401;
  } else if (/^\/admin\/api\/[^/]+\/(graphql\.json|webhooks\.json|webhooks\/[^/]+)$/.test(path)) {
    // The Admin GraphQL endpoint and the REST webhook routes (src/admin-graphql/webhooks-rest.ts) take the same credentials.
    const accessToken = req.headers.get("x-shopify-access-token")?.trim();
    if (accessToken && looksLikeAppToken(accessToken)) orgId = (await resolveByAppToken(db, accessToken))?.orgId;
    else {
      const key = await resolveByStaffKey(db, "", accessToken ? `Bearer ${accessToken}` : undefined, options.shared, { anyOrg: true });
      orgId = key?.kind === "key" ? key.actor.orgId : key?.orgId;
    }
    failStatus = 401;
  } else if (path === "/admin/oauth/authorize" || path === "/admin/oauth/access_token") {
    // An app names its shop by its client id (unique across shops); the handler checks the secret, the redirect address and the signed-in owner.
    let clientId = q.get("client_id");
    let shopParam = q.get("shop");
    if (req.method === "POST") {
      const raw = await routingBody(req, 16384);
      if (raw === null) return refused(413);
      try {
        const json = req.headers.get("content-type")?.includes("application/json");
        const parsed = json ? JSON.parse(raw) : undefined;
        const form = json ? undefined : new URLSearchParams(raw);
        clientId = json ? String(parsed?.client_id ?? "") : form!.get("client_id");
        shopParam = json ? (typeof parsed?.shop === "string" ? parsed.shop : null) : form!.get("shop");
      } catch { clientId = null; shopParam = null; }
    }
    // A platform app's client id names no one shop: the host or the `shop` parameter names it (src/apps/store.ts platformRequestShop).
    orgId = (await resolveByAppClient(db, clientId, { host: url.hostname, shop: shopParam }))?.orgId;
    failStatus = path === "/admin/oauth/authorize" ? 404 : 401;
  } else if (path === "/admin/oauth/access_scopes.json" || path === "/admin/api_permissions/current.json") {
    const token = req.headers.get("x-shopify-access-token")?.trim();
    orgId = (await resolveByAppToken(db, token))?.orgId;
    failStatus = 401;
  } else if (/^\/admin\/orders(?:\/|$)/.test(path)) {
    used("adminPage");
    const cookie = parseCookie(req.headers.get("cookie") ?? "", COOKIE)[COOKIE];
    const person = await adminSessionPerson(db, cookie, Date.now());
    if (!person) return { kind: "shopless" }; // The page presents its sign-in form.
    orgId = person.orgId;
  } else if (/^\/webhooks\/payments\/[^/]+\/[^/]+$/.test(path)) {
    const [, , , provider, name] = path.split("/");
    if (!["stripe", "braintree", "adyen", "nmi", "authorizenet"].includes(provider)) return refused(404);
    orgId = await resolveStripeWebhookShop(db, name);
    answer = { via: "stripeWebhook", name };
  } else if (/^\/webhooks\/fraud\/[^/]+\/[^/]+$/.test(path)) {
    const [, , , provider, name] = path.split("/");
    if (!["signifyd", "nofraud"].includes(provider)) return refused(404);
    orgId = await resolveStripeWebhookShop(db, name);
    answer = { via: "stripeWebhook", name };
  } else if (/^\/webhooks\/shipping\/[^/]+\/[^/]+$/.test(path)) {
    orgId = await resolveShippingWebhookShop(db, path.split("/")[4]);
  } else if (/^\/webhooks\/(?:stripe(?:\/[^/]+)?|paypal\/[^/]+)$/.test(path)) {
    const name = path.split("/")[3];
    orgId = await resolveStripeWebhookShop(db, name);
    answer = { via: "stripeWebhook", name };
  } else if (req.method === "POST" && /^\/checkouts\/cn\/[^/]+\/confirm$/.test(path)) {
    used("capability");
    const encoded = await routingBody(req, PAGE_PROOF_BYTES);
    if (encoded === null) return refused(413);
    let key: unknown;
    try { key = JSON.parse(encoded)?.key; } catch { return refused(404); }
    if (typeof key === "string" && key) {
      const candidates = await cartOrgs(db, path.split("/")[3], sha256(key), domain?.orgId);
      orgId = candidates.length === 1 ? candidates[0] : undefined;
    }
  } else if ((req.method === "POST" && /^\/checkouts\/cn\/[^/]+\/tip$/.test(path)) || /^\/(?:checkout\/|checkouts\/cn\/)[^/]+$/.test(path) || (path === "/checkout" && q.has("token") && q.has("key"))) {
    used("capability");
    checkoutPage = true;
    const key = q.get("key");
    const handle = q.get("h");
    // Both proofs at once: the page refuses the link (400) and reads nothing, so nothing names a shop.
    if (q.has("key") && q.has("h") && path.startsWith("/checkouts/cn/")) return { kind: "shopless" };
    if (key) {
      const token = path === "/checkout" ? q.get("token")! : req.method === "POST" ? path.split("/")[3] : path.slice(path.lastIndexOf("/") + 1);
      const candidates = await cartOrgs(db, token, sha256(key), domain?.orgId);
      orgId = candidates.length === 1 ? candidates[0] : undefined;
    } else if (handle !== null && path.startsWith("/checkouts/cn/")) {
      // Adyen's redirect return names the checkout by its random handle, never the cart's key (src/checkout/adyen.ts adyenReturnUrl). The
      // handler still requires the cart token and that handle to name one open Adyen checkout.
      orgId = await resolveCheckoutHandleShop(db, handle, domain?.orgId);
    }
  } else if (req.method === "POST" && /^\/checkouts\/cn\/[^/]+\/(?:grant|3ds-start|adyen-confirm)$/.test(path)) {
    // The page's client grant and Adyen's redirect return: the body's cart key (or the Adyen checkout's handle) names the shop, like the page's own
    // query string. A body that names no proof goes to the handler unbound, which answers 403, 415, 413 or 400 in its own order and reads nothing.
    used("capability");
    const proof = pageProof(await routingBody(req, PAGE_PROOF_BYTES));
    if (!proof) return { kind: "shopless" };
    let token: string;
    try { token = decodeURIComponent(path.split("/")[3]); } catch { return refused(404); }
    if ("key" in proof) {
      const candidates = await cartOrgs(db, token, sha256(proof.key), domain?.orgId);
      orgId = candidates.length === 1 ? candidates[0] : undefined;
    } else {
      orgId = await resolveCheckoutHandleShop(db, proof.handle, domain?.orgId);
    }
  } else if (path === "/orders/thanks" || path === "/orders/status" || path === "/checkouts/blocks" || path === "/checkouts/collect") {
    used("capability");
    let id = q.get("session_id");
    if (path === "/checkouts/blocks" || path === "/checkouts/collect") {
      // The session selects the shop. Each handler still checks the action or analytics beacon.
      const body = await routingBody(req, path === "/checkouts/blocks" ? 8192 : MAX_CHECKOUT_BEACON_BYTES);
      if (body === null) return refused(413);
      try { id = JSON.parse(body)?.sessionId; } catch { return refused(404); }
      if (typeof id !== "string" || id.length > 255) return refused(404);
    }
    const handle = q.get("checkout_handle");
    if (handle !== null) {
      if (id) return refused(404);
      orgId = await resolveCheckoutHandleShop(db, handle, domain?.orgId);
    } else if (id) {
      const candidates = await checkoutSessionOrgs(db, id, domain?.orgId);
      orgId = candidates.length === 1 ? candidates[0] : undefined;
    }
  } else if (path.startsWith("/orders/status/")) {
    used("capability");
    orgId = path.split("/")[3];
  } else if (/^\/content\/preview\/[^/]+$/.test(path)) {
    // An editor's preview link: the shop in the path is a routing hint; the preview handler finds the document only by an unexpired
    // token stored for that shop.
    used("capability");
    orgId = path.split("/")[3];
  } else if (/^\/checkouts\/pixels\/[^/]+\/[^/]+$/.test(path)) {
    // A custom pixel's sandbox page: the path names the shop and the pixel, whose code is public (every shopper's browser runs it).
    used("capability");
    orgId = path.split("/")[3];
  } else if (/^\/media\/[^/]+\/[^/]+$/.test(path)) {
    // An uploaded file: its org-scoped generated filename names the shop.
    used("capability");
    orgId = path.split("/")[2];
  } else if (/^\/account\/returns(?:\/|$)/.test(path)) {
    // The returns portal. The lookup names its shop the way a cart permalink does. A submit carries the token the lookup sealed:
    // its org is a routing hint only, and the handler checks the seal and its expiry before it reads anything.
    if (path === "/account/returns" || path === "/account/returns/lookup" || path === "/account/returns/api/lookup") {
      used("deploymentShop");
      orgId = q.get("orgId") ?? domain?.orgId ?? developmentShop();
    } else if (path === "/account/returns/submit" || path === "/account/returns/api/request") {
      used("capability");
      const body = await routingBody(req, MAX_BODY_BYTES);
      if (body === null) return refused(413);
      let token: string | null = null;
      if (req.headers.get("content-type")?.includes("application/json")) {
        try { const raw = JSON.parse(body); token = typeof raw?.portalToken === "string" ? raw.portalToken : null; } catch { /* The route answers a body that is not JSON. */ }
      } else {
        token = new URLSearchParams(body).get("token");
      }
      orgId = jsonField(token?.split(".")[0], "orgId");
    } else return refused(404);
  } else if (/^\/\d+\/account\/customer\/api\/(?:[^/]+\/graphql|returns(?:\/orders\/[^/]+)?)$/.test(path)) {
    orgId = (await resolveByCustomerSession(db, authorization?.replace(/^Bearer\s+/i, "").trim(), new Date()))?.orgId;
    failStatus = 401;
  } else if (path === "/customer/api/mcp" && req.method === "POST") {
    // The Customer Accounts MCP server: the shop is the one the access token belongs to, as for the Customer Account GraphQL API above.
    orgId = (await resolveByCustomerSession(db, authorization?.replace(/^Bearer\s+/i, "").trim(), new Date()))?.orgId;
    failStatus = 401;
  } else if (/^\/\.well-known\/(customer-account-api|openid-configuration|oauth-protected-resource(\/customer\/api\/mcp)?|oauth-authorization-server\/authentication\/\d+)$/.test(path)) {
    // Discovery documents for agents: public, and the shop is the one the verified host (or the deployment's only shop) names.
    used("deploymentShop");
    orgId = domain?.orgId ?? developmentShop();
  } else if (/^\/authentication\/\d+\//.test(path)) {
    const action = path.split("/").slice(3).join("/");
    if (action.startsWith(".well-known/")) {
      used("host");
      orgId = domain?.orgId ?? developmentShop();
    } else if (action.startsWith("login/")) {
      used("capability");
      let ctx = q.get("ctx");
      if (req.method === "POST") {
        const body = await routingBody(req, 16384);
        if (body === null) return refused(413);
        ctx = new URLSearchParams(body).get("ctx");
      }
      // A routing hint only. oauthRoutes checks the HMAC and expiry before accepting this envelope.
      orgId = jsonField(ctx?.split(".")[0], "org");
    } else {
      let clientId = q.get("client_id");
      if (action === "oauth/token" || action === "oauth/revoke") {
        const body = await routingBody(req, 16384);
        if (body === null) return refused(413);
        const form = req.headers.get("content-type")?.includes("application/x-www-form-urlencoded")
          ? new URLSearchParams(body) : new URLSearchParams();
        clientId = oauthCredential(authorization, { client_id: form.get("client_id") ?? undefined }).clientId;
      } else if (action === "logout") {
        clientId = jsonField(q.get("id_token_hint")?.split(".")[1], "aud") ?? null;
      }
      orgId = (await resolveByOAuthClient(db, clientId))?.orgId;
    }
  } else {
    const beacon = path === "/api/consent" || path === "/api/collect" || path === "/.well-known/shopify/fec/produce";
    const permalink = path.startsWith("/cart/") || path.startsWith("/buy/");
    const hydrogen = permalink || path === "/checkout" || express || path === APPLE_FILE;
    const sitemap = path === "/sitemap.xml" || /^\/sitemap_[a-z]+_[0-9]+\.xml$/.test(path);
    if (!(beacon || hydrogen || sitemap || path === "/.well-known/ucp" || path === "/.well-known/acp.json" || path === "/api/ucp/mcp")) return refused(404);
    const acceptsToken = beacon || path === "/api/ucp/mcp";
    let token = acceptsToken ? headerToken : null;
    if (beacon && token === null) {
      const body = await routingBody(req, path === "/api/consent" ? MAX_CONSENT_BYTES : MAX_BODY_BYTES);
      if (body === null) return refused(413);
      try { const raw = JSON.parse(body); if (typeof raw?.token === "string") token = raw.token; } catch { /* The route validates the batch. */ }
    }
    if (path === "/api/collect") {
      failStatus = 401;
      orgId = await resolveByStorefrontToken(db, token);
    } else {
      used(permalink || sitemap || path === "/api/ucp/mcp" || beacon ? "deploymentShop" : "host");
      if (token !== null) {
        const selected = await storefrontShop(db, token, url.hostname);
        return selected.kind === "shop" && path === "/api/ucp/mcp" ? { ...selected, answer: { via: "storefrontToken" } } : selected;
      }
      orgId = domain?.orgId ?? developmentShop();
      if (sitemap) {
        answer = { via: "sitemap" };
        if (domain) return { kind: "shop", orgId: domain.orgId, answer };
      }
    }
  }
  if (!orgId) return refused(failStatus);
  if (domain && domain.orgId !== orgId) return refused(404);
  if (checkoutPage) {
    // The active-shop check can also supply the checkout header without a second shop read.
    const [brand] = await db.select({ name: shops.name, wide: shops.brandLogoUrl, square: shops.brandSquareLogoUrl })
      .from(shops).where(and(eq(shops.orgId, orgId), isNull(shops.disabledAt)));
    return brand ? { kind: "shop", orgId, brand } : refused(404);
  }
  const shop = await activeShop(db, orgId);
  return shop ? { kind: "shop", orgId: shop.orgId, ...(answer ? { answer } : {}) } : refused(404);
}
