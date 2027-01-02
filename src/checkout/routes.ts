// Shopper-facing routes: the cart's checkout URL and the Stripe success page.
import { buyerLinks } from "../digital/store.ts";
import { braintreeMethods, customizedMethods, type CheckoutPaymentMethod } from "./payment-methods.ts";
import { expressCheckout } from "./express.ts";
import { linePrice, shopperPrices } from "../orders/imported-refunds.ts";
import { clientRetryAfter, throttled } from "../http/client-limit.ts";
import { makeLimiter, type LimiterFactory } from "../orders/rate-limit.ts";
import { hostedCredential, hostedGateway, confirmHostedCard } from "./hosted-card.ts";
import { cardPolicy, challengeDocument, startChallenge, verifyInstrument } from "./braintree-3ds.ts";
import { checkoutGateway, confirmBraintree, revisionOf, venmoClientOptions } from "./braintree.ts";
import { isEmail } from "./assets/fields.js";
import { createHash, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import type { Context, MiddlewareHandler } from "hono";
import { verifyPrePaymentLandedCost } from "../landed-cost/service.ts";
import { withReadOnlyOrgTx, withTx } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { domainShop } from "../db/preorg.ts";
import { deliverWebhooksInBackground, type EventsConfig } from "../events/webhooks.ts";
import type { EmailDeps } from "../email/config.ts";
import { readBoundedText } from "../http/body.ts";
import { isAllowedBrowserOrigin, requestPublicOrigin } from "../http/request-origin.ts";
import { carts, checkouts } from "../db/schema.ts";
import { deliverEmailsInBackground } from "../email/deliver.ts";
import { shopContactAddress, wouldSendTo } from "../email/config.ts";
import { checkoutDone, markCheckoutDone } from "./done-cookie.ts";
import { checkoutCsp, checkoutFraudDevice, checkoutImageAllowed, checkoutPage, hasAddressElement, pageContextOf, reviewCsp, shopBrand, thanksCsp, zeroDueReviewPage } from "./checkout-page.ts";
import type { CheckoutClient } from "./checkout-page.ts";
import { readPageShop } from "./page-data.ts";
import type { PageShop } from "./page-data.ts";
import { validDeviceData } from "../payments/braintree-sdk.ts";
import { fastlaneDomainsFor, type CheckoutDeps } from "./config.ts";
import { logoHosts, notCompletedPage, paidCartPage, refusalPage, unknownSessionPage } from "./pages.ts";
import type { Brand } from "./pages.ts";
import { ASSET_PATH, CHECKOUT_MODULE_LINKS, compressedAsset, PIXEL_RUNTIME, providerAdapterUrl } from "./asset-names.ts";
import type { PaymentProviderId } from "./asset-names.ts";
import { adyenCheckoutPurchase } from "../payments/adyen-adapter.ts";
import { adyenGatewayFor, adyenReturnUrl, adyenRouteOf, confirmAdyen, isCheckoutHandle, type AdyenReturn } from "./adyen.ts";
import { fakeStripeRoutes } from "./fake-stripe-routes.ts";
import { thanksLink } from "./origin.ts";
import { awaitCommitDurationMs } from "./order-timing.ts";
import { orderPaymentMethod } from "./payment-method.ts";
import { orderStatusLink, STATUS_LINK_TTL_MS } from "../customer/crypto.ts";
import { pendingPage, thanksPage } from "./thanks-page.ts";
import { StatusReconciler } from "./status-reconcile.ts";
import type { ReconcileOptions } from "./status-reconcile.ts";
import { closingState, confirmZeroDueSession, createSession, REFUSAL_STATUS, resolveSession } from "./core.ts";
import { signZeroDueConfirmToken, verifyZeroDueConfirmToken } from "./free.ts";
import { allowedCountries } from "./start.ts";
import { changeCheckoutDiscount } from "./discount.ts";
import { changeCheckoutStoreCredit } from "./store-credit.ts";
import { submitBlock } from "./block-submit.ts";
import { appendServerTiming, shopServerTimingEnabled } from "../ops/server-timing.ts";
import { pageBlocks, pendingSurveyStyle } from "./block-page.ts";
import { storedTheme, withThemeCsp } from "./theme.ts";
import { themeRenderFor } from "../shop/checkout-theme.ts";
import { isPhone, marketingChoice, setMarketingChoice, setPagePhone } from "./consent.ts";
import { routedShopOf } from "../shop/resolve.ts";
import { checkoutCollectRoutes } from "./collect.ts";
import { pixelFrame, withPixelFrames } from "../pixels/custom.ts";
import { pagePixelsFrom, servablePixel } from "../pixels/store.ts";

const PLAIN_CSP = "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";
/** PLAIN_CSP, with the host of the shop's logo when the page shows one. */
const plainCsp = (brand: Brand) => PLAIN_CSP.replace("img-src 'self'", ["img-src 'self'", ...logoHosts(brand.logoUrl)].join(" "));


/** The page's own forms: the discount box (a cart key, a Stripe session id and a code of at most 255 characters) and the consent box (a session id and a phone) fit well inside. */
const PAGE_FORM_BODY_BYTES = 4096;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** How long the thank-you page shows a bought gift card's full code after the card was issued. */
const GIFT_CODE_SHOWN_MS = 24 * 3600 * 1000;
function isFormObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
const parseJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };
/** The grant's one Stripe read: a safe read, so one bounded retry inside this deadline. */
const GRANT_TIMEOUT_MS = 5_000;
/** An Adyen redirect return: a redirectResult is opaque and bounded; a sessionResult is printable ASCII (adyen-adapter.ts). */
const ADYEN_RETURN_BODY_BYTES = 16 * 1024;
const REDIRECT_RESULT = /^[\x21-\x7e]{1,12000}$/;
const SESSION_RESULT = /^[\x21-\x7e]{1,4096}$/;

export function notConfiguredMessage(env: NodeJS.ProcessEnv = process.env): string {
  if (env.NODE_ENV !== "production" && env.ARCHWAY_ENV === "local") {
    return "Checkout is not configured on this server. Add Stripe, PayPal, or Braintree test credentials in Merchant Admin under Settings -> Payments, or apply demo gift card DEMO-GIFT-CARD-2026 on a cart under $100 to test a $0 order.";
  }
  return "Checkout is not configured on this server.";
}

/** A Stripe checkout page's payment client: its mode from its publishable key, its grant on its own path, its adapter from the closed registry. */
export function stripeClient(token: string, publishableKey: string): CheckoutClient {
  return {
    provider: "stripe", live: publishableKey.startsWith("pk_live_"), locale: "en", handle: null,
    grantPath: `/checkouts/cn/${encodeURIComponent(token)}/grant`, adapterSrc: providerAdapterUrl("stripe")!,
  };
}

