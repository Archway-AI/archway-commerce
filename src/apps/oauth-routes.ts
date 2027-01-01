// How an app gets its access token, the way Shopify's apps do (shopify.dev, "Authorization code grant" and "Token exchange"), at the shop's own address:
//   GET  /admin/oauth/authorize          the merchant is sent here by the app. Not signed in: the sign-in form. Signed in: the consent screen (or, when
//                                        the app already holds every scope asked for, straight back to the app).
//   POST /admin/oauth/authorize          the consent form: Install runs cm.app.install as the signed-in owner and redirects to the app with
//                                        code, hmac, host, shop, state and timestamp; Cancel redirects with error=access_denied.
//   POST /admin/oauth/access_token       code, session token, client credentials or refresh token -> access token.
//   GET  /admin/oauth/access_scopes.json what the token's installation was granted.
//   DELETE /admin/api_permissions/current.json   the app uninstalls itself.
// The redirect_uri must be one the app lists (exact match). The consent screen is shown only to a signed-in owner of the app's own shop.
import { authenticatedTokenLimiter, clientRetryAfter, throttled, tokenFailureLimiter } from "../http/client-limit.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { createHmac } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import type { Db } from "../db/client.ts";
import { appTokens, govKeys, shops } from "../db/schema.ts";
import type { EventsConfig } from "../events/webhooks.ts";
import type { Actor } from "../governance/port.ts";
import { governed } from "../governance/run.ts";
import type { GovRuntime } from "../governance/run.ts";
import { readBoundedText } from "../http/body.ts";
import { html } from "../http/html.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { fromThisSite, page } from "../orders/page-routes.ts";
import { layout, signInPage } from "../orders/pages.ts";
import { COOKIE } from "../orders/session.ts";
import { adminSessionPerson, resolveByAppClient, resolveByAppToken } from "../shop/resolve.ts";
import { shopDomainOf } from "../shop/domain.ts";
import { InvalidScope, parseScopes, scopeDef, userCeiling, expand } from "./scopes.ts";
import { appCredential } from "./credential.ts";
import { appClientSecretOf, safeEqual, signQuery } from "./secrets.ts";
import { issueAuthCode, issueOfflineGrant, issueToken, liveInstallation, spendAuthCode, userIdOf } from "./store.ts";
import type { AppRow, OfflineGrant, ResolvedApp } from "./store.ts";

export type AppOauthDeps = { runtime: GovRuntime; events?: EventsConfig; now?: () => number };

const TOKEN_EXCHANGE = "urn:ietf:params:oauth:grant-type:token-exchange";
const ID_TOKEN = "urn:ietf:params:oauth:token-type:id_token";
const OFFLINE = "urn:shopify:params:oauth:token-type:offline-access-token";
const ONLINE = "urn:shopify:params:oauth:token-type:online-access-token";
const MAX_OAUTH_BODY_BYTES = 16_384;

const b64url = (text: string) => Buffer.from(text, "utf8").toString("base64url");

export { shopDomainOf };

const describe = (handle: string) => {
  const m = /^(read|write)_(.+)$/.exec(handle);
  const what = (m?.[2] ?? handle).replace(/_/g, " ");
  return m ? (m[1] === "read" ? `View ${what}` : `View and edit ${what}`) : what;
};

