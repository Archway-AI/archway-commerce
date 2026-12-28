// The routes Hydrogen 2026-10 forwards to the API host. A storefront built on vercel/shop mounts `handleShopifyRoutes`, which answers some paths itself
// and sends these on to the shop's own origin, which until now answered 404:
//
//   GET /cart/<variant_id>:<qty>[,<variant_id>:<qty>…]   a cart permalink. Makes a cart through the Storefront API's cart core and redirects to Archway's checkout.
//   GET /buy/<variant_id>:<qty>[,…]                      the same permalink under UCP's /buy path.
//   GET /buy/<slug>                                      a merchant's named checkout link (src/checkout/links.ts); HEAD reads it without spending a use.
//   GET /checkout                                        the checkout redirect: to the checkout of the cart named by ?token=&key=, else to the storefront.
//   GET /.well-known/apple-developer-merchantid-domain-association   Apple Pay's domain file, served from APPLE_PAY_DOMAIN_ASSOCIATION; 404 until it is set (A12).
//   POST /.well-known/shopify/fec/produce                the analytics path (fec.ts).
//
// What each shape follows: Shopify's "Cart permalinks" reference (shopify.dev/docs/apps/build/checkout/create-cart-permalinks): the path, and the query
// parameters `discount`, `note`, `attributes[key]`, `checkout[email]` and `checkout[shipping_address][country]`, with a 302 to checkout; Hydrogen
// 2026.10's own matchers (@shopify/hydrogen core/url: CART_PERMALINK_RE `^/cart/\d+:\d+(,\d+:\d+)*$`, CHECKOUT_RE `^/checkout$`, and the well-known allowlist
// of exactly two paths). Parameters Archway has no use for (`payment`, `ref`, `storefront`, the rest of the shipping address) are ignored: the shopper
// types an address in Archway's checkout. The legacy Online Store AJAX cart API (/cart.js, /cart/add.js, /cart/update.js, /cart/change.js, /cart/clear.js) is
// not served and stays a 404: the Storefront API cart replaces it.
import { shops } from "../db/schema.ts";
import { eq, sql } from "drizzle-orm";
import { connectEnabled } from "../payments/stripe-connect-config.ts";
import { clientRetryAfter, throttled } from "../http/client-limit.ts";
import { makeLimiter } from "../orders/rate-limit.ts";
import { Hono } from "hono";
import type { Context } from "hono";
import { writeCart } from "../cart/cart.ts";
import type { CreateInput } from "../cart/cart.ts";
import type { Ctx } from "../context.ts";
import type { Db } from "../db/client.ts";
import { bindOrg, orgScope } from "../db/org-scope.ts";
import { logger } from "../ops/log.ts";
import { fecRoutes } from "./fec.ts";
import { resolveDeploymentShop } from "../shop/resolve.ts";
import { settingsFromEnv } from "../shop/settings.ts";
import { checkoutLink, checkoutOrigin } from "../checkout/origin.ts";
import { unavailableLinkPage } from "../checkout/pages.ts";
import { type Unavailable, claimLink, linkCartInput, linkState, releaseLink, SLUG } from "../checkout/links.ts";

export type HydrogenDeps = {
  /** Where shoppers reach this server (the checkout address is built on it). */
  publicUrl: string;
  /** Where a shopper goes when there is nothing to check out. */
  storefrontUrl: string;
  /** The origin the checkout address is built on: the shop's checkout host (src/checkout/origin.ts). */
  checkoutOrigin: string;
  /** The content of Apple's domain-association file, or undefined. */
  appleDomainAssociation?: string;
  connectAssociation?: { content: string; test: boolean; live: boolean };
  /** The shop selected for this request by the verified host or the explicit development binding. */
  orgId?: string;
};

export const connectAssociation = (env: NodeJS.ProcessEnv) => {
  const content = env.STRIPE_CONNECT_APPLE_PAY_DOMAIN_ASSOCIATION;
  return content ? { content, test: connectEnabled(false, env), live: connectEnabled(true, env) } : undefined;
};

export const hydrogenDepsFromEnv = (env: NodeJS.ProcessEnv, urls: { publicUrl: string; storefrontUrl: string; checkoutUrl?: string }): HydrogenDeps => ({
  connectAssociation: connectAssociation(env),
  publicUrl: urls.publicUrl, storefrontUrl: urls.storefrontUrl, checkoutOrigin: checkoutOrigin(urls), appleDomainAssociation: settingsFromEnv(env).checkout.applePayDomainAssociation || undefined,
});

const PERMALINK = /^\d+:\d+(?:,\d+:\d+)*$/;
const MAX_CODES = 5;
const MAX_ATTRIBUTES = 50;