/** `reconcile`: the bounds of the thank-you page's late-webhook fallback (status-reconcile.ts); tests move its clock. */
/** `events`: the shop's webhook subscribers, sent to at once when the status fallback makes an order (as the cron would later). */
export function checkoutRoutes(db: Db, deps: CheckoutDeps, email?: EmailDeps, opts: { reconcile?: ReconcileOptions; events?: EventsConfig; limiter?: LimiterFactory } = {}): Hono {
  const app = new Hono();
  app.route("/", fakeStripeRoutes(deps));
  const limiter = opts.limiter ?? makeLimiter;
  const discounts = limiter({ name: "checkout-discount", max: 30, windowMs: 5 * 60_000 });
  const consentLimit = limiter({ name: "checkout-consent", max: 60, windowMs: 60_000 });
  const paymentLimit = limiter({ name: "checkout-payment", max: 60, windowMs: 60_000 });
  const completeLimit = limiter({ name: "checkout-complete", max: 60, windowMs: 60_000 });
  const confirmSecret = deps.statusLinkSecret ?? randomBytes(32).toString("base64url");
  const tipLimit = limiter({ name: "checkout-tip", max: 60, windowMs: 60_000 });
  const thanksLimit = limiter({ name: "checkout-thanks", max: 60, windowMs: 60_000 });
  const statusLimit = limiter({ name: "checkout-status", max: 120, windowMs: 60_000 });
  const express = expressCheckout(db, deps, {
    quote: limiter({ name: "checkout-express-quote", max: 60, windowMs: 60_000 }),
    session: limiter({ name: "checkout-express-session", max: 20, windowMs: 60_000 }),
    discounts,
  }, { events: opts.events, email });
  app.use("/checkout/express/*", express.guard);
  app.get("/checkout/express/config", c => express.handle(c, "config"));
  app.post("/checkout/express/quote", c => express.handle(c, "quote"));
  app.post("/checkout/express/session", c => express.handle(c, "session"));
  const reconciler = new StatusReconciler(db, deps, email, opts.reconcile, opts.events);
  const paypalFunding = (currency: string, paymentMethods: readonly CheckoutPaymentMethod[] | null | undefined) => {
    const wallets = deps.paypalWallets;
    const offered = (["paypal", "venmo"] as const).filter(method =>
      (method !== "venmo" || currency === "USD") && (!wallets?.length || wallets.includes(method)));
    return customizedMethods(offered, paymentMethods, true, "ACCELERATED_CHECKOUT")
      .flatMap(method => method === "paypal" ? ["paypal", "paylater"] : ["venmo"]);
  };

  // Current content hashes from asset-names.ts are cached for good. The plain names keep the short
  // cache they had. A hash this release did not make (a page from another release, mid-deploy) gets today's bytes with the short cache, so nothing
  // stale is cached for good. providers/ holds only the adapters the closed registry names; any other name there is a 404.
  app.get(`${ASSET_PATH}/:file{(?:providers/stripe|providers/braintree|providers/braintree-3ds|providers/adyen|providers/paypal|providers/nmi|providers/authorizenet|hosted-card|express-embed|tip|checkout|analytics|fields|thanks|pending|order-status|pixels)(?:\\.[0-9a-f]+)?\\.(?:js|css)}`, (c) => {
    const file = c.req.param("file");
    const asset = compressedAsset(file, c.req.header("accept-encoding"));
    if (!asset) return c.notFound();
    if (asset.plain === "express-embed.js") c.header("Access-Control-Allow-Origin", "*");
    c.header("Content-Type", asset.contentType);
    c.header("Cache-Control", asset.cacheControl);
    c.header("Vary", "Accept-Encoding");
    if (asset.encoding) c.header("Content-Encoding", asset.encoding);
    c.header("X-Content-Type-Options", "nosniff");
    return c.body(asset.body);
  });

  // Every HTML page of this module: no framing, no sniffing, and a policy that allows no script unless the page sets its own.
  const pageHeaders: MiddlewareHandler = async (c, next) => {
    await next();
    if (!(c.res.headers.get("Content-Type") ?? "").startsWith("text/html")) return;
    c.res.headers.set("X-Content-Type-Options", "nosniff");
    if (!c.res.headers.has("Content-Security-Policy")) c.res.headers.set("Content-Security-Policy", PLAIN_CSP);
  };
  app.use("/checkout/*", pageHeaders);
  app.use("/checkouts/*", pageHeaders);
  app.use("/orders/*", pageHeaders);

  // A custom pixel's sandbox page: the page's iframe, sandbox="allow-scripts" only, loads it, so it runs with an opaque origin and reaches only
  // the hosts its policy names (src/pixels/custom.ts pixelFrame). It carries no session, cart or customer: the pixel's code, which every shopper is sent.
  // Only a connected pixel whose stored values still pass today's rules is served; anything else is a 404.
  app.get("/checkouts/pixels/:orgId/:pixelId", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const orgId = c.req.param("orgId"), pixelId = c.req.param("pixelId");
    if (!UUID.test(orgId) || !UUID.test(pixelId)) return c.text("Not found", 404);
    const pixel = await servablePixel(db, orgId, pixelId);
    if (!pixel) return c.text("Not found", 404);
    let frame: { html: string; csp: string };
    try { frame = pixelFrame(pixel, PIXEL_RUNTIME); } catch { return c.text("Not found", 404); }
    c.header("Content-Security-Policy", frame.csp);
    return c.html(frame.html);
  });

  // /checkouts/cn/<token> is Shopify's path, the one a shop's domain proxies here; /checkout/<token> is the address links carried before it.
  app.get("/checkouts/cn/:token", checkoutPageHandler);
  app.get("/checkout/:token", checkoutPageHandler);
  app.post("/checkouts/cn/:token/complete", completeZeroDueHandler);
  app.post("/checkout/:token/complete", completeZeroDueHandler);
  app.post("/checkouts/cn/:token/tip", checkoutPageHandler);
  // The "Email me with news and offers" box, and the optional phone field (consent.ts). The Stripe session id in the body is the page's own secret;
  // it must belong to this cart.
  app.post("/checkouts/cn/:token", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const wait = await clientRetryAfter(c, consentLimit, deps.paymentsShop);
    if (wait) return throttled(c, wait);
    if (!isAllowedBrowserOrigin(c.req.raw, [deps.checkoutOrigin])) return c.json({ error: "Forbidden" }, 403);
    if ((c.req.header("Content-Type") ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return c.json({ error: "Send JSON" }, 415);
    const text = await readBoundedText(c.req.raw, PAGE_FORM_BODY_BYTES);
    if (text === null) return c.json({ error: "Request body too large" }, 413);
    const body = parseJson(text) as { sessionId?: unknown; acceptsMarketing?: unknown; phone?: unknown } | null;
    if (body && typeof body.sessionId === "string" && body.sessionId && "phone" in body && body.acceptsMarketing === undefined) {
      const phone = typeof body.phone === "string" ? body.phone.trim() : body.phone;
      if (phone !== null && (typeof phone !== "string" || (phone !== "" && !isPhone(phone)))) return c.json({ error: "phone must be a phone number, or null" }, 400);
      const saved = await setPagePhone(db, c.req.param("token") ?? "", body.sessionId, phone || null, await hostShop(c));
      return saved === "saved" ? c.body(null, 204) : saved === "refused" ? c.json({ error: "This checkout does not take an optional phone" }, 409) : c.json({ error: "Not found" }, 404);
    }
    if (!body || typeof body.sessionId !== "string" || !body.sessionId || typeof body.acceptsMarketing !== "boolean") return c.json({ error: "Send { sessionId, acceptsMarketing } or { sessionId, phone }" }, 400);
    return (await setMarketingChoice(db, c.req.param("token") ?? "", body.sessionId, body.acceptsMarketing, await hostShop(c))) ? c.body(null, 204) : c.json({ error: "Not found" }, 404);
  });
  app.post("/checkouts/blocks", async c => submitBlock(c, db, deps, await hostShop(c), opts.events));

  // The page's short-lived client grant (ADR §7): the provider credential its adapter mounts with, for this checkout only. Same-origin JSON from the
  // checkout page itself (its Origin, or the shop's checkout domain that proxies here); the body carries the cart's secret key and the page's own
  // session id, which must be this cart's open checkout, on the shop whose domain served the request. Nothing here is logged, and nothing is cached.
  app.get("/checkouts/cn/:token/3ds", c => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const origin = requestPublicOrigin(c.req.raw);
    if (origin !== deps.challengeOrigin || origin === deps.checkoutOrigin || !deps.threeDSecureSecret) return c.notFound();
    const doc = challengeDocument(origin, c.req.query("c") ?? "", deps.threeDSecureSecret);
    if (!doc) return c.notFound();
    c.header("Content-Security-Policy", doc.csp);
    return c.html(doc.html);
  });
  app.post("/checkouts/cn/:token/3ds-start", c => paymentRequest(c, false, true));
  app.post("/checkouts/cn/:token/grant", (c) => paymentRequest(c, false));
  app.post("/checkouts/cn/:token/confirm", (c) => paymentRequest(c, true));
  async function paymentRequest(c: Context, confirm: boolean, start = false) {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const wait = await clientRetryAfter(c, paymentLimit, deps.paymentsShop);
    if (wait) return throttled(c, wait);
    if (!isAllowedBrowserOrigin(c.req.raw, [deps.checkoutOrigin])) return c.json({ error: "Forbidden" }, 403);
    if ((c.req.header("Content-Type") ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return c.json({ error: "Send JSON" }, 415);
    // Allow JSON escaping of the collector payload only on confirmation.
    const text = await readBoundedText(c.req.raw, PAGE_FORM_BODY_BYTES + (confirm ? 6 * 8192 : 0));
    if (text === null) return c.json({ error: "Request body too large" }, 413);
    const input = parseJson(text);
    const body = isFormObject(input) ? input : null;
    const proof = body ? proofOf(body) : null;
    if (!body || !proof || typeof body.sessionId !== "string" || !body.sessionId) return c.json({ error: "Send { key, sessionId }" }, 400);
    const { sessionId } = body;
    const hostOrgId = await hostShop(c);
    const read = () => grantCheckout(c.req.param("token") ?? "", proof, sessionId, hostOrgId);
    const owned = await read();
    if (!owned) return c.json({ error: "Not found" }, 404);
    if (start && owned.provider !== "braintree") return c.notFound();
    if (owned.provider === "paypal") {
      const { checkout } = owned;
      const revision = revisionOf(checkout);
      if (checkout.version !== 1 || checkout.stripeSessionId || checkout.providerPaymentId || checkout.expiresAt <= new Date() ||
          checkout.closeRequestedAt || body.revision !== revision) return c.json({ error: "Checkout no longer active" }, 409);
      const gateway = await hostedGateway(db, deps, checkout).catch(() => undefined);
      if (!gateway || !deps.paypal) return c.json({ error: "Payment unavailable" }, 503);
      if (!confirm) {
        if (Object.keys(body).some(k => !["key", "sessionId", "revision"].includes(k))) return c.json({ error: "Invalid grant request" }, 400);
        const { clientId, live, merchantId } = deps.paypal;
        const funding = paypalFunding(checkout.currency, checkout.paymentSelection?.paymentMethods);
        return c.json({ provider: "paypal", revision, live, clientId, merchantId, currency: checkout.currency, funding,
          intent: checkout.captureMethod === "automatic" ? "capture" : "authorize" });
      }
      if (Object.keys(body).some(k => !["key", "sessionId", "revision", "email", "orderID"].includes(k)) ||
          body.orderID !== sessionId || typeof body.email !== "string" || body.email.length > 254 || !isEmail(body.email))
        return c.json({ error: "Invalid payment submission" }, 400);
      const state = await confirmHostedCard(db, gateway, checkout, body.email.trim(), sessionId)
        .catch(error => error?.reason === "landed_cost_unavailable" ? "stale" : "pending");
      if (state === "pending") return c.json({ state });
      if (state === "refused") return c.json({ code: "payment_declined", error: "Your payment was declined. Try another payment method." }, 402);
      return c.json({ error: "Checkout no longer active" }, 409);
    }
    if (owned.provider === "nmi" || owned.provider === "authorizenet") {
      const { checkout, provider } = owned;
      const config = deps.hostedCard;
      const revision = revisionOf(checkout);
      if (checkout.version !== 1 || checkout.stripeSessionId || checkout.providerPaymentId || checkout.expiresAt <= new Date() ||
          checkout.closeRequestedAt || body.revision !== revision) return c.json({ error: "Checkout no longer active" }, 409);
      const gateway = await hostedGateway(db, deps, checkout).catch(() => undefined);
      if (!gateway || config?.provider !== provider) return c.json({ error: "Payment unavailable" }, 503);
      if (!confirm) {
        if (Object.keys(body).some(k => !["key", "sessionId", "revision"].includes(k))) return c.json({ error: "Invalid grant request" }, 400);
        const keys = config.provider === "nmi" ? { tokenizationKey: config.tokenizationKey }
          : { apiLoginId: config.apiLoginId, clientKey: config.clientKey };
        return c.json({ provider, revision, live: config.live, ...keys });
      }
      const token = hostedCredential(provider, body);
      if (!token || typeof body.email !== "string" || body.email.length > 254 || !isEmail(body.email))
        return c.json({ error: "Invalid payment submission" }, 400);
      const state = await confirmHostedCard(db, gateway, checkout, body.email.trim(), token)
        .catch(error => error?.reason === "landed_cost_unavailable" ? "stale" : "pending");
      if (state === "pending") return c.json({ state });
      if (state === "refused") return c.json({ code: "payment_declined", error: "Your payment was declined. Try another payment method." }, 402);
      return c.json({ error: "Checkout no longer active" }, 409);
    }
    if (confirm && owned.landedCostMode === "ddp" && (owned.provider === "stripe" || owned.provider === "adyen")) {
      const ready = await withTx(db, tx => verifyPrePaymentLandedCost(tx, owned.orgId, owned.id), { orgId: owned.orgId })
        .then(() => true, () => false);
      return ready ? c.json({ state: "ready" }) : c.json({ error: "landed_cost_unavailable" }, 409);
    }
    if (owned.provider === "braintree") {
      const { checkout } = owned;
      // A migrated or unconfigured checkout must never issue a grant for a foreign session.
      if (!deps.registry || checkout.stripeSessionId || !checkout.providerSessionId?.startsWith("bt_sess_"))
        return c.json({ error: "Payment unavailable" }, 501);
      const revision = revisionOf(checkout);
      if (checkout.version !== 1 || checkout.providerPaymentId || checkout.expiresAt <= new Date() || checkout.closeRequestedAt ||
          ((confirm || start || body.revision !== undefined) && revision !== body.revision)) return c.json({ error: "Checkout no longer active" }, 409);
      const gateway = await checkoutGateway(db, deps, checkout).catch(() => undefined);
      if (!gateway) return c.json({ error: "Payment unavailable" }, 503);
      const origin = c.req.header("Origin")!;
      const cards = await cardPolicy(db, deps, checkout, gateway, origin).catch(() => undefined);
      if (!cards) return c.json({ error: "Inactive checkout" }, 409);
      const methods = braintreeMethods(checkout.currency, cards.shopCountry, cards.blocked, checkout.paymentSelection?.paymentMethods);
      if ((start || cards.required) && origin !== deps.checkoutOrigin && hostOrgId !== checkout.orgId) return c.json({ error: "Forbidden" }, 403);
      if (start) {
        if (typeof body.nonce !== "string" || !body.nonce.trim() ||
            (body.mode !== undefined && body.mode !== "iframe" && body.mode !== "popup")) return c.json({ error: "Invalid challenge" }, 400);
        if (!methods.includes("card") || !cards.challengeOrigin || !deps.threeDSecureSecret)
          return c.json({ error: "Verification unavailable" }, 503);
        const grant = await startChallenge(gateway, checkout, owned.token, body.nonce, origin, cards.challengeOrigin,
          deps.threeDSecureSecret, body.mode === "popup" ? "popup" : "iframe").catch(() => undefined);
        return grant ? c.json(grant) : c.json({ error: "Card unavailable" }, 409);
      }
      if (confirm) {
        if ((body.deviceData !== undefined && !validDeviceData(body.deviceData)) || (body.method !== undefined && body.method !== "venmo" && !(cards.required && body.method === "paypal")) ||
            typeof body.nonce !== "string" || !body.nonce.trim() || typeof body.email !== "string" || body.email.length > 254 || !isEmail(body.email)) {
          return c.json({ error: "Invalid payment submission" }, 400);
        }
        const instrument = await verifyInstrument(gateway, checkout, cards, origin, deps.threeDSecureSecret, body.nonce, body)
          .catch(() => undefined);
        if (!instrument) return c.json({ error: "Payment verification failed" }, 409);
        const state = await confirmBraintree(db, gateway, checkout, body.email.trim(), body.nonce, body.deviceData, instrument)
          .catch(error => error?.reason === "landed_cost_unavailable" ? "stale" : "pending");
        if (state === "pending") return c.json({ state });
        if (state === "refused") return c.json({ code: "payment_declined", error: "Your payment was declined. Try another payment method." }, 402);
        return c.json({ error: "Checkout no longer active" }, 409);
      }
      const domains = cards.required || !methods.includes("card") ? undefined : await fastlaneDomainsFor(db, checkout.orgId, deps);
      const result = await gateway.clientToken({ sessionId, timeoutMs: GRANT_TIMEOUT_MS, retries: 0, domains });
      if (!result.ok) return c.json({ error: "The payment provider did not answer." }, 502);
      const current = await read();
      if (!current || current.checkout.id !== checkout.id || current.checkout.providerPaymentId || current.checkout.closeRequestedAt ||
          current.checkout.expiresAt <= new Date() || revisionOf(current.checkout) !== revision) return c.json({ error: "Checkout no longer active" }, 409);
      return c.json({ provider: "braintree", clientToken: result.value.clientToken, merchantAccountId: gateway.merchantAccountId, revision,
        intent: checkout.captureMethod === "automatic" ? "capture" : "authorize",
        ...(domains || body.fastlane === true ? { fastlane: !!domains } : {}),
        ...(methods.includes("venmo") ? { venmo: venmoClientOptions(checkout, result.value.storeInVaultOnSuccess, gateway.venmoProfileId) } : {}) });
    }
    if (confirm) return c.json({ error: "Not found" }, 404);
    if (owned.provider === "adyen") return adyenGrant(c, owned);
    if (owned.provider !== "stripe") return c.json({ error: "This checkout's payment provider has no client grant yet" }, 501);
    if (!deps.stripe) return c.json({ error: "Checkout is not configured on this server." }, 503);
    let session: Awaited<ReturnType<NonNullable<CheckoutDeps["stripe"]>["retrieveSession"]>>;
    try {
      session = await deps.stripe.retrieveSession(body.sessionId, { timeoutMs: GRANT_TIMEOUT_MS, retries: 1 });
    } catch {
      return c.json({ error: "The payment provider did not answer. Try again." }, 502);
    }
    // A session that has ended (paid, expired, or replaced by a newer tab) grants nothing: the page offers a fresh checkout instead.
    if (session.id !== body.sessionId || session.status !== "open") return c.json({ error: "This checkout session is no longer active" }, 409);
    return c.json({ provider: "stripe", clientSecret: typeof session.client_secret === "string" ? session.client_secret : null });
  }
  /**
   * What a page request proves the checkout with: the cart's secret key, or (an Adyen page Adyen returned the shopper to, which never carries the
   * key) the checkout's random handle. Exactly one of the two; null otherwise.
   */
  function proofOf(body: { key?: unknown; h?: unknown }): { key: string } | { handle: string } | null {
    if (body.key !== undefined && (typeof body.key !== "string" || !body.key || body.key.length > 255)) return null;
    const key = body.key ?? null;
    const handle = body.h === undefined ? null : isCheckoutHandle(body.h) ? body.h : undefined;
    if (handle === undefined || (key === null) === (handle === null)) return null;
    return key !== null ? { key } : { handle: handle! };
  }

  /**
   * The open checkout a grant request proves it owns: the cart by its token and the hash of its secret key, or by its token and the checkout's
   * handle for an Adyen checkout only (in this server's payments shop, and on the shop whose verified domain served the request), whose open
   * checkout's session is the page's own. Undefined for anything else.
   */
  async function grantCheckout(token: string, proof: { key: string } | { handle: string }, sessionId: string, hostOrgId: string | undefined) {
    const owns = "key" in proof
      ? eq(carts.keySha256, createHash("sha256").update(proof.key).digest("hex"))
      : and(eq(checkouts.checkoutHandle, proof.handle), eq(checkouts.paymentProvider, "adyen"));
    const found = await db.select({ checkout: checkouts, provider: checkouts.paymentProvider }).from(carts)
      .innerJoin(checkouts, and(eq(checkouts.orgId, carts.orgId), eq(checkouts.cartId, carts.id), eq(checkouts.status, "open")))
      .where(and(eq(carts.token, token), owns, deps.paymentsShop ? eq(carts.orgId, deps.paymentsShop) : undefined,
        hostOrgId ? eq(carts.orgId, hostOrgId) : undefined)).limit(2);
    const row = found.length === 1 ? found[0] : undefined;
    const provider: PaymentProviderId = row?.provider ?? "stripe";
    if ("handle" in proof && provider !== "adyen") return undefined;
    const pageSession = provider === "stripe" ? row?.checkout.stripeSessionId : row?.checkout.providerSessionId;
    if (!row || !pageSession || pageSession !== sessionId) return undefined;
    return { ...row.checkout, provider, checkout: row.checkout, token };
  }
  type Owned = NonNullable<Awaited<ReturnType<typeof grantCheckout>>>;

  /**
   * An Adyen checkout's grant: the same session again, under the checkout's own Idempotency-Key, so Adyen answers with its session data. Only the
   * checkout's frozen route may answer, and only with the session the page already names; anything else grants nothing.
   */
  async function adyenGrant(c: Context, owned: Owned) {
    const config = deps.adyen?.(owned.orgId);
    const route = config && adyenRouteOf(owned, config);
    const gateway = route && adyenGatewayFor(db, deps, route);
    if (!config || !gateway || owned.totalMinor === null || !isCheckoutHandle(owned.checkoutHandle)) return c.json({ error: "Checkout is not configured on this server." }, 503);
    // The start's own request again (src/checkout/adyen.ts): same key, same facts, same handle-keyed return address (never the cart's key), so
    // Adyen answers with the same session.
    const purchase = adyenCheckoutPurchase({ ...owned, totalMinor: owned.totalMinor }, adyenReturnUrl(deps.checkoutOrigin, owned.token, owned.checkoutHandle));
    const session = await gateway.createSession(purchase, { timeoutMs: GRANT_TIMEOUT_MS, retries: 0 });
    if (!session.ok) {
      return session.error.kind === "provider" && session.error.code === "conflict"
        ? c.json({ error: "This checkout session is no longer active" }, 409)
        : c.json({ error: "The payment provider did not answer. Try again." }, 502);
    }
    if (session.value.id !== owned.providerSessionId) return c.json({ error: "This checkout session is no longer active" }, 409);
    return c.json({ provider: "adyen", sessionId: session.value.id, sessionData: session.value.clientRef, clientKey: config.clientKey,
      environment: config.live ? "live" : "test", revision: String(owned.version) });
  }

  // An Adyen redirect return (3DS, a redirect method), from the checkout page Adyen sent the shopper back to: the same same-origin JSON, size and
  // ownership checks as the grant (cart token, the checkout's handle or the cart's key hash, the page's own session, the serving shop). A redirectResult goes to /payments/details,
  // a sessionResult to GET /sessions/{id}; the answer only says what the page shows next. The signed webhook alone settles. Nothing is logged.
  app.post("/checkouts/cn/:token/adyen-confirm", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const wait = await clientRetryAfter(c, paymentLimit, deps.paymentsShop);
    if (wait) return throttled(c, wait);
    if (!isAllowedBrowserOrigin(c.req.raw, [deps.checkoutOrigin])) return c.json({ error: "Forbidden" }, 403);
    if ((c.req.header("Content-Type") ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return c.json({ error: "Send JSON" }, 415);
    const text = await readBoundedText(c.req.raw, ADYEN_RETURN_BODY_BYTES);
    if (text === null) return c.json({ error: "Request body too large" }, 413);
    const body = parseJson(text) as { key?: unknown; h?: unknown; sessionId?: unknown; redirectResult?: unknown; sessionResult?: unknown } | null;
    const redirect = typeof body?.redirectResult === "string" && REDIRECT_RESULT.test(body.redirectResult) ? body.redirectResult : null;
    const result = typeof body?.sessionResult === "string" && SESSION_RESULT.test(body.sessionResult) ? body.sessionResult : null;
    const proof = body ? proofOf(body) : null;
    if (!body || !proof || typeof body.sessionId !== "string" || !body.sessionId || (redirect === null) === (result === null)) {
      return c.json({ error: "Send { h, sessionId, redirectResult } or { h, sessionId, sessionResult }" }, 400);
    }
    const owned = await grantCheckout(c.req.param("token") ?? "", proof, body.sessionId, await hostShop(c));
    if (!owned || owned.provider !== "adyen") return c.json({ error: "Not found" }, 404);
    const config = deps.adyen?.(owned.orgId);
    if (!config) return c.json({ error: "Checkout is not configured on this server." }, 503);
    const given: AdyenReturn = redirect !== null ? { redirectResult: redirect } : { sessionResult: result! };
    const state = await confirmAdyen(db, deps, config, owned, given).catch(() => "pending" as const);
    if (state === "unavailable") return c.json({ error: "Checkout is not configured on this server." }, 503);
    if (state === "refused") return c.json({ state, error: "The payment was not completed. Try again or use another payment method." }, 409);
    return c.json({ state });
  });

  // The order summary's discount code box (discount.ts). JSON only, so a cross-site form cannot post it; the body carries the cart's secret key and
  // the page's own Stripe session id, which must be this cart's open checkout. The page loads again on success, which starts the fresh session.
  app.post("/checkouts/cn/:token/discount", async (c) => {
    c.header("Cache-Control", "no-store");
    if ((c.req.header("Content-Type") ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return c.json({ error: "Send JSON" }, 415);
    const text = await readBoundedText(c.req.raw, PAGE_FORM_BODY_BYTES);
    if (text === null) return c.json({ error: "Request body too large" }, 413);
    const body = parseJson(text) as { key?: unknown; sessionId?: unknown; code?: unknown; remove?: unknown } | null;
    if (!body || typeof body.key !== "string" || !body.key || typeof body.sessionId !== "string" || !body.sessionId || typeof body.code !== "string" || (body.remove !== undefined && typeof body.remove !== "boolean")) {
      return c.json({ error: "Send { key, sessionId, code, remove? }" }, 400);
    }
    const outcome = await changeCheckoutDiscount(db, deps, { token: c.req.param("token") ?? "", key: body.key, sessionId: body.sessionId, code: body.code, remove: body.remove === true, hostOrgId: await hostShop(c) },
      orgId => clientRetryAfter(c, discounts, orgId));
    switch (outcome.kind) {
      case "throttled": return throttled(c, outcome.seconds);
      case "not_found": return c.json({ error: "Not found" }, 404);
      case "refused": return c.json({ error: outcome.message }, 422);
      case "changed": return c.json({ discountCodes: outcome.codes });
    }
  });
  app.post("/checkouts/cn/:token/store-credit", async (c) => {
    c.header("Cache-Control", "no-store");
    if ((c.req.header("Content-Type") ?? "").split(";")[0].trim().toLowerCase() !== "application/json") return c.json({ error: "Send JSON" }, 415);
    const text = await readBoundedText(c.req.raw, PAGE_FORM_BODY_BYTES);
    if (text === null) return c.json({ error: "Request body too large" }, 413);
    const body = parseJson(text) as { key?: unknown; sessionId?: unknown; apply?: unknown } | null;
    if (!body || typeof body.key !== "string" || !body.key || typeof body.sessionId !== "string" || !body.sessionId || typeof body.apply !== "boolean") {
      return c.json({ error: "Send { key, sessionId, apply }" }, 400);
    }
    const outcome = await changeCheckoutStoreCredit(db, deps, { token: c.req.param("token") ?? "", key: body.key, sessionId: body.sessionId, apply: body.apply, hostOrgId: await hostShop(c) },
      orgId => clientRetryAfter(c, discounts, orgId));
    switch (outcome.kind) {
      case "throttled": return throttled(c, outcome.seconds);
      case "not_found": return c.json({ error: "Not found" }, 404);
      case "refused": return c.json({ error: outcome.message }, 422);
      case "changed": return c.json({ useStoreCredit: outcome.useStoreCredit });
    }
  });
  /** The shop whose verified domain the request came to, if its host is one; the page itself is refused on another shop's domain (src/shop/resolve.ts). */
  async function hostShop(c: Context): Promise<string | undefined> {
    return (await domainShop(db, new URL(c.req.url).hostname.replace(/\.$/, "")))?.orgId;
  }
  /**
   * The shop a page with no proved cart or order may name: the one whose verified domain served the request, else the one shop this server takes
   * payments for. None on a shared host: nothing in such a request says which shop it is for.
   */
  async function requestBrand(c: Context): Promise<Brand> {
    const orgId = (await hostShop(c)) ?? deps.paymentsShop;
    return orgId ? shopBrand(db, orgId) : {};
  }
  function parseFormTip(form: URLSearchParams): unknown {
    const choice = form.get("bps");
    if (choice === "custom" || (!form.has("bps") && form.has("minor"))) return { minor: form.get("minor") };
    if (form.has("bps")) return { bps: choice && /^\d{1,4}$/.test(choice) ? Number(choice) : null };
    if (form.has("tip")) {
      try { return JSON.parse(form.get("tip")!); } catch { return null; }
    }
    return undefined;
  }

  async function checkoutPageHandler(c: Context) {
    if (requestPublicOrigin(c.req.raw) === deps.challengeOrigin && deps.challengeOrigin !== deps.checkoutOrigin) return c.notFound();
    // The URL holds the cart's secret key, so nothing may cache it or pass it on as a referrer.
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    // A page names its checkout by the cart's key or, after Adyen's redirect, the checkout's handle: never both (as the grant and the return).
    if (c.req.query("key") !== undefined && c.req.query("h") !== undefined) {
      const brand = await requestBrand(c);
      c.header("Content-Security-Policy", plainCsp(brand));
      return c.html(refusalPage("This checkout link is not valid.", deps.storefrontUrl, brand, deps.cartUrl), 400);
    }
    let tip: unknown;
    if (c.req.method === "POST") {
      const wait = await clientRetryAfter(c, tipLimit, deps.paymentsShop);
      if (wait) return throttled(c, wait);
      // Browsers may send a null Origin on a no-referrer form navigation.
      const sameOriginForm = c.req.header("Origin") === "null" && c.req.header("Sec-Fetch-Site") === "same-origin"
        && c.req.header("Sec-Fetch-Mode") === "navigate";
      if (!sameOriginForm && !isAllowedBrowserOrigin(c.req.raw, [deps.checkoutOrigin])) return c.json({ error: "Forbidden" }, 403);
      const raw = await readBoundedText(c.req.raw, 1024);
      if (raw === null) return c.json({ error: "Request too large" }, 413);
      const type = c.req.header("content-type")?.split(";")[0];
      if (type === "application/x-www-form-urlencoded") {
        const form = new URLSearchParams(raw);
        const choice = form.get("bps");
        tip = choice === "custom" ? { minor: form.get("minor") } : { bps: choice && /^\d{1,4}$/.test(choice) ? Number(choice) : null };
      } else if (type === "application/json") {
        try { tip = JSON.parse(raw)?.tip; } catch { return c.json({ error: "Invalid JSON" }, 400); }
      } else return c.json({ error: "Unsupported media type" }, 415);
      if (tip === undefined || !c.req.query("key") || c.req.query("wallet_return")) return c.json({ error: "Invalid request" }, 400);
    }
    const outcome = await createSession(db, deps, {
      tip,
      token: c.req.param("token") ?? "", key: c.req.query("key"), shippingRate: c.req.query("shipping_rate"), shippingRates: c.req.query("shipping_rates"), walletReturn: c.req.query("wallet_return"),
      requestOrigin: requestPublicOrigin(c.req.raw),
      adyenHandle: c.req.query("h") || undefined,
      browserCompleted: (cart) => checkoutDone(c, deps.statusLinkSecret, cart),
      allowZeroDueWithoutProvider: true,
      reviewZeroDue: true,
    });
    switch (outcome.kind) {
      case "not_configured": {
        const brand = await requestBrand(c);
        c.header("Content-Security-Policy", plainCsp(brand));
        return c.html(refusalPage(notConfiguredMessage(), deps.storefrontUrl, brand, deps.cartUrl), 503);
      }
      case "refused": {
        const brand = outcome.orgId ? await shopBrand(db, outcome.orgId) : await requestBrand(c);
        c.header("Content-Security-Policy", plainCsp(brand));
        const status = outcome.reason === "invalid_link" ? 404 : REFUSAL_STATUS[outcome.reason];
        if (outcome.reason === "cart_completed") return c.html(paidCartPage(outcome.message, deps.storefrontUrl, brand), status);
        return c.html(refusalPage(outcome.message, deps.storefrontUrl, brand, deps.cartUrl), status);
      }
      case "redirect": return c.redirect(outcome.url, 303);
      case "review": {
        const routed = routedShopOf(c.env);
        const { orgId } = outcome.checkout;
        const read = await withReadOnlyOrgTx(db, orgId, () => readPageShop(db, orgId, { lines: outcome.checkout.lines, urls: deps }));
        const context = pageContextOf(read, routed?.orgId === orgId ? routed.brand : undefined);
        const theme = await themeRenderFor(storedTheme(read.theme), read.policy);
        const csp = withThemeCsp(reviewCsp(context.images, context.logoUrl), theme);
        c.header("Content-Security-Policy", csp);
        const confirmToken = signZeroDueConfirmToken(confirmSecret, outcome.terms);
        return c.html(zeroDueReviewPage({
          checkout: outcome.checkout,
          token: c.req.param("token") ?? "",
          key: c.req.query("key") ?? "",
          confirmToken,
          shippingRate: c.req.query("shipping_rate"),
          shippingRates: c.req.query("shipping_rates"),
          storefrontUrl: deps.storefrontUrl,
          cartUrl: outcome.checkout.cancelUrl ?? deps.cartUrl,
          context,
          theme,
        }));
      }
      case "payment": {
        const routed = routedShopOf(c.env);
        const { orgId } = outcome.checkout;
        // One statement reads all the page shows of the shop (page-data.ts); what follows sends one statement at a time, never two on a connection.
        const read = await withReadOnlyOrgTx(db, orgId, () => readPageShop(db, orgId, { lines: outcome.checkout.lines, urls: deps }));
        const context = pageContextOf(read, routed?.orgId === orgId ? routed.brand : undefined);
        const theme = await themeRenderFor(storedTheme(read.theme), read.policy);
        const blocksStart = shopServerTimingEnabled(orgId) ? performance.now() : undefined;
        const blocks = await pageBlocks(db, {
          orgId: outcome.checkout.orgId, checkoutId: outcome.checkout.checkoutId, cartId: outcome.checkout.cartId, cartToken: c.req.param("token"),
          slots: ["before_express_checkout", "before_pay_button", "after_order_summary"],
        }, deps, deps.statusLinkSecret, opts.events, read);
        if (blocksStart !== undefined) appendServerTiming(c, "checkout-blocks", performance.now() - blocksStart);
        const pixels = pagePixelsFrom(outcome.checkout.orgId, read.pixels, { name: context.shopName, currencyCode: outcome.checkout.currency });
        const client = outcome.client ?? stripeClient(c.req.param("token") ?? "", deps.stripePublishableKey!);
        const addressAutocomplete = client.provider === "stripe" && deps.addressAutocomplete;
        const fraudDevice = checkoutFraudDevice(outcome.checkout, { enabled: deps.fraudDevice?.(orgId), live: client.live, key: deps.statusLinkSecret });
        const paypalVenmo = client.provider === "paypal"
          ? paypalFunding(outcome.checkout.currency, outcome.checkout.paymentMethods).includes("venmo")
          : client.methods?.some(m => m === "paypal" || m === "venmo");
        const fastlane = client.methods?.includes("fastlane");
        const csp = withThemeCsp(checkoutCsp(context.images, { provider: client.provider, live: client.live,
          tipping: outcome.checkout.tipping?.tippingEnabled, fraudDevice, fastlane, paypalVenmo, challengeOrigin: client.threeDSecure?.challengeOrigin, cspNonce: client.cspNonce, expressWallets: client.expressWallets,
          addressAutocomplete: hasAddressElement(outcome.checkout, addressAutocomplete), logoUrl: context.logoUrl }), theme, blocks,
          origin => checkoutImageAllowed(origin, client.provider, (client.provider === "braintree" && (fastlane || paypalVenmo)) || (client.provider === "paypal" && paypalVenmo)));
        c.header("Content-Security-Policy", pixels ? withPixelFrames(csp) : csp);
        if (client.provider !== "stripe") c.header("Link", CHECKOUT_MODULE_LINKS, { append: true });
        return c.html(checkoutPage({ checkout: outcome.checkout, clientSecret: outcome.clientSecret, sessionId: outcome.sessionId, stripeAccount: client.provider === "stripe" ? deps.stripeAccount : undefined, publishableKey: client.provider === "stripe" ? deps.stripePublishableKey! : "", fakeStripe: client.provider === "stripe" && !!deps.fakeStripeOrigin, storefrontUrl: deps.storefrontUrl, cartUrl: outcome.checkout.cancelUrl ?? deps.cartUrl, context, assumeConsent: deps.assumeConsent, consentMode: deps.consentMode, countries: allowedCountries(outcome.checkout), acceptsMarketing: marketingChoice(outcome.checkout.attributes), emailMarketingEnabled: read.privacy?.checkoutEmailMarketingEnabled ?? true, addressAutocomplete, theme, blocks, pixels, client, fraudDevice }));
      }
      case "paid":
        // A free order has no Stripe webhook to send its confirmation or webhooks: send both now.
        if (outcome.commitMs !== undefined) appendServerTiming(c, "order-commit", outcome.commitMs);
        if (outcome.free && email) void deliverEmailsInBackground(db, email);
        if (outcome.free && opts.events) deliverWebhooksInBackground(db, opts.events, outcome.orgId ?? outcome.checkout?.orgId ?? routedShopOf(c.env)?.orgId);
        return c.redirect(
          outcome.successUrl ?? outcome.checkout?.successUrl ??
            (outcome.checkoutHandle
              ? `${deps.checkoutOrigin}/orders/thanks?checkout_handle=${encodeURIComponent(outcome.checkoutHandle)}`
              : thanksLink(deps.checkoutOrigin, encodeURIComponent(outcome.sessionId))),
          303,
        );
    }
  }

  async function completeZeroDueHandler(c: Context) {
    if (requestPublicOrigin(c.req.raw) === deps.challengeOrigin && deps.challengeOrigin !== deps.checkoutOrigin) return c.notFound();
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const wait = await clientRetryAfter(c, completeLimit, deps.paymentsShop);
    if (wait) return throttled(c, wait);
    // Browsers may send a null Origin on a no-referrer form navigation.
    const sameOriginForm = c.req.header("Origin") === "null" && c.req.header("Sec-Fetch-Site") === "same-origin"
      && c.req.header("Sec-Fetch-Mode") === "navigate";
    if (!sameOriginForm && !isAllowedBrowserOrigin(c.req.raw, [deps.checkoutOrigin])) {
      const brand = await requestBrand(c);
      c.header("Content-Security-Policy", plainCsp(brand));
      return c.html(refusalPage("Forbidden.", deps.storefrontUrl, brand, deps.cartUrl), 403);
    }
    const contentType = (c.req.header("Content-Type") ?? "").split(";")[0].trim().toLowerCase();
    if (contentType !== "application/x-www-form-urlencoded") {
      const brand = await requestBrand(c);
      c.header("Content-Security-Policy", plainCsp(brand));
      return c.html(refusalPage("Unsupported confirmation submission.", deps.storefrontUrl, brand, deps.cartUrl), 415);
    }
    const raw = await readBoundedText(c.req.raw, PAGE_FORM_BODY_BYTES);
    if (raw === null) {
      const brand = await requestBrand(c);
      c.header("Content-Security-Policy", plainCsp(brand));
      return c.html(refusalPage("Request too large.", deps.storefrontUrl, brand, deps.cartUrl), 413);
    }
    const token = c.req.param("token") ?? "";
    const form = new URLSearchParams(raw);
    const key = c.req.query("key") ?? form.get("key") ?? "";
    const confirmToken = form.get("confirm_token");
    if (!token || !key || !confirmToken) {
      const brand = await requestBrand(c);
      c.header("Content-Security-Policy", plainCsp(brand));
      return c.html(refusalPage("This order confirmation is missing required details.", deps.storefrontUrl, brand, deps.cartUrl), 400);
    }
    const shippingRate = c.req.query("shipping_rate") ?? form.get("shipping_rate") ?? undefined;
    const shippingRates = c.req.query("shipping_rates") ?? form.get("shipping_rates") ?? undefined;
    const reviewUrl = `/checkouts/cn/${encodeURIComponent(token)}?key=${encodeURIComponent(key)}`
      + (shippingRate ? `&shipping_rate=${encodeURIComponent(shippingRate)}` : "")
      + (shippingRates ? `&shipping_rates=${encodeURIComponent(shippingRates)}` : "");
    const claims = verifyZeroDueConfirmToken(confirmSecret, confirmToken);
    if (!claims || claims.cartToken !== token) {
      const brand = await requestBrand(c);
      c.header("Content-Security-Policy", plainCsp(brand));
      return c.html(refusalPage("This order confirmation is invalid or has expired. Review your order again.", deps.storefrontUrl, brand, reviewUrl, "Review your order"), 403);
    }
    const tip = parseFormTip(form);
    const outcome = await confirmZeroDueSession(db, deps, {
      token,
      key,
      ...(tip !== undefined ? { tip } : {}),
      shippingRate,
      shippingRates,
      hostOrgId: await hostShop(c),
      claims,
    });
    switch (outcome.kind) {
      case "not_configured": {
        const brand = await requestBrand(c);
        c.header("Content-Security-Policy", plainCsp(brand));
        return c.html(refusalPage(notConfiguredMessage(), deps.storefrontUrl, brand, deps.cartUrl), 503);
      }
      case "refused": {
        const brand = outcome.orgId ? await shopBrand(db, outcome.orgId) : await requestBrand(c);
        c.header("Content-Security-Policy", plainCsp(brand));
        const status = outcome.reason === "invalid_link" ? 404 : REFUSAL_STATUS[outcome.reason];
        if (outcome.reason === "cart_completed") return c.html(paidCartPage(outcome.message, deps.storefrontUrl, brand), status);
        if (status === 409) return c.html(refusalPage(outcome.message, deps.storefrontUrl, brand, reviewUrl, "Review your order"), status);
        return c.html(refusalPage(outcome.message, deps.storefrontUrl, brand, deps.cartUrl), status);
      }
      case "paid":
        markCheckoutDone(c, deps.statusLinkSecret, { orgId: outcome.orgId, cartId: outcome.cartId });
        if (outcome.commitMs !== undefined) appendServerTiming(c, "order-commit", outcome.commitMs);
        if (outcome.free && !outcome.duplicate && email) void deliverEmailsInBackground(db, email);
        if (outcome.free && !outcome.duplicate && opts.events) deliverWebhooksInBackground(db, opts.events, outcome.orgId ?? routedShopOf(c.env)?.orgId);
        return c.redirect(
          outcome.successUrl ?? thanksLink(deps.checkoutOrigin, encodeURIComponent(outcome.sessionId)),
          303,
        );
    }
  }

  app.get("/orders/thanks", async (c) => {
    c.header("Cache-Control", "no-store");
    // The session id in this URL is the only key to the order page, so no link on it may pass it on as a referrer.
    c.header("Referrer-Policy", "no-referrer");
    const wait = await clientRetryAfter(c, thanksLimit, deps.paymentsShop);
    if (wait) return throttled(c, wait);
    const sessionId = c.req.query("session_id");
    // An Adyen checkout's receipt key is its handle (src/checkout/adyen.ts adyenThanksUrl); never both keys at once.
    const handle = c.req.query("checkout_handle");
    const key = handle === undefined ? sessionId : sessionId === undefined ? { checkoutHandle: handle } : undefined;
    const notFound = async () => {
      const brand = await requestBrand(c);
      c.header("Content-Security-Policy", plainCsp(brand));
      return c.html(unknownSessionPage(deps.storefrontUrl, brand), 404);
    };
    if (!key) return notFound();
    const state = await closingState(db, deps, key, reconciler);
    switch (state.kind) {
      case "unknown_session": return notFound();
      case "not_completed": {
        const brand = { shopName: state.shopName, logoUrl: state.logoUrl };
        c.header("Content-Security-Policy", plainCsp(brand));
        return c.html(notCompletedPage(deps.storefrontUrl, brand, deps.cartUrl));
      }
      case "pending":
        // Stripe says this session was paid (or is being paid by a delayed method): the browser came back from paying, and may open the cart's
        // receipt from its link. Never for an open or unanswered session: its id is on the payment page, which whoever fetches the link can read.
        if (state.pending === "paid" || state.pending === "processing") markCheckoutDone(c, deps.statusLinkSecret, state);
        // The loader asks this server for the order's status and swaps the thank-you page in, so the page may run this server's script, ask this
        // server, and show the order's images once it is there.
        const pendingRead = await readPageShop(db, state.orgId, { lines: state.lines, urls: deps });
        const pendingTheme = await themeRenderFor(storedTheme(pendingRead.theme), pendingRead.policy);
        const survey = pendingSurveyStyle(pendingRead.blocks);
        const pendingCsp = withThemeCsp(thanksCsp(pendingRead.catalog.images, { script: true, connect: true, logoUrl: state.logoUrl }), pendingTheme, survey);
        // The thank-you page it swaps in may frame the shop's custom pixels, and the swap keeps this page's policy.
        const framesPixels = pagePixelsFrom(state.orgId, pendingRead.pixels, { name: state.shopName ?? "", currencyCode: "" }) !== null;
        c.header("Content-Security-Policy", framesPixels ? withPixelFrames(pendingCsp) : pendingCsp);
        return c.html(pendingPage(deps.storefrontUrl, { shopName: state.shopName, logoUrl: state.logoUrl }, state.pending, sessionId ?? handle ?? "", deps.cartUrl, pendingTheme.style + survey.style), state.pending === "unknown" ? 503 : 200);
      case "order": {
        markCheckoutDone(c, deps.statusLinkSecret, state);
        // closingState read all the page shows of the shop and the order's gift cards in one statement (page-data.ts). The thumbnails are the
        // products' own images, which live on the shop's image host, so the page's policy names those hosts.
        const { order, lines, discounts, analytics, read } = state;
        const images = read.catalog.images;
        const theme = await themeRenderFor(storedTheme(read.theme), read.policy);
        const blocksStart = shopServerTimingEnabled(order.orgId) ? performance.now() : undefined;
        const blocks = await pageBlocks(db, {
          orgId: order.orgId, checkoutId: order.checkoutId, orderId: order.id, orderLegacyId: order.legacyId, cartId: state.cartId,
          smsEligible: order.financialStatus === "paid" && !!order.customerId, stripe: deps.stripe, slots: ["thank_you_after_details"],
        }, deps, deps.statusLinkSecret, opts.events, read);
        if (blocksStart !== undefined) appendServerTiming(c, "checkout-blocks", performance.now() - blocksStart);
        if (analytics && blocks.assignments && Object.keys(blocks.assignments).length) analytics.checkout_experiments = blocks.assignments;
        // Pixels only beside the analytics hook: they are sent the events it makes, and a page without it makes none.
        const pixels = analytics ? pagePixelsFrom(order.orgId, read.pixels, { name: state.shopName ?? "", currencyCode: order.currency }) : null;
        const csp = withThemeCsp(thanksCsp(images, { script: Boolean(analytics || blocks.interactive), connect: Boolean(analytics || blocks.interactive), logoUrl: state.logoUrl }), theme, blocks); // connect: the analytics beacon (collect.ts)
        c.header("Content-Security-Policy", pixels ? withPixelFrames(csp) : csp);
        const paymentMethod = order.capturedMinor > 0n || (order.paymentProvider && order.paymentProvider !== "stripe" && order.authorizedMinor > 0n)
          ? await orderPaymentMethod(db, deps.stripe, order) : null;
        const giftCards = read.giftPayments;
        const storeCreditMinor = read.storeCreditPaidMinor;
        // A card's full code shows for a day after it was issued, then only its last characters: the page needs no sign-in, and a code is money.
        // A held order shows none: its cards are void until a person releases the hold (src/giftcards/products.ts).
        const purchasedGiftCards = order.holdReason !== null ? [] : read.boughtCards
          .map(({ code, amountMinor, issuedAt }) => ({ code: Date.now() - issuedAt.getTime() <= GIFT_CODE_SHOWN_MS ? code : `•••• ${code.slice(-4)}`, amountMinor }));
        // Reloading an old checkout must not renew a lapsed or revoked status grant.
        const placed = Math.min(Date.now(), order.placedAt.getTime());
        const receiptUrl = deps.statusLinkSecret && order.statusLinkEpoch === 0 && Date.now() < placed + STATUS_LINK_TTL_MS
          ? orderStatusLink(deps.publicUrl, deps.statusLinkSecret, order, new Date(placed)).replace("?", "/receipt?")
          : undefined;
        return c.html(thanksPage({
          ...order,
          ...shopperPrices(order),
          storeCreditMinor,
          purchasedGiftCards,
          downloads: await buyerLinks(db, order, deps.statusLinkSecret, deps.publicUrl),
          refundPending: state.refundPending,
          paymentMethod,
          giftCards,
          discountCodes: discounts.map((d) => d.code),
          lines: lines.map((l) => {
            const image = l.variantId ? images.get(l.variantId) : undefined;
            return { title: l.productTitle, variantTitle: l.variantTitle, quantity: l.quantity, unitPriceMinor: linePrice(order, l).unitMinor, discountMinor: l.discountMinor, imageUrl: image?.url, imageAlt: image?.alt, attributes: l.attributes };
          }),
        }, { storefrontUrl: deps.storefrontUrl, shopName: state.shopName, logoUrl: state.logoUrl, analytics, receiptUrl, emailOnItsWay: !!order.email && wouldSendTo(email, order.email), contact: contactLink(read), assumeConsent: deps.assumeConsent, consentMode: deps.consentMode, themeStyle: theme.style, blocks, pixels }));
      }
    }
  });

  /** Where "Contact us" goes: the shop's own address, else the shop's contact page; null when it has neither. */
  function contactLink(read: PageShop): string | null {
    const address = read.shop?.contactEmail ?? shopContactAddress(email);
    if (address) return `mailto:${address}`;
    const policy = read.policies.find((p) => p.kind === "contact");
    return policy ? `${deps.storefrontUrl}/policies/${encodeURIComponent(policy.handle)}` : null;
  }

  // The thank-you page's loader asks this while the order does not exist yet. Same key, same answers as the page: the session id.
  // { state: "ready" (the order exists), "paid" (Stripe took the payment; the order is on its way), "processing" (the bank has not confirmed),
  //   "unknown" (no current payment answer), "not_completed" (nothing was paid), "not_found" (no such session; 404) }.
  app.get("/orders/status", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    c.header("X-Content-Type-Options", "nosniff");
    const wait = await clientRetryAfter(c, statusLimit, deps.paymentsShop);
    if (wait) return throttled(c, wait);
    const sessionId = c.req.query("session_id");
    const handle = c.req.query("checkout_handle");
    const key = handle === undefined ? sessionId : sessionId === undefined ? { checkoutHandle: handle } : undefined;
    const found = key ? await resolveSession(db, deps, key, reconciler) : ({ kind: "unknown_session" } as const);
    switch (found.kind) {
      case "unknown_session": return c.json({ state: "not_found" }, 404);
      case "not_completed": return c.json({ state: "not_completed" });
      case "pending": return c.json({ state: found.pending === "confirming" ? "unknown" : found.pending });
      case "order":
        if (shopServerTimingEnabled(found.order.orgId)) {
          const duration = found.order.commitDurationMs ?? await awaitCommitDurationMs(db, found.order.orgId, found.order.id);
          if (duration != null) appendServerTiming(c, "order-commit", duration);
        }
        return c.json({ state: "ready", orderNumber: found.order.number });
    }
  });

  app.route("/", checkoutCollectRoutes(db, deps, opts.events));

  return app;
}