export function appOauthRoutes(db: Db, deps: AppOauthDeps, limiter = makeLimiter): Hono {
  const app = new Hono();
  const failures = tokenFailureLimiter(limiter, "app");
  const confidential = authenticatedTokenLimiter(limiter, "app");
  app.use("*", orgScope());
  const now = deps.now ?? Date.now;
  /** The keys an app's client secret derives from (a platform app's from the server's own key): undefined when not configured. */
  const secretOf = (found: ResolvedApp) => appClientSecretOf(deps.events ?? {}, found);

  const oauthError = (c: Context, status: 400 | 401 | 403 | 413, error: string, description: string) => {
    c.header("Cache-Control", "no-store");
    return c.json({ error, error_description: description }, status);
  };
  const notice = (c: Context, title: string, message: string, status: 400 | 403 | 404 | 413 = 400) =>
    page(c, layout(title, html`<h1>${title}</h1><p>${message}</p>`), status);

  type Asked = { app: ResolvedApp; scopes: string[]; redirectUri: string; state: string; perUser: boolean; shop: string };
  /** Reads and checks what the app asked for. The page that answers a bad request does not redirect: the redirect address is not trusted yet. */
  async function asked(c: Context, source: URLSearchParams): Promise<Asked | Response> {
    const found = await resolveByAppClient(db, source.get("client_id"), { host: new URL(c.req.url).hostname, shop: source.get("shop") });
    if (!found || found.kind !== "oauth") return notice(c, "App not found", "No app of this shop has that client id.", 404);
    if (found.platform?.disabledAt) return notice(c, "App disabled", "The platform app is disabled.", 403);
    bindOrg(found.orgId);
    const redirectUri = source.get("redirect_uri") ?? "";
    if (!found.redirectUrls.includes(redirectUri)) return notice(c, "Redirect address not allowed", "The redirect_uri is not one of the addresses this app lists.");
    let scopes: string[];
    try { scopes = source.get("scope") ? parseScopes(source.get("scope")!) : found.requestedScopes; } catch (error) {
      if (error instanceof InvalidScope) return notice(c, "Scope not valid", error.message);
      throw error;
    }
    if (found.platform && scopes.some(scope => !found.requestedScopes.includes(scope))) return notice(c, "Scope not valid", "The platform app did not register these scopes.");
    if (!scopes.length) return notice(c, "Scope not valid", "The app asked for no access scopes.");
    const shop = await shopDomainOf(db, found.orgId);
    const named = source.get("shop");
    if (named && named.toLowerCase() !== shop) return notice(c, "Shop not valid", "The shop in the request is not this shop.");
    return { app: found, scopes, redirectUri, state: source.get("state") ?? "", perUser: source.getAll("grant_options[]").includes("per-user") || source.get("per_user") === "1", shop };
  }

  /** The browser goes back to the app: `code`, `hmac`, `host`, `shop`, `state` and `timestamp`, signed with the client secret as Shopify signs them. */
  async function backToApp(c: Context, a: Asked, personKey: string) {
    const secret = secretOf(a.app);
    if (!secret) return notice(c, "Apps are not configured", "This server has no ARCHWAY_WEBHOOK_KEY.", 400);
    const code = await issueAuthCode(db, a.app.orgId, a.app, { scopes: a.scopes, redirectUri: a.redirectUri, perUser: a.perUser, userKeyId: personKey }, new Date(now()));
    const params: Record<string, string> = { code, host: b64url(`${a.shop}/admin`), shop: a.shop, ...(a.state ? { state: a.state } : {}), timestamp: String(Math.floor(now() / 1000)) };
    const target = new URL(a.redirectUri);
    for (const [k, v] of Object.entries({ ...params, hmac: signQuery(secret, params) })) target.searchParams.set(k, v);
    c.header("Cache-Control", "no-store");
    return c.redirect(target.toString(), 303);
  }

  async function signedInOwner(c: Context, a: Asked) {
    const person = await adminSessionPerson(db, getCookie(c, COOKIE), now());
    if (!person) {
      const url = new URL(c.req.url);
      return page(c, signInPage(url.pathname + url.search), 401);
    }
    if (person.orgId !== a.app.orgId) return notice(c, "Another shop", "You are signed in to a different shop than the one this app is installing on.", 403);
    if (person.role !== "owner") return notice(c, "Owner only", "Only an owner of the shop can install an app.", 403);
    return person;
  }

  /** Whether this person approved the installation to act for them: an online token was issued to them and has not been revoked (an expired one counts). */
  async function approvedByPerson(orgId: string, installationId: string, personKeyId: string): Promise<boolean> {
    const [row] = await db.select({ id: appTokens.id }).from(appTokens).where(and(eq(appTokens.orgId, orgId), eq(appTokens.installationId, installationId),
      eq(appTokens.kind, "online"), eq(appTokens.userKeyId, personKeyId), isNull(appTokens.revokedAt))).limit(1);
    return row !== undefined;
  }

  app.get("/admin/oauth/authorize", async (c) => {
    const a = await asked(c, new URL(c.req.url).searchParams);
    if (a instanceof Response) return a;
    const person = await signedInOwner(c, a);
    if (person instanceof Response) return person;
    const have = await liveInstallation(db, a.app.orgId, a.app.id);
    // Already holding everything asked for: no screen, the same as Shopify. A per-user grant lets the app act as this person, so it also needs
    // their own earlier approval.
    if (have && a.scopes.every((s) => have.grantedScopes.includes(s)) && (!a.perUser || await approvedByPerson(a.app.orgId, have.id, person.id))) return backToApp(c, a, person.id);
    const fresh = a.scopes.filter((s) => !have?.grantedScopes.includes(s));
    const field = (name: string, value: string) => html`<input type="hidden" name="${name}" value="${value}">`;
    return page(c, layout(`Install ${a.app.title}`, html`<div class="card" style="max-width:32rem;margin:3rem auto">
<h1>${have ? `Update ${a.app.title}` : `Install ${a.app.title}`}</h1>
<p class="muted">${a.app.developerName ? `By ${a.app.developerName}. ` : ""}This app wants access to ${a.shop}${have ? " (more than it has now)" : ""}.</p>
<ul>${fresh.map((s) => html`<li>${describe(s)}${scopeDef(s)?.support === "recorded" ? html` <span class="muted">(recorded; Archway has no feature behind it yet)</span>` : ""}</li>`)}</ul>
${a.perUser ? html`<p class="muted">The app also asks to act as you for the next 24 hours, with your own permissions.</p>` : ""}
<form method="post" action="/admin/oauth/authorize" style="display:flex;gap:.75rem">
${field("client_id", a.app.clientId)}${field("scope", a.scopes.join(","))}${field("redirect_uri", a.redirectUri)}${field("state", a.state)}${field("shop", a.shop)}${field("per_user", a.perUser ? "1" : "0")}
<button type="submit" name="decision" value="install">${have ? "Update app" : "Install app"}</button>
<button class="plain" type="submit" name="decision" value="cancel">Cancel</button></form></div>`, { signedIn: true, shop: a.shop }), 200, [new URL(a.redirectUri).origin]);
  });

  app.post("/admin/oauth/authorize", async (c) => {
    const rawText = await readBoundedText(c.req.raw, MAX_OAUTH_BODY_BYTES);
    if (rawText === null) return notice(c, "Request too large", "The request body is too large.", 413);
    const type = (c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
    const form = !type || type === "application/x-www-form-urlencoded" ? new URLSearchParams(rawText) : new URLSearchParams();
    // The shop is found from the client id first (every route says how it finds its shop); a foreign post still gets the same 403, whatever the id.
    await resolveByAppClient(db, form.get("client_id"), { host: new URL(c.req.url).hostname, shop: form.get("shop") });
    if (!fromThisSite(c)) return notice(c, "Request refused", "This form can only be sent from this site.", 403);
    const a = await asked(c, form);
    if (a instanceof Response) return a;
    const person = await signedInOwner(c, a);
    if (person instanceof Response) return person;
    if (form.get("decision") !== "install") {
      const target = new URL(a.redirectUri);
      target.searchParams.set("error", "access_denied");
      target.searchParams.set("error_description", "The merchant declined the installation");
      if (a.state) target.searchParams.set("state", a.state);
      return c.redirect(target.toString(), 303);
    }
    const actor: Actor = { kind: "person", id: person.id, display: person.display, role: person.role, orgId: person.orgId, principalId: person.principalId };
    const out = await governed(deps.runtime, { action: "cm.app.install", params: { id: a.app.id, scopes: a.scopes, merge: true }, actor, idempotencyKey: crypto.randomUUID() });
    if (out.kind !== "executed") return notice(c, "Could not install", "The shop's rules did not let this install run now. Try again or ask an owner.", 400);
    return backToApp(c, a, person.id);
  });

  // ---- the token ---------------------------------------------------------------------------------------

  async function body(c: Context): Promise<Record<string, string> | null> {
    const rawText = await readBoundedText(c.req.raw, MAX_OAUTH_BODY_BYTES);
    if (rawText === null) return null;
    const type = (c.req.header("content-type") ?? "").split(";")[0].trim().toLowerCase();
    let raw: unknown;
    if (type === "application/json") {
      try { raw = JSON.parse(rawText); } catch { raw = {}; }
    } else if (!type || type === "application/x-www-form-urlencoded") {
      raw = Object.fromEntries(new URLSearchParams(rawText));
    } else {
      raw = {};
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter(([k, v]) =>
      typeof v === "string" || (k === "expiring" && (typeof v === "boolean" || typeof v === "number"))
    ).map(([k, v]) => [k, String(v)]));
  }

  const offlineMode = (b: Record<string, string>) => b.expiring === "1" || b.expiring === "true" ? "expiring" : "legacy";

  async function offlineReply(c: Context, app: AppRow, grant: OfflineGrant) {
    const reply = await issueOfflineGrant(db, app, grant);
    if (!reply) return oauthError(c, 400, "invalid_grant", "The app is not installed or the grant is no longer valid");
    c.header("Cache-Control", "no-store");
    return c.json(reply);
  }

  const onlineReply = async (c: Context, app: AppRow, installationId: string, granted: readonly string[], user: { keyId: string; display: string; role: "owner" | "staff" }) => {
    const issued = await issueToken(db, app.orgId, installationId, "online", { user });
    c.header("Cache-Control", "no-store");
    return c.json({
      access_token: issued.token, scope: granted.join(","), expires_in: issued.expiresInSeconds,
      associated_user_scope: [...userCeiling(user.role, expand(granted))].filter((h) => granted.includes(h)).join(","), associated_user: issued.associatedUser,
    });
  };

  app.post("/admin/oauth/access_token", async (c) => {
    const b = await body(c);
    if (b === null) return oauthError(c, 413, "invalid_request", "The request body is too large");
    // A platform app's shared client id is resolved to its installation in the shop the request names; another shop's installation is never reached.
    const found = await resolveByAppClient(db, b.client_id, { host: new URL(c.req.url).hostname, shop: b.shop });
    const secret = found && secretOf(found);
    if (!found || !secret || typeof b.client_secret !== "string" || !safeEqual(b.client_secret, secret)) {
      const wait = await clientRetryAfter(c, failures);
      if (wait) return throttled(c, wait);
      return oauthError(c, 400, "invalid_request", "Client ID and/or secret are not valid");
    }
    bindOrg(found.orgId);
    const wait = await clientRetryAfter(c, confidential, `${found.orgId}:${found.clientId}`);
    if (wait) return throttled(c, wait);
    if (b.grant_type === "client_credentials") return offlineReply(c, found, "client_credentials");
    if (b.grant_type === "refresh_token") return offlineReply(c, found, { refreshToken: b.refresh_token ?? "" });

    if (b.grant_type === TOKEN_EXCHANGE) return exchange(c, found, b, secret);

    if (b.grant_type && b.grant_type !== "authorization_code") return oauthError(c, 400, "unsupported_grant_type", "Unknown grant type");
    const spent = await spendAuthCode(db, found, b.code, new Date(now()));
    if (!spent) return oauthError(c, 400, "invalid_request", "The authorization code was not found or was already used");
    if (!spent.perUser) return offlineReply(c, found, offlineMode(b));
    const installation = await liveInstallation(db, found.orgId, found.id);
    if (!installation) return oauthError(c, 400, "invalid_request", "The app is not installed");
    const person = spent.userKeyId ? (await db.select().from(govKeys).where(and(eq(govKeys.orgId, found.orgId), eq(govKeys.id, spent.userKeyId))))[0] : undefined;
    if (!person || (person.role !== "owner" && person.role !== "staff")) return oauthError(c, 400, "invalid_request", "The person who approved the installation is no longer here");
    return onlineReply(c, found, installation.id, installation.grantedScopes, { keyId: person.id, display: person.display, role: person.role });
  });

  /** Token exchange: the app's session token (a JWT signed with the client secret) for an access token of an app that is already installed. */
  async function exchange(c: Context, found: AppRow, b: Record<string, string>, secret: string) {
    if (b.subject_token_type !== ID_TOKEN) return oauthError(c, 400, "invalid_request", "subject_token_type must be urn:ietf:params:oauth:token-type:id_token");
    const requested = b.requested_token_type;
    if (requested !== OFFLINE && requested !== ONLINE) return oauthError(c, 400, "invalid_request", "requested_token_type is not supported");
    const parts = (b.subject_token ?? "").split(".");
    if (parts.length !== 3) return oauthError(c, 400, "invalid_subject_token", "The session token is not a JWT");
    const expected = createHmac("sha256", secret).update(`${parts[0]}.${parts[1]}`).digest("base64url");
    let claims: { aud?: string; iss?: string; dest?: string; sub?: string; exp?: number; nbf?: number };
    let destHost: string;
    try {
      if (JSON.parse(Buffer.from(parts[0], "base64url").toString()).alg !== "HS256" || !safeEqual(parts[2], expected)) throw new Error("signature");
      claims = JSON.parse(Buffer.from(parts[1], "base64url").toString());
      if (!claims || typeof claims !== "object" || typeof claims.dest !== "string") throw new Error("claims");
      destHost = new URL(claims.dest).host.toLowerCase();
      // Shopify's session token names the shop twice: iss is the admin of the shop that dest names.
      if (typeof claims.iss === "string" && new URL(claims.iss).host.toLowerCase() !== destHost) throw new Error("iss");
    } catch { return oauthError(c, 400, "invalid_subject_token", "The session token is not signed with this app's secret"); }
    const t = now() / 1000;
    const shop = await shopDomainOf(db, found.orgId);
    if (claims.aud !== found.clientId) return oauthError(c, 400, "invalid_subject_token", "The session token is for another app");
    if (typeof claims.exp !== "number" || claims.exp + 10 < t || (typeof claims.nbf === "number" && claims.nbf - 10 > t)) return oauthError(c, 400, "invalid_subject_token", "The session token has expired");
    if (destHost !== shop) return oauthError(c, 400, "invalid_subject_token", "The session token is for another shop");
    if (requested === OFFLINE) return offlineReply(c, found, offlineMode(b));
    const installation = await liveInstallation(db, found.orgId, found.id);
    if (!installation) return oauthError(c, 400, "invalid_request", "The app is not installed");
    const people = await db.select().from(govKeys).where(and(eq(govKeys.orgId, found.orgId), eq(govKeys.kind, "person"), isNull(govKeys.revokedAt)));
    const person = people.find((p) => String(userIdOf(p.id)) === String(claims.sub) && (p.role === "owner" || p.role === "staff"));
    if (!person) return oauthError(c, 400, "invalid_subject_token", "The session token names no user of this shop");
    // Archway has no admin that signs session tokens: the app signs its own. So the app may only get an online token for a person who already
    // approved it for their own use (the install's per-user consent), never for anyone it names.
    if (!await approvedByPerson(found.orgId, installation.id, person.id)) return oauthError(c, 400, "invalid_subject_token", "This person has not approved the app to act for them");
    return onlineReply(c, found, installation.id, installation.grantedScopes, { keyId: person.id, display: person.display, role: person.role as "owner" | "staff" });
  }

  // ---- what the token holds ---------------------------------------------------------------------------

  const tokenOf = (c: Context) => c.req.header("x-shopify-access-token")?.trim();

  app.get("/admin/oauth/access_scopes.json", async (c) => {
    const grant = await resolveByAppToken(db, tokenOf(c));
    if (!grant) return c.json({ errors: "[API] Invalid API key or access token (unrecognized login or wrong password)" }, 401);
    bindOrg(grant.orgId);
    c.header("Cache-Control", "no-store");
    return c.json({ access_scopes: grant.granted.map((handle) => ({ handle })) });
  });

  app.delete("/admin/api_permissions/current.json", async (c) => {
    const grant = await resolveByAppToken(db, tokenOf(c));
    if (!grant) return c.json({ errors: "[API] Invalid API key or access token (unrecognized login or wrong password)" }, 401);
    bindOrg(grant.orgId);
    const actor = appCredential(grant).actor;
    const out = await governed(deps.runtime, { action: "cm.app.uninstall", params: { id: grant.appId }, actor, idempotencyKey: crypto.randomUUID() });
    if (out.kind !== "executed") return c.json({ errors: "The shop's rules did not let the app uninstall itself" }, 403);
    c.header("Cache-Control", "no-store");
    return c.json({});
  });

  return app;
}