/** The cart a permalink asks for, or null when the path or the query asks for nothing Archway can make. */
export function permalinkInput(spec: string, query: URLSearchParams): CreateInput | null {
  if (!PERMALINK.test(spec)) return null;
  const wanted = new Map<string, number>();
  for (const pair of spec.split(",")) {
    const [id, qty] = pair.split(":");
    const n = Number(qty);
    if (!Number.isSafeInteger(n) || n < 1) continue;
    wanted.set(id, (wanted.get(id) ?? 0) + n);
  }
  if (!wanted.size) return null;
  const attributes = [...query.entries()].flatMap(([k, v]) => { const m = /^attributes\[(.{1,200})\]$/.exec(k); return m ? [{ key: m[1], value: v.slice(0, 1000) }] : []; }).slice(0, MAX_ATTRIBUTES);
  const discount = query.get("discount");
  const note = query.get("note");
  const buyerIdentity = buyerHints(query);
  return {
    lines: [...wanted].map(([id, quantity]) => ({ merchandiseId: `gid://shopify/ProductVariant/${id}`, quantity })),
    ...(discount ? { discountCodes: discount.split(",").map((c) => c.trim()).filter(Boolean).slice(0, MAX_CODES) } : {}),
    ...(note ? { note: note.slice(0, 5000) } : {}),
    ...(attributes.length ? { attributes } : {}),
    ...(buyerIdentity ? { buyerIdentity } : {}),
  };
}

/** The buyer's email and two-letter country from Shopify's `checkout[...]` parameters, or undefined when neither is given. */
function buyerHints(query: URLSearchParams): CreateInput["buyerIdentity"] {
  const email = query.get("checkout[email]");
  const raw = query.get("checkout[shipping_address][country]");
  const country = raw && /^[A-Za-z]{2}$/.test(raw) ? raw.toUpperCase() : null;
  return email || country ? { ...(email ? { email } : {}), ...(country ? { countryCode: country } : {}) } : undefined;
}

