// The sign-in server: an OAuth 2.0 authorization-code flow with PKCE and OpenID Connect, shaped like Shopify's Customer Account
// authentication so the Hydrogen client in vercel/shop runs against it unchanged. All paths sit under /authentication/:shopId.
//
//   GET  /.well-known/openid-configuration   discovery
//   GET  /.well-known/jwks.json              the key that signs ID tokens (ES256, derived from ARCHWAY_CUSTOMER_SECRET)
//   GET  /oauth/authorize                    validates the request and shows the email form
//   POST /login/email, /login/code           the passwordless steps: an email, then the six-digit code that was mailed
//   POST /oauth/token                        authorization_code (PKCE) and refresh_token grants
//   GET  /logout                             ends the session named by id_token_hint
//
// The org always comes from the client id, an authorization code or a token. The shop id in the path is part of Shopify's URL shape and
// of the ID token's issuer, nothing more. A redirect URI must equal one registered for the client; a request with an unknown client or
// redirect URI is refused on a page and never redirected, so this server is not an open redirect.
import { authenticatedTokenLimiter, clientRetryAfter, throttled, tokenFailureLimiter } from "../http/client-limit.ts";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import { Hono } from "hono";
import type { Db } from "../db/client.ts";
import { withTx } from "../db/client.ts";
import { customers, shops } from "../db/schema.ts";
import { gid } from "../format.ts";
import { EmailNotConfigured } from "../email/config.ts";
import { logger } from "../ops/log.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { requireSecret } from "./config.ts";
import type { CustomerDeps } from "./config.ts";
import { b64url, safeEqual, seal, sha256, signingKey, signJwt, unseal, verifyJwt } from "./crypto.ts";
import { queueCustomerEvent } from "./events.ts";
import { readAccountSettings } from "../shop/preferences.ts";
import { resolveByOAuthClient } from "../shop/resolve.ts";
import { clientOf, formBody, fromThisSite, oauthCredential, pageHeaders } from "./http.ts";
import { renderLoginCode, sendLoginCode } from "./mail.ts";
import { codePage, emailPage, messagePage } from "./pages.ts";
import {
  checkLoginCode, consumeAuthCode, createAuthCode, issueLoginCode, issueTokens, normalizeEmail, refreshTokens, revokeSession, sessionOfToken, signInCustomer, TooManyCodes,
} from "./store.ts";
import type { AuthRequest } from "./store.ts";

const CTX = "auth-request";
const CTX_TTL_MS = 30 * 60_000;
import { ALL_SCOPES, DEFAULT_SCOPES, shopNumber } from "./clients.ts";

export const SCOPE = DEFAULT_SCOPES.join(" ");
const SENDS_PER_CLIENT = 20;
const FAILS_PER_CLIENT = 20;
const WINDOW_MS = 10 * 60_000;

type Pending = { org: string; cl: string; ru: string; cc: string; n: string | null; sc: string; st: string; em?: string };

export const issuerOf = (deps: CustomerDeps, shopId: string) => `${deps.publicUrl}/authentication/${shopId}`;
const oauthError = (c: Context, status: 400 | 401, error: string, description?: string) =>
  c.json({ error, ...(description ? { error_description: description } : {}) }, status, { "Cache-Control": "no-store", Pragma: "no-cache" });

/**
 * The authorization server's metadata. One document answers both OpenID Connect discovery and RFC 8414: it is served at the issuer's own
 * /.well-known/openid-configuration, at the storefront root for agents, and at the RFC 8414 path-inserted address.
 */
export function openidMetadata(deps: CustomerDeps, shopId: string) {
  const issuer = issuerOf(deps, shopId);
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    end_session_endpoint: `${issuer}/logout`,
    jwks_uri: `${issuer}/.well-known/jwks.json`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    subject_types_supported: ["public"],
    id_token_signing_alg_values_supported: ["ES256"],
    scopes_supported: [...ALL_SCOPES],
    revocation_endpoint: `${issuer}/oauth/revoke`,
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
    claims_supported: ["sub", "iss", "aud", "exp", "iat", "nonce", "email", "sid"],
  };
}

