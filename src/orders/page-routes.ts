// GET /admin/orders and /admin/orders/:idOrNumber, behind a sign-in form. The form takes a person's key (owner or staff, never the shared admin
// token and never an agent's key) once and sets a cookie (see session.ts). The page shows the key's own shop and no other. The page only reads:
// nothing here writes to an order.
// The two forms (sign-in, sign-out) accept a POST only from this site (Origin, else Referer), sign-out needs a session, and
// failed sign-ins are rate limited per client address (rate-limit.ts). There is no cap across all clients: a correct key is never
// refused because other people failed.
import { readFile } from "node:fs/promises";
import type { Context } from "hono";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { revokeAdminSession } from "../governance/session-revocations.ts";
import type { PersonKey } from "../governance/keys.ts";
import { readBoundedBytes } from "../http/body.ts";
import type { Html } from "../http/html.ts";
import { setOrgId } from "../ops/log.ts";
import { adminSessionPerson, adminSignInPerson, resolveAdminPageShop } from "../shop/resolve.ts";
import { detailPage, listPage, messagePage, signInPage } from "./pages.ts";
import { getOrder, listOrders, OrderQueryError, parseFinancialStatus, parseWhen } from "./queries.ts";
import { makeLimiter, SIGN_IN_FAILURES_PER_CLIENT, SIGN_IN_WINDOW_MS } from "./rate-limit.ts";
import { clientOf } from "../customer/http.ts";
import { COOKIE, sessionValue, TTL_SECONDS } from "./session.ts";

/** Where a sign-in may send the person next: an orders page of this server and nothing else. */
const NEXT = /^\/admin\/orders(?:\/[A-Za-z0-9-]{1,40})?(?:\?[A-Za-z0-9=&%._~:+-]{0,400})?$/;
/** Or to the OAuth consent screen of an app that sent a merchant here to install it (src/apps/oauth-routes.ts): that path and a query, nothing else. */
const NEXT_OAUTH = /^\/admin\/oauth\/authorize\?[A-Za-z0-9=&%._~:+,/[\]-]{1,3000}$/;
export const safeNext = (value: string) => NEXT.test(value) || NEXT_OAUTH.test(value);
const PAGE_SIZE = 50;
const MAX_SIGN_IN_BODY_BYTES = 16 * 1024;

export const secure = (c: Context) => new URL(c.req.url).protocol === "https:" || c.req.header("x-forwarded-proto")?.split(",")[0].trim() === "https";

/** The origin the browser used to reach this site: the proxy's forwarded host and scheme when there is one. */
function siteOrigin(c: Context): string {
  const host = c.req.header("x-forwarded-host")?.split(",")[0].trim() || c.req.header("host") || new URL(c.req.url).host;
  return `${secure(c) ? "https" : "http"}://${host}`;
}

/**
 * Whether a form POST came from this site. Modern browsers say so in Sec-Fetch-Site, and that is believed first: these pages send
 * Referrer-Policy no-referrer, under which a browser writes `Origin: null` on even a same-site form post. A browser without that
 * header is judged by its Origin, else its Referer; a missing or "null" origin is refused.
 */
export function fromThisSite(c: Context): boolean {
  const fetchSite = c.req.header("sec-fetch-site");
  if (fetchSite) return fetchSite === "same-origin";
  const origin = c.req.header("origin");
  const claimed = origin ?? (() => {
    try { return new URL(c.req.header("referer") ?? "").origin; } catch { return undefined; }
  })();
  return claimed !== undefined && claimed === siteOrigin(c);
}

type PageOptions = { now?: () => number };

/** `formTargets`: other origins a form on this page may send the browser to (the consent screen's redirect, which Chrome checks as a form target). */
export function page(c: Context, body: Html, status: 200 | 400 | 401 | 403 | 404 | 413 | 429 | 503 = 200, formTargets: string[] = []) {
  c.header("Cache-Control", "no-store");
  // same-origin, not no-referrer: a browser without Sec-Fetch-Site then still sends this site's Origin on the sign-in post, and
  // nothing at all to other sites (the Stripe dashboard links).
  c.header("Referrer-Policy", "same-origin");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  c.header("Content-Security-Policy", `default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; form-action 'self'${formTargets.map((o) => ` ${o}`).join("")}; base-uri 'none'; frame-ancestors 'none'`);
  return c.html(body.value, status);
}