export function hydrogenRoutes(db: Db, deps: HydrogenDeps, limiter = makeLimiter): Hono {
  const app = new Hono();
  const perClient = limiter({ name: "cart-permalink", max: 60, windowMs: 60_000 });
  app.use("*", orgScope());
  const noStore = (c: Context) => { c.header("Cache-Control", "no-store"); c.header("Referrer-Policy", "no-referrer"); };
  const methodNotAllowed = (c: Context) => c.text("Method Not Allowed", 405, { allow: "GET, HEAD" });
  const toStorefront = (c: Context) => { noStore(c); return c.redirect(deps.storefrontUrl || "/", 302); };
  // A permalink's or a link's 404 is no-store as well: a cached 404 would outlive the link a merchant adds a minute later.
  const buyNotFound = (c: Context) => { noStore(c); return c.json({ error: "not found" }, 404); };

  const shopOf = async (c: Context) => {
    const orgId = await resolveDeploymentShop(db, { hostname: new URL(c.req.url).hostname, orgId: deps.orgId });
    if (orgId) bindOrg(orgId);
    return orgId;
  };
  /** Makes the cart and redirects to its checkout; false when no cart with a line to check out could be made. */
  const toCheckout = async (c: Context, orgId: string, input: CreateInput, event: string): Promise<Response | false> => {
    const ctx: Ctx = { orgId, db, country: null, language: null };
    try {
      const made = await writeCart(ctx, { kind: "create", input, forCheckout: true });
      // A line Archway cannot sell (unknown, unavailable) refuses the whole cart. A sold-out line stays in the answer at quantity 0 (as Shopify's does),
      // so a cart with no line above 0 has nothing to check out.
      if (!made.cart || !made.cart.entries.some((e) => e.line.quantity > 0)) return false;
      const { token, key } = made.cart.credentials;
      noStore(c);
      return c.redirect(checkoutLink(deps.checkoutOrigin, token, key), 302);
    } catch (error) {
      logger.error(event, error);
      return false;
    }
  };
  const permalink = async (c: Context) => {
    const input = permalinkInput(c.req.param("spec")!, new URL(c.req.url).searchParams);
    if (!input) return buyNotFound(c);
    const orgId = await shopOf(c);
    if (!orgId) return buyNotFound(c);
    const wait = await clientRetryAfter(c, perClient, orgId);
    if (wait) return throttled(c, wait);
    return (await toCheckout(c, orgId, input, "hydrogen.cart_permalink_failed")) || toStorefront(c);
  };
  // Browser navigations can use the shop link. API callers and HEAD retain the JSON contract.
  const unavailable = async (c: Context, reason: Unavailable | "missing", orgId?: string) => {
    noStore(c);
    if (c.req.method === "GET" && c.req.header("accept")?.split(",")[0]?.trim() === "text/html") {
      const shop = orgId ? (await db.select({ name: shops.name }).from(shops).where(eq(shops.orgId, orgId)))[0] : null;
      return c.html(unavailableLinkPage(reason, deps.storefrontUrl || "/", shop?.name), reason === "missing" ? 404 : 410);
    }
    return reason === "missing" ? buyNotFound(c) : c.json({ error: "checkout_link_unavailable", reason }, 410);
  };

  app.get("/cart/:spec", permalink);
  app.on(["POST", "PUT", "PATCH", "DELETE"], "/cart/:spec", (c) => (PERMALINK.test(c.req.param("spec")) ? methodNotAllowed(c) : c.json({ error: "not found" }, 404)));

  // Hono answers HEAD with the GET handler (and drops the body), so the handler itself keeps HEAD from claiming a use.
  app.get("/buy/:spec", async (c) => {
    const spec = c.req.param("spec");
    if (PERMALINK.test(spec)) return permalink(c);
    if (!SLUG.test(spec)) {
      const browser = c.req.method === "GET" && c.req.header("accept")?.split(",")[0]?.trim() === "text/html";
      return unavailable(c, "missing", browser && deps.orgId ? await shopOf(c) ?? undefined : undefined);
    }
    const orgId = await shopOf(c);
    if (!orgId) return unavailable(c, "missing");
    let link: Awaited<ReturnType<typeof claimLink>>;
    try {
      if (c.req.method === "HEAD") {
        const state = await linkState(db, orgId, spec);
        if (state.kind === "missing") return unavailable(c, "missing", orgId);
        if (state.kind === "unavailable") return unavailable(c, state.reason, orgId);
        noStore(c);
        return c.body(null, 200);
      }
      link = await claimLink(db, orgId, spec);
      if (!link) {
        const state = await linkState(db, orgId, spec);
        if (state.kind === "missing") return unavailable(c, "missing", orgId);
        // A use given back between the claim and this read leaves the link active: the claim still lost to the shopper who held it.
        return unavailable(c, state.kind === "unavailable" ? state.reason : "exhausted", orgId);
      }
    } catch (error) {
      // A lock timeout or a lost connection: no cart was made, so the shopper may try again in a moment.
      logger.error("hydrogen.checkout_link_failed", error);
      noStore(c);
      return c.json({ error: "service_unavailable" }, 503);
    }
    const sent = await toCheckout(c, orgId, linkCartInput(link, buyerHints(new URL(c.req.url).searchParams)), "hydrogen.checkout_link_failed");
    if (sent) return sent;
    try {
      await releaseLink(db, orgId, link.id);
    } catch (error) {
      logger.error("hydrogen.checkout_link_release_failed", error);
    }
    return toStorefront(c);
  });
  app.on(["POST", "PUT", "PATCH", "DELETE"], "/buy/:spec", (c) => {
    const spec = c.req.param("spec");
    return PERMALINK.test(spec) || SLUG.test(spec) ? methodNotAllowed(c) : buyNotFound(c);
  });

  app.get("/checkout", (c) => {
    const token = c.req.query("token");
    const key = c.req.query("key");
    if (token && key && /^[\w-]{1,200}$/.test(token) && /^[\w-]{1,200}$/.test(key)) { noStore(c); return c.redirect(checkoutLink(deps.checkoutOrigin, token, key), 302); }
    return toStorefront(c);
  });
  app.on(["POST", "PUT", "PATCH", "DELETE"], "/checkout", methodNotAllowed);

  app.get("/.well-known/apple-developer-merchantid-domain-association", async (c) => {
    let content = deps.appleDomainAssociation;
    const association = deps.connectAssociation;
    if (!content && association && (association.live || association.test)) {
      const orgId = deps.orgId ?? await shopOf(c);
      if (orgId) {
        bindOrg(orgId);
        const host = new URL(c.req.url).hostname.toLowerCase().replace(/\.$/, "");
        const forwarded = (c.req.header("x-forwarded-host") ?? "").split(",")[0].trim().toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
        const { rowCount } = await db.execute(sql`
          select 1 from base.cm__domains d join base.cm__payment_accounts a on a.org_id = d.org_id
          where d.org_id = ${orgId} and d.verified and d.host in (${host}, ${forwarded})
            and a.payment_provider = 'stripe' and a.auth_mode = 'connect_standard' and a.retired_at is null
            and (case when a.live then ${association.live}::boolean else ${association.test} end) limit 1`);
        if (rowCount) content = association.content;
      }
    }
    if (!content) return c.json({ error: "not found" }, 404);
    return c.body(content, 200, { "content-type": "text/plain; charset=utf-8", "cache-control": deps.appleDomainAssociation ? "public, max-age=3600" : "no-store", "x-content-type-options": "nosniff" });
  });

  app.route("/", fecRoutes(db, deps, undefined, limiter));
  return app;
}