export function oauthRoutes(db: Db, deps: CustomerDeps, limiter = makeLimiter): Hono {
  const app = new Hono();
  const failures = tokenFailureLimiter(limiter, "customer");
  const confidential = authenticatedTokenLimiter(limiter, "customer");
  const publicClients = limiter({ name: "customer-oauth-public", max: 120, windowMs: 60_000 });
  const base = "/authentication/:shopId{[0-9]{1,18}}";
  const sends = limiter({ name: "login-send", max: SENDS_PER_CLIENT, windowMs: WINDOW_MS, now: () => deps.now().getTime() });
  const fails = limiter({ name: "login-fail", max: FAILS_PER_CLIENT, windowMs: WINDOW_MS, now: () => deps.now().getTime() });
  const key = () => signingKey(requireSecret(deps));

  const shell = async (orgId: string | undefined, shopId: string) => {
    const [row] = orgId ? await db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, orgId)) : [];
    return { shopName: row?.name ?? null, storefrontUrl: deps.storefrontUrl, base: `/authentication/${shopId}` };
  };
  const sealCtx = (pending: Pending) => seal(requireSecret(deps), CTX, pending, CTX_TTL_MS, deps.now().getTime());
  const openCtx = (value: unknown): Pending | null => {
    const opened = unseal(requireSecret(deps), CTX, value, deps.now().getTime());
    return opened && typeof opened.org === "string" && typeof opened.cl === "string" ? (opened as unknown as Pending) : null;
  };

  app.use(`${base}/*`, async (c, next) => {
    if (deps.secret) return next();
    const wantsJson = c.req.path.endsWith("jwks.json") || c.req.path.endsWith("openid-configuration") || c.req.path.endsWith("/token");
    return wantsJson ? c.json({ error: "temporarily_unavailable", error_description: "customer accounts are not configured" }, 503)
      : c.html("Customer accounts are not configured on this server.", 503);
  });

  // ---- discovery ----------------------------------------------------------------------------------------

  app.get(`${base}/.well-known/openid-configuration`, (c) => c.json(openidMetadata(deps, c.req.param("shopId")), 200, { "Cache-Control": "public, max-age=300" }));

  app.get(`${base}/.well-known/jwks.json`, (c) => c.json({ keys: [key().jwk] }, 200, { "Cache-Control": "public, max-age=300" }));

  // ---- authorize ----------------------------------------------------------------------------------------

  app.get(`${base}/oauth/authorize`, async (c) => {
    const shopId = c.req.param("shopId");
    const q = (name: string) => c.req.query(name) ?? "";
    const client = await resolveByOAuthClient(db, q("client_id"));
    const redirectUri = q("redirect_uri");
    pageHeaders(c);
    // A client is served only under its own shop's number, so the issuer in the response (RFC 9207) always names the client's shop.
    if (!client || !client.redirectUris.includes(redirectUri) || shopId !== shopNumber(client.orgId)) {
      return c.html(messagePage("We could not start the sign-in", "This sign-in link is not valid. Go back to the shop and try again.", await shell(client?.orgId, shopId), { href: deps.storefrontUrl, text: "Back to the shop" }), 400);
    }
    // Settings > Customer accounts, "disabled": nobody signs in.
    if ((await readAccountSettings(db, client.orgId)).customerAccounts === "DISABLED") {
      return c.html(messagePage("Sign-in is unavailable", "This shop has turned customer accounts off. You can still check out as a guest.", await shell(client.orgId, shopId), { href: deps.storefrontUrl, text: "Back to the shop" }), 403);
    }
    const back = (error: string, description: string) => {
      const url = new URL(redirectUri);
      url.searchParams.set("error", error);
      url.searchParams.set("error_description", description);
      if (q("state")) url.searchParams.set("state", q("state"));
      url.searchParams.set("iss", issuerOf(deps, shopId));
      return c.redirect(url.toString(), 302);
    };
    if (q("response_type") !== "code") return back("unsupported_response_type", "response_type must be code");
    const scopes = q("scope").split(/\s+/).filter(Boolean);
    if (!scopes.includes("openid")) return back("invalid_scope", "scope must include openid");
    // The grant is what was asked for and the client is registered for; anything else, known or not, is left out.
    const registered = client.scopes.split(" ");
    const granted = ALL_SCOPES.filter((s) => scopes.includes(s) && registered.includes(s));
    if (q("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(q("code_challenge"))) return back("invalid_request", "PKCE with S256 is required");
    if (!q("state") || q("state").length > 512 || q("nonce").length > 512) return back("invalid_request", "state is required");
    const pending: Pending = { org: client.orgId, cl: client.clientId, ru: redirectUri, cc: q("code_challenge"), n: q("nonce") || null, sc: granted.join(" "), st: q("state") };
    return c.html(emailPage(sealCtx(pending), await shell(client.orgId, shopId)));
  });

  app.get(`${base}/login/restart`, async (c) => {
    const pending = openCtx(c.req.query("ctx"));
    pageHeaders(c);
    if (!pending) return c.html(messagePage("This sign-in has expired", "Go back to the shop and start again.", await shell(undefined, c.req.param("shopId")), { href: deps.storefrontUrl, text: "Back to the shop" }), 400);
    const { em: _email, ...rest } = pending;
    return c.html(emailPage(sealCtx(rest), await shell(pending.org, c.req.param("shopId"))));
  });

  // The two form steps. Both refuse a post from another site, and both are counted per caller address.
  const guard = async (c: Context) => {
    const shopId = c.req.param("shopId") as string;
    pageHeaders(c);
    if (!fromThisSite(c)) {
      return { refused: c.html(messagePage("Request refused", "This form can only be sent from this site.", await shell(undefined, shopId)), 403) };
    }
    const form = await formBody(c);
    const pending = openCtx(form.ctx);
    if (!pending) {
      return { refused: c.html(messagePage("This sign-in has expired", "Go back to the shop and start again.", await shell(undefined, shopId), { href: deps.storefrontUrl, text: "Back to the shop" }), 400) };
    }
    // A sign-in begun before accounts were turned off ends here, before it sends a code or makes a customer.
    if ((await readAccountSettings(db, pending.org)).customerAccounts === "DISABLED") {
      return { refused: c.html(messagePage("Sign-in is unavailable", "This shop has turned customer accounts off. You can still check out as a guest.", await shell(pending.org, shopId), { href: deps.storefrontUrl, text: "Back to the shop" }), 403) };
    }
    // The code form ends in a redirect to the storefront, and a browser applies form-action to a redirect after the post as well.
    pageHeaders(c, `'self' ${new URL(pending.ru).origin}`);
    return { form, pending, shopId, shellOf: () => shell(pending.org, shopId) };
  };

  app.post(`${base}/login/email`, async (c) => {
    const g = await guard(c);
    if (g.refused) return g.refused;
    const { form, pending, shopId } = g;
    const page = await g.shellOf();
    const client = clientOf(c);
    if (client && (await sends.retryAfterSeconds(client)) > 0) {
      return c.html(emailPage(sealCtx({ ...pending, em: undefined }), page, { error: "Too many requests. Wait a few minutes and try again." }), 429);
    }
    const email = normalizeEmail(form.email);
    if (!email) return c.html(emailPage(sealCtx({ ...pending, em: undefined }), page, { error: "Enter a valid email address.", email: (form.email ?? "").slice(0, 254) }), 400);
    if (client) await sends.fail(client);
    const withEmail = sealCtx({ ...pending, em: email });
    try {
      const code = await issueLoginCode(db, requireSecret(deps), pending.org, email, deps.now());
      const [shop] = await db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, pending.org));
      await sendLoginCode(deps.email, email, renderLoginCode({ shopName: shop?.name ?? "", code }));
    } catch (error) {
      if (error instanceof TooManyCodes) {
        return c.html(emailPage(sealCtx({ ...pending, em: undefined }), page, { error: "Too many codes were sent to that address. Wait a few minutes and try again.", email }), 429);
      }
      if (error instanceof EmailNotConfigured) {
        logger.error("customer.login_code.not_configured", error, { shopId });
        return c.html(messagePage("Sign-in is unavailable", "This shop cannot send the sign-in email right now. Try again later.", page), 503);
      }
      logger.error("customer.login_code.send_failed", error, { shopId });
      return c.html(messagePage("We could not send the code", "The email could not be sent. Try again in a minute.", page), 502);
    }
    return c.html(codePage(withEmail, email, page));
  });

  app.post(`${base}/login/code`, async (c) => {
    const g = await guard(c);
    if (g.refused) return g.refused;
    const { form, pending, shopId } = g;
    const page = await g.shellOf();
    const email = pending.em;
    if (!email) return c.html(emailPage(sealCtx({ ...pending, em: undefined }), page, { error: "Enter your email address first." }), 400);
    const client = clientOf(c);
    if (client && (await fails.retryAfterSeconds(client)) > 0) {
      return c.html(codePage(sealCtx(pending), email, page, { error: "Too many wrong codes. Wait a few minutes and try again." }), 429);
    }
    const typed = (form.code ?? "").replace(/\s+/g, "");
    const result = /^\d{6}$/.test(typed) ? await checkLoginCode(db, requireSecret(deps), pending.org, email, typed, deps.now()) : "wrong";
    if (result !== "ok") {
      if (client) await fails.fail(client);
      if (result === "expired") {
        const { em: _e, ...rest } = pending;
        return c.html(emailPage(sealCtx(rest), page, { error: "That code has expired or was used up. Ask for a new one.", email }), 400);
      }
      return c.html(codePage(sealCtx(pending), email, page, { error: "That code is not right. Check it and try again." }), 400);
    }
    if (client) await fails.clear(client);
    const request: AuthRequest = { clientId: pending.cl, redirectUri: pending.ru, codeChallenge: pending.cc, nonce: pending.n, scope: pending.sc };
    const code = await withTx(db, async (tx) => {
      const { customer } = await signInCustomer(tx, pending.org, email, deps.now());
      return createAuthCode(tx, pending.org, customer.id, request, deps.now());
    }, { orgId: pending.org });
    logger.info("customer.signed_in", { shopId });
    const url = new URL(pending.ru);
    url.searchParams.set("code", code);
    url.searchParams.set("state", pending.st);
    // RFC 9207: the response says which authorization server it came from, so a client talking to several cannot be tricked into trading a code at the wrong one.
    url.searchParams.set("iss", issuerOf(deps, shopNumber(pending.org)));
    return c.redirect(url.toString(), 302);
  });

  // ---- token --------------------------------------------------------------------------------------------

  app.post(`${base}/oauth/token`, async (c) => {
    const form = await formBody(c);
    // Client authentication: HTTP Basic (what vercel/shop sends), or the id and secret in the body. A public client sends only its id.
    const { clientId, secret } = oauthCredential(c.req.header("authorization"), form);
    const client = await resolveByOAuthClient(db, clientId);
    const authenticated = client && (client.clientSecretSha256 === null || (secret !== undefined && safeEqual(sha256(secret), client.clientSecretSha256)));
    if (!client || !authenticated) {
      const wait = await clientRetryAfter(c, failures);
      if (wait) return throttled(c, wait);
      return c.json({ error: "invalid_client" }, 401, { "Cache-Control": "no-store", Pragma: "no-cache", "WWW-Authenticate": 'Basic realm="customer-account"' });
    }
    const wait = await clientRetryAfter(c, client.clientSecretSha256 === null ? publicClients : confidential, `${client.orgId}:${client.id}`);
    if (wait) return throttled(c, wait);
    if (c.req.param("shopId") !== shopNumber(client.orgId)) return oauthError(c, 400, "invalid_request", "this client belongs to another shop number");
    const issuer = issuerOf(deps, c.req.param("shopId"));
    const now = deps.now();
    // Turning accounts off ends sign-in and refresh; an access token already issued lives until it expires.
    if ((form.grant_type === "authorization_code" || form.grant_type === "refresh_token") && (await readAccountSettings(db, client.orgId)).customerAccounts === "DISABLED") {
      return oauthError(c, 400, "invalid_grant", "Customer accounts are turned off for this shop");
    }

    if (form.grant_type === "authorization_code") {
      const verifier = form.code_verifier ?? "";
      if (!form.code || !form.redirect_uri || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oauthError(c, 400, "invalid_request");
      const issued = await withTx(db, async (tx) => {
        const row = await consumeAuthCode(tx, client.orgId, form.code, client.clientId, form.redirect_uri, now);
        if (!row) return null;
        // The verifier must hash to the challenge the person signed in under: a stolen code alone is useless.
        if (!safeEqual(b64url(createHash("sha256").update(verifier).digest()), row.codeChallenge)) return null;
        const tokens = await issueTokens(tx, row.orgId, row.customerId, client.clientId, now, row.scope);
        const [customer] = await tx.select().from(customers).where(and(eq(customers.orgId, row.orgId), eq(customers.id, row.customerId)));
        await queueCustomerEvent(tx, row.orgId, "customer_sessions/create", {
          customer_id: Number(customer.legacyId), admin_graphql_api_id: gid("Customer", customer.legacyId), client_id: client.clientId, session_id: tokens.sessionId,
        });
        return { tokens, customer, nonce: row.nonce, scope: row.scope };
      }, { orgId: client.orgId });
      if (!issued) return oauthError(c, 400, "invalid_grant");
      const iat = Math.floor(now.getTime() / 1000);
      const idToken = signJwt(key(), {
        iss: issuer, sub: gid("Customer", issued.customer.legacyId), aud: client.clientId, iat, exp: iat + issued.tokens.expiresIn,
        ...(issued.nonce ? { nonce: issued.nonce } : {}), ...(issued.scope.split(" ").includes("email") ? { email: issued.customer.email, email_verified: true } : {}), sid: issued.tokens.sessionId,
      });
      return c.json({
        access_token: issued.tokens.accessToken, token_type: "Bearer", expires_in: issued.tokens.expiresIn, refresh_token: issued.tokens.refreshToken,
        id_token: idToken, scope: issued.scope,
      }, 200, { "Cache-Control": "no-store", Pragma: "no-cache" });
    }

    if (form.grant_type === "refresh_token") {
      if (!form.refresh_token) return oauthError(c, 400, "invalid_request");
      const tokens = await refreshTokens(db, form.refresh_token, client.clientId, now, client.orgId);
      if (!tokens) return oauthError(c, 400, "invalid_grant");
      // Like Shopify's, a refresh answers with new tokens and no new ID token: the client keeps the one it has.
      return c.json({ access_token: tokens.accessToken, token_type: "Bearer", expires_in: tokens.expiresIn, refresh_token: tokens.refreshToken, scope: tokens.scope },
        200, { "Cache-Control": "no-store", Pragma: "no-cache" });
    }
    return oauthError(c, 400, "unsupported_grant_type");
  });

  // ---- revocation (RFC 7009) ---------------------------------------------------------------------------

  // A client ends the session of a token it holds. Only the client the token was issued to can do it; any other token, known or not, gets the same empty 200.
  app.post(`${base}/oauth/revoke`, async (c) => {
    const form = await formBody(c);
    const { clientId, secret } = oauthCredential(c.req.header("authorization"), form);
    const client = await resolveByOAuthClient(db, clientId);
    const authenticated = client && (client.clientSecretSha256 === null || (secret !== undefined && safeEqual(sha256(secret), client.clientSecretSha256)));
    if (!client || !authenticated) {
      const wait = await clientRetryAfter(c, failures);
      if (wait) return throttled(c, wait);
      return c.json({ error: "invalid_client" }, 401, { "Cache-Control": "no-store", Pragma: "no-cache", "WWW-Authenticate": 'Basic realm="customer-account"' });
    }
    const wait = await clientRetryAfter(c, client.clientSecretSha256 === null ? publicClients : confidential, `${client.orgId}:${client.id}`);
    if (wait) return throttled(c, wait);
    if (c.req.param("shopId") !== shopNumber(client.orgId)) return oauthError(c, 400, "invalid_request", "this client belongs to another shop number");
    if (!form.token) return oauthError(c, 400, "invalid_request", "token is required");
    await withTx(db, async (tx) => {
      const sessionId = await sessionOfToken(tx, client.orgId, client.clientId, form.token);
      if (!sessionId) return;
      await revokeSession(tx, client.orgId, sessionId, deps.now());
      await queueCustomerEvent(tx, client.orgId, "customer_sessions/delete", { client_id: client.clientId, session_id: sessionId });
    }, { orgId: client.orgId });
    return c.body(null, 200, { "Cache-Control": "no-store", Pragma: "no-cache" });
  });

  // ---- logout -------------------------------------------------------------------------------------------

  app.get(`${base}/logout`, async (c) => {
    const shopId = c.req.param("shopId");
    pageHeaders(c);
    // An expired ID token still names the session; only a forged one is refused.
    const claims = verifyJwt(key(), c.req.query("id_token_hint"), deps.now().getTime(), true);
    const clientId = typeof claims?.aud === "string" ? claims.aud : undefined;
    const client = await resolveByOAuthClient(db, clientId);
    if (!claims || !client || claims.iss !== issuerOf(deps, shopId)) {
      return c.html(messagePage("You are signed out", "Close this page, or go back to the shop.", await shell(undefined, shopId), { href: deps.storefrontUrl, text: "Back to the shop" }));
    }
    if (typeof claims.sid === "string") {
      const sid = claims.sid;
      const now = deps.now();
      await withTx(db, async (tx) => {
        await revokeSession(tx, client.orgId, sid, now);
        await queueCustomerEvent(tx, client.orgId, "customer_sessions/delete", { client_id: client.clientId, session_id: sid });
      }, { orgId: client.orgId });
    }
    // Back to the shop only at an address of the same origin as one of the client's redirect URIs.
    const wanted = c.req.query("post_logout_redirect_uri") ?? "";
    const allowed = client.redirectUris.map((uri) => new URL(uri).origin);
    let target: string | undefined;
    try {
      const url = new URL(wanted);
      if (allowed.includes(url.origin)) target = url.toString();
    } catch { /* not a URL */ }
    return target ? c.redirect(target, 302) : c.html(messagePage("You are signed out", "You can close this page.", await shell(client.orgId, shopId), { href: deps.storefrontUrl, text: "Back to the shop" }));
  });

  return app;
}