export function orderPageRoutes(db: Db, { now = Date.now }: PageOptions = {}, limiter = makeLimiter): Hono {
  const app = new Hono();
  const perClient = limiter({ name: "sign-in", max: SIGN_IN_FAILURES_PER_CLIENT, windowMs: SIGN_IN_WINDOW_MS, now });
  const refuseForeignPost = (c: Context) => page(c, messagePage("Request refused", "This form can only be sent from this site."), 403);

  /** The person whose cookie this is, looked up again now so that a revoked or expired key ends the session. */
  const signedIn = (c: Context) => adminSessionPerson(db, getCookie(c, COOKIE), now());
  const askToSignIn = (c: Context) => {
    const url = new URL(c.req.url);
    const next = safeNext(url.pathname + url.search) ? url.pathname + url.search : "/admin/orders";
    return page(c, signInPage(next), 401);
  };

  app.get("/admin/instrument-sans.woff2", async (c) => {
    const font = await readFile(new URL("./fonts/instrument-sans-latin-wght-normal.woff2", import.meta.url));
    return c.body(font, 200, { "Content-Type": "font/woff2", "Cache-Control": "public, max-age=86400" });
  });

  app.post("/admin/sign-in", async (c) => {
    if (!fromThisSite(c)) return refuseForeignPost(c);
    const buf = await readBoundedBytes(c.req.raw, MAX_SIGN_IN_BODY_BYTES);
    if (buf === null) return page(c, messagePage("Request too large", "That request is too large."), 413);
    const ct = c.req.header("content-type") ?? "";
    const fields = ct.toLowerCase().startsWith("multipart/form-data")
      ? await new Response(new Uint8Array(buf), { headers: { "content-type": ct } }).formData().catch(() => new FormData())
      : new URLSearchParams(buf.toString("utf8"));
    const form = Object.fromEntries(fields);
    const given = typeof form.key === "string" ? form.key.trim() : "";
    const next = typeof form.next === "string" && safeNext(form.next) ? form.next : "/admin/orders";
    const client = clientOf(c);
    const wait = client ? await perClient.retryAfterSeconds(client) : 0;
    if (wait) {
      c.header("Retry-After", String(wait));
      return page(c, messagePage("Too many attempts", "Too many sign-in attempts failed. Wait a few minutes and try again."), 429);
    }
    const person = await adminSignInPerson(db, given, new URL(c.req.url).hostname, new Date(now()));
    if (!person) {
      if (client) await perClient.fail(client);
      return page(c, signInPage(next, "That key was not accepted."), 401);
    }
    if (client) await perClient.clear(client);
    setCookie(c, COOKIE, sessionValue(person, now()), { path: "/admin", httpOnly: true, sameSite: "Strict", secure: secure(c), maxAge: TTL_SECONDS });
    c.header("Cache-Control", "no-store");
    return c.redirect(next, 303);
  });

  app.post("/admin/sign-out", async (c) => {
    if (!fromThisSite(c)) return refuseForeignPost(c);
    const person = await signedIn(c);
    if (!person) return askToSignIn(c);
    const stored = await withOrg(person.orgId, () => revokeAdminSession(db, {
      orgId: person.orgId, sessionId: person.sid, principalId: person.principalId, actorId: person.id, expiresAt: person.expiresAt,
    }));
    deleteCookie(c, COOKIE, { path: "/admin" });
    if (!stored) return page(c, messagePage("Signed out of this browser", "Too many recent sign-outs. The session is still valid on the server until it expires."), 429);
    c.header("Cache-Control", "no-store");
    return c.redirect("/admin/orders", 303);
  });

  /** The signed-in key's own shop. `?org=` may only repeat it: another shop's id finds nothing. */
  async function shopFor(c: Context, person: PersonKey) {
    const asked = c.req.query("org");
    if (asked !== undefined && asked.toLowerCase() !== person.orgId) return { shop: undefined, orgQuery: "" };
    // The key's own shop, found the way every orders page finds it (src/shop/resolve.ts).
    const shop = await resolveAdminPageShop(db, person.orgId);
    if (shop) setOrgId(shop.orgId);
    return { shop, orgQuery: "" };
  }

  app.get("/admin/orders", async (c) => {
    const person = await signedIn(c);
    if (!person) return askToSignIn(c);
    const { shop, orgQuery } = await shopFor(c, person);
    if (!shop) return page(c, messagePage("No shop", "There is no shop with that id."), 404);
    try {
      const q = (name: string) => c.req.query(name) ?? "";
      const financialStatus = parseFinancialStatus(q("financial_status")) ?? "";
      const result = await listOrders(db, shop.orgId, {
        query: q("query"), canReadPii: true, limit: PAGE_SIZE, cursor: q("cursor") || null, financialStatus,
        createdMin: parseWhen(q("from"), "from"), createdMax: parseWhen(q("to"), "to", "max"),
      });
      return page(c, listPage({ shop: shop.name, ...result, orgQuery, filters: { query: q("query"), financialStatus, from: q("from"), to: q("to") } }));
    } catch (error) {
      if (error instanceof OrderQueryError) return page(c, messagePage("Orders", error.message, shop.name), 400);
      throw error;
    }
  });

  app.get("/admin/orders/:idOrNumber", async (c) => {
    const person = await signedIn(c);
    if (!person) return askToSignIn(c);
    const { shop, orgQuery } = await shopFor(c, person);
    if (!shop) return page(c, messagePage("No shop", "There is no shop with that id."), 404);
    try {
      return page(c, detailPage({ shop: shop.name, orgId: shop.orgId, detail: await getOrder(db, shop.orgId, c.req.param("idOrNumber")), orgQuery }));
    } catch (error) {
      if (error instanceof OrderQueryError) return page(c, messagePage("Order not found", error.message, shop.name), error.status);
      throw error;
    }
  });

  return app;
}
