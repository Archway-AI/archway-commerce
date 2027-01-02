import { and, eq, gt, isNull } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { parseCartId, variantLegacyId, writeCart } from "../cart/cart.ts";
import { withTx, type Db, type Tx } from "../db/client.ts";
import { checkouts, variants } from "../db/schema.ts";
import type { EmailDeps } from "../email/config.ts";
import { deliverEmailsInBackground } from "../email/deliver.ts";
import { deliverWebhooksInBackground, type EventsConfig } from "../events/webhooks.ts";
import { ratePortFromSettings } from "../fulfillment/shop-ports.ts";
import { clientRetryAfter, throttled } from "../http/client-limit.ts";
import { readBoundedText } from "../http/body.ts";
import { isAllowedBrowserOrigin, requestPublicOrigin } from "../http/request-origin.ts";
import { applyCartMarket, rateMemo, unpackMarkets } from "../markets/store.ts";
import { subtractMinor, sumMinor } from "../money/money.ts";
import type { Limiter } from "../orders/rate-limit.ts";
import { selectRoute } from "../payments/accounts.ts";
import { isLivePaymentsAllowed, type PaymentProviderId } from "../payments/port.ts";
import { currentShopSettings, type ExpressWallet, type ShopSettings } from "../shop/settings.ts";
import { adyenExpressEnabled, adyenReturnUrl, adyenWallets } from "./adyen.ts";
import { isEmail } from "./assets/fields.js";
import { revisionOf } from "./braintree.ts";
import { isBraintreeUnproven3dsMarket } from "./braintree-3ds.ts";
import { fastlaneDomainsFor, type CheckoutDeps } from "./config.ts";
import { checkoutFraudDevice } from "./checkout-page.ts";
import { quoteSnapshotRates } from "./live-quote.ts";
import { createSession } from "./core.ts";
import { braintreeRouteHasProven3ds, canCapturePayment, checkoutPolicy, checkoutTaxProvider, CheckoutRefused, previewCart, previewCheckout, quoteTender, type Created } from "./start.ts";

const capabilities: Record<PaymentProviderId, readonly ExpressWallet[]> = {
  paypal: ["paypal", "venmo"],
  stripe: ["apple_pay", "google_pay", "link"],
  braintree: ["apple_pay", "google_pay", "paypal", "venmo", "fastlane"],
  adyen: adyenWallets,
  nmi: [], authorizenet: [],
};

class InvalidCart extends Error {}

const object = (input: unknown): input is Record<string, unknown> =>
  !!input && typeof input === "object" && !Array.isArray(input);

function field(input: unknown) {
  if (input == null) return;
  if (typeof input !== "string" || !input.trim() || input.length > 512 || input.includes("\0")) throw new InvalidCart();
  return input.trim();
}

async function configuration(db: Db, deps: CheckoutDeps, orgId: string, settings: ShopSettings, handle?: string, destination?: string) {
  const [policy] = await checkoutPolicy(db, orgId, null, new Date());
  const markets = unpackMarkets(policy.markets);
  const market = handle ? markets.find(m => m.enabled && m.handle === handle) : undefined;
  if (handle && !market) throw new InvalidCart();
  const countryCode = destination ?? market?.countries[0] ?? policy.country;
  const cart = { buyerCountry: countryCode, currency: policy.currency, marketId: null };
  await applyCartMarket(db, orgId, cart, policy.currency, markets, rateMemo(policy.currency, policy.rates));
  if (market && market.id !== cart.marketId) throw new InvalidCart();
  const { currency } = cart;
  const supportedCountries = deps.shippingCountries?.length ? deps.shippingCountries :
    [...new Set([policy.country, ...markets.filter(m => m.enabled).flatMap(m => m.countries)])];
  const adyen = deps.adyen?.(orgId);
  const primary = deps.hostedCardPrimary ?? (deps.paypalPrimary ? "paypal" : deps.adyenPrimary ? "adyen" : deps.braintreePrimary ? "braintree" : "stripe");
  const live = primary === "paypal" ? deps.paypal?.live : primary === "adyen" ? adyen?.live : primary === "braintree" ? deps.braintreeLive :
    primary === "stripe" ? deps.stripeLivemode ?? false : deps.hostedCard?.live;
  let provider: PaymentProviderId | null = primary;
  let captureMethod: NonNullable<Created["captureMethod"]> = "automatic";
  if (live === undefined || (policy.primaryProvider && policy.primaryProvider !== primary) ||
      (primary === "stripe" && (!deps.stripe || !deps.stripePublishableKey?.startsWith(live ? "pk_live_" : "pk_test_") || (live && !(deps.stripeLiveAllowed?.() ?? isLivePaymentsAllowed("stripe", process.env))))) ||
      ((primary === "paypal" || primary === "braintree") && !deps.registry)) provider = null;
  else if (policy.hasAccounts) {
    const candidates = policy.routes.filter(r => r.provider === primary && r.live === live && r.active && r.accepting && !r.retired);
    try {
      const route = selectRoute(candidates, orgId, primary, currency);
      if (primary === "paypal" && route.accountId !== deps.paypal?.accountId) provider = null;
      const connected = candidates.filter(r => r.connected);
      if (primary === "stripe" && (connected.length !== 1 || connected[0].merchantAccountId !== route.merchantAccountId ||
          (connected[0].stripeAccount ?? undefined) !== deps.stripeAccount)) provider = null;
      if (
        primary === "braintree" &&
        !isBraintreeUnproven3dsMarket({ shopCountry: policy.country, shippingCountry: countryCode }) &&
        !((deps.braintreeThreeDSecure ?? "off") !== "off" && braintreeRouteHasProven3ds(db, deps, route, currency))
      ) provider = null;
      if (policy.captureMethod !== "automatic" && canCapturePayment(db, deps, route, currency)) captureMethod = policy.captureMethod;
    } catch { provider = null; }
  } else if (primary !== "stripe" || deps.stripeAccount) provider = null;
  const taxProvider = checkoutTaxProvider(policy.taxProvider, policy.taxMode, deps.tax);
  const taxSupported = taxProvider === "none" || (primary === "stripe" && taxProvider === "stripe_tax" && (!deps.tax || deps.tax.id === "stripe_tax"));
  const enabled = taxSupported && settings.checkout.expressButtonsEnabled !== false &&
    (provider !== "adyen" || adyenExpressEnabled(captureMethod));
  const allowed = settings.checkout.expressWallets;
  const fastlaneEnabled = enabled && provider === "braintree" && captureMethod === "automatic" && deps.braintreeThreeDSecure !== "required" &&
    !!(await fastlaneDomainsFor(db, orgId, deps))?.length;
  const wallets = provider && enabled ? capabilities[provider].filter(wallet =>
    (!allowed?.length || allowed.includes(wallet)) &&
    (captureMethod === "automatic" || provider === "paypal" || wallet === "apple_pay" || wallet === "google_pay") &&
    (wallet !== "fastlane" || fastlaneEnabled) &&
    (wallet !== "venmo" || (currency === "USD" && policy.country === "US"))) : [];
  return {
    ...(settings.checkout.tippingEnabled && { tipping: {
      presets: settings.checkout.tippingPresets, customEnabled: settings.checkout.tippingCustomEnabled,
      maxBps: settings.checkout.tippingMaxBps, label: settings.checkout.tippingLabel,
    } }),
    enabled: wallets.length > 0, provider, captureMethod, wallets, currency, countryCode, supportedCountries,
    ...(provider === "paypal" && { clientId: deps.paypal?.clientId, merchantId: deps.paypal?.merchantId, intent: captureMethod === "automatic" ? "capture" : "authorize" }),
    ...(provider === "stripe" && { publishableKey: deps.stripePublishableKey, stripeAccount: deps.stripeAccount }),
    ...(provider === "braintree" && { fastlaneEnabled, venmoProfileId: settings.braintree.venmoProfileId }),
    ...(provider === "adyen" && adyen && { clientKey: adyen.clientKey, environment: adyen.live ? "live" : "test" }),
  };
}

async function cartFor(db: Db, orgId: string, body: Record<string, unknown>, country: string) {
  const ctx = { db, orgId, country, language: null };
  const email = field(body.email);
  if (email && (email.length > 254 || !isEmail(email))) throw new InvalidCart();
  const address = body.shippingAddress;
  const buyerIdentity = {
    email,
    ...(object(address) && { countryCode: country, deliveryAddressPreferences: [{ deliveryAddress: {
      country, province: field(address.provinceCode), zip: field(address.postalCode ?? address.zip), city: field(address.city),
      address1: field(address.address1), address2: field(address.address2), firstName: field(address.firstName),
      lastName: field(address.lastName), phone: field(address.phone), company: field(address.company),
    } }] }),
  };
  const code = field(body.discountCode);
  const token = field(body.cartToken);
  let result;
  if (token) {
    if (body.variantId != null || body.quantity != null) throw new InvalidCart();
    const key = field(body.key);
    const gid = (token.startsWith("gid://") ? token : "gid://shopify/Cart/" + token) + (key ? "?key=" + key : "");
    if (!parseCartId(gid)) throw new InvalidCart();
    result = await writeCart(ctx, { kind: "buyer", buyerIdentity }, gid);
    if (code && result.cart && !result.warnings.length) result = await writeCart(ctx, { kind: "editDiscount", code, remove: false }, gid);
  } else {
    const id = field(body.variantId);
    const quantity = body.quantity ?? 1;
    if (body.key != null || !id || typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1) throw new InvalidCart();
    let merchandiseId = /^\d+$/.test(id) ? "gid://shopify/ProductVariant/" + id : id;
    if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
      const [variant] = await db.select({ legacyId: variants.legacyId }).from(variants).where(and(eq(variants.orgId, orgId), eq(variants.id, id)));
      if (!variant) throw new InvalidCart();
      merchandiseId = "gid://shopify/ProductVariant/" + variant.legacyId;
    }
    if (!variantLegacyId(merchandiseId)) throw new InvalidCart();
    result = await writeCart(ctx, { kind: "create", input: { buyerIdentity, lines: [{ merchandiseId, quantity }], discountCodes: code ? [code] : [] } });
  }
  if (result.validationErrors?.length) {
    throw new CheckoutRefused("cart_validation_failed", result.validationErrors[0].message, result.validationErrors);
  }
  if (result.warnings.some(w => w.code.startsWith("MERCHANDISE_"))) throw new CheckoutRefused("out_of_stock", "Unavailable");
  if (!result.cart || result.userErrors.length || result.warnings.length || !result.cart.entries.length) throw new InvalidCart();
  return result.cart;
}

function totals(checkout: Created) {
  const shippingOptions = checkout.offer?.options.map(({ id, title, amountMinor }) => ({ id, title, amountMinor })) ?? [];
  const selectedShippingOptionId = shippingOptions[0]?.id ?? null;
  const order = checkout.deliveryOptionOrder;
  if (order) shippingOptions.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  const tenderMinor = sumMinor([checkout.giftCardMinor ?? 0n, checkout.storeCreditMinor ?? 0n]);
  return {
    ...(checkout.tipping && { tipMinor: String(checkout.tipMinor ?? 0n) }),
    currency: checkout.currency, subtotalMinor: String(checkout.subtotalMinor), discountMinor: String(checkout.discountMinor),
    shippingMinor: String(checkout.shippingMinor), taxMinor: String(checkout.taxMinor ?? 0n),
    dutyMinor: String(checkout.dutyMinor ?? 0n), importTaxMinor: String(checkout.importTaxMinor ?? 0n),
    customsFeeMinor: String(checkout.customsFeeMinor ?? 0n), giftCardMinor: String(checkout.giftCardMinor ?? 0n),
    storeCreditMinor: String(checkout.storeCreditMinor ?? 0n),
    totalMinor: String(subtractMinor(checkout.estimatedTotalMinor ?? checkout.totalMinor, tenderMinor)), taxesIncluded: !!checkout.taxesIncluded,
    shippingOptions, selectedShippingOptionId,
  };
}

const error = (c: Context, status: 400 | 403 | 409 | 413 | 415 | 422 | 503, code: string, message: string) =>
  c.json({ error: { code, message } }, status);

export function expressCheckout(
  db: Db,
  deps: CheckoutDeps,
  limits: Record<"quote" | "session" | "discounts", Limiter>,
  opts: { events?: EventsConfig; email?: EmailDeps } = {},
) {
  const guard: MiddlewareHandler = async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Vary", "Origin");
    const orgId = deps.paymentsShop;
    if (!orgId) return c.notFound();
    const settings = await currentShopSettings(db, orgId);
    const origin = URL.parse(settings.urls.storefrontOrigin ?? settings.urls.storefrontUrl ?? deps.storefrontUrl)?.origin;
    const supplied = c.req.header("Origin");
    if (!origin || (supplied ? supplied !== origin || !isAllowedBrowserOrigin(c.req.raw, [origin]) :
      c.req.method !== "GET" || requestPublicOrigin(c.req.raw) !== origin)) {
      return error(c, 403, "FORBIDDEN", "Invalid storefront origin.");
    }
    c.header("Access-Control-Allow-Origin", origin);
    if (c.req.method === "OPTIONS") {
      c.header("Access-Control-Allow-Methods", "GET, POST");
      c.header("Access-Control-Allow-Headers", "Content-Type");
      c.header("Access-Control-Max-Age", "600");
      return c.body(null, 204);
    }
    c.set("expressSettings", settings);
    await next();
  };

  async function handle(c: Context, action: "config" | "quote" | "session") {
    const orgId = deps.paymentsShop!;
    const settings: ShopSettings = c.get("expressSettings");
    try {
      if (action === "config") return c.json(await configuration(db, deps, orgId, settings, field(c.req.query("marketHandle"))));
      const wait = await clientRetryAfter(c, limits[action], orgId);
      if (wait) return throttled(c, wait);
      if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json")
        return error(c, 415, "INVALID_CART", "Send JSON.");
      const text = await readBoundedText(c.req.raw, 16384);
      if (text === null) return error(c, 413, "INVALID_CART", "Request too large.");
      const body: unknown = JSON.parse(text);
      if (!object(body)) throw new InvalidCart();
      if (body.discountCode != null) {
        const discountWait = await clientRetryAfter(c, limits.discounts, orgId);
        if (discountWait) return throttled(c, discountWait);
      }
      const address = body.shippingAddress;
      const country = object(address) ? field(address.countryCode)?.toUpperCase() : undefined;
      if ((action === "quote" || address != null) && (!country || !/^[A-Z]{2}$/.test(country)))
        throw new CheckoutRefused("shipping_option_changed", "Invalid destination.");
      const config = await configuration(db, deps, orgId, settings, field(body.marketHandle), country);
      const { provider } = config;
      if (!provider || !config.enabled || (body.wallet != null && !config.wallets.some(w => w === body.wallet)))
        return error(c, 409, "WALLET_UNAVAILABLE", "Express checkout is unavailable.");
      const rateId = field(body.shippingRateId);
      const read = (tx: Tx) => cartFor(tx, orgId, body, config.countryCode);
      const selection = { wallet: field(body.wallet), wallets: config.wallets, tip: body.tip, tipping: settings.checkout, provider, rateId, captureMethod: config.captureMethod };
      if (action === "quote") {
        const live = ratePortFromSettings(settings, deps.liveRates)
          ? await quoteSnapshotRates(db, orgId, settings, deps.liveRates, await previewCart(db, orgId, read)) : null;
        const priced = await previewCheckout(db, deps, orgId, read, selection, live);
        if (priced.giftCards?.length || priced.useStoreCredit || priced.taxRoute) {
          try { await quoteTender(null, deps.stripe, priced, deps.settlementCurrency, deps.tax); }
          catch { return error(c, 422, "UNSHIPPABLE_ADDRESS", "Unable to calculate tax for this address."); }
        }
        return c.json(totals(priced));
      }
      const cart = await withTx(db, read, { orgId });
      const { token, key } = cart.credentials;
      const express = { ...selection, cartVersion: cart.cart.version };
      const outcome = await createSession(db, deps, { token, key, express, requestOrigin: requestPublicOrigin(c.req.raw) });
      if (outcome.kind === "refused") throw new CheckoutRefused(outcome.reason === "invalid_link" ? "not_found" : outcome.reason, outcome.message, outcome.validationErrors);
      if (outcome.kind === "not_configured") throw new CheckoutRefused("payments_unavailable", "Unavailable");
      const checkout = outcome.checkout;
      if (!checkout) throw new InvalidCart();
      const amounts = totals(checkout);
      if (outcome.kind === "paid") {
        const [completed] = await db.select({ checkoutHandle: checkouts.checkoutHandle, version: checkouts.version })
          .from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkout.checkoutId),
            eq(checkouts.stripeSessionId, outcome.sessionId), eq(checkouts.status, "completed")));
        if (!completed) throw new InvalidCart();
        if (outcome.free && opts.email) void deliverEmailsInBackground(db, opts.email);
        if (outcome.free && opts.events) deliverWebhooksInBackground(db, opts.events, outcome.orgId ?? checkout.orgId ?? orgId);
        return c.json({ checkoutId: checkout.checkoutId, checkoutHandle: completed.checkoutHandle, revision: String(completed.version),
          provider: null, sessionId: outcome.sessionId, totals: amounts,
          checkoutUrl: deps.checkoutOrigin + "/orders/thanks?session_id=" + encodeURIComponent(outcome.sessionId) });
      }
      const fraudDevice = checkoutFraudDevice(checkout, { enabled: deps.fraudDevice?.(orgId), key: deps.statusLinkSecret,
        live: outcome.kind === "payment" ? outcome.client?.live ?? !!deps.stripeLivemode : !!deps.stripeLivemode });
      const [row] = await db.select({ handle: checkouts.checkoutHandle, version: checkouts.version, providerSessionId: checkouts.providerSessionId })
        .from(checkouts).where(and(eq(checkouts.orgId, orgId), eq(checkouts.id, checkout.checkoutId), eq(checkouts.status, "open"),
          isNull(checkouts.closeRequestedAt), isNull(checkouts.providerPaymentId), gt(checkouts.expiresAt, new Date())));
      if (!row?.handle || (outcome.kind === "payment" && row.providerSessionId !== outcome.sessionId)) throw new InvalidCart();
      const checkoutUrl = outcome.kind === "redirect" ? outcome.url : provider === "adyen" ? adyenReturnUrl(deps.checkoutOrigin, token, row.handle) :
        deps.checkoutOrigin + "/checkouts/cn/" + encodeURIComponent(token) + "?key=" + encodeURIComponent(key) +
          (provider === "braintree" || provider === "paypal" ? "&wallet_return=" + row.handle : "");
      return c.json({
        checkoutId: checkout.checkoutId, checkoutHandle: row.handle, revision: provider === "braintree" || provider === "paypal" ? revisionOf(row) : String(row.version),
        provider, sessionId: row.providerSessionId, checkoutUrl, totals: amounts, ...(fraudDevice && { fraudDevice }),
        ...(outcome.kind === "payment" && { clientSecret: outcome.clientSecret || undefined, clientToken: outcome.clientToken, sessionData: outcome.sessionData }),
      });
    } catch (e) {
      if (e instanceof CheckoutRefused) {
        if (e.reason === "cart_validation_failed") {
          return c.json({ error: { code: "VALIDATION_CUSTOM", message: e.message, errors: e.validationErrors } }, 409);
        }
        if (e.reason === "wallet_unavailable") return error(c, 409, "WALLET_UNAVAILABLE", e.message);
        if (e.reason === "invalid_tip") return error(c, 400, "INVALID_TIP", e.message);
        if (e.reason === "out_of_stock") return error(c, 409, "OUT_OF_STOCK", "Insufficient inventory.");
        if (e.reason === "shipping_option_changed" || e.reason === "landed_cost_unavailable")
          return error(c, 422, "UNSHIPPABLE_ADDRESS", "Choose another destination or shipping rate.");
        if (e.reason === "payment_provider" || e.reason === "payments_unavailable")
          return error(c, 503, "PAYMENTS_UNAVAILABLE", "Payment is unavailable.");
      }
      if (e instanceof InvalidCart || e instanceof SyntaxError || e instanceof CheckoutRefused)
        return error(c, 409, "INVALID_CART", "Check your cart and try again.");
      throw e;
    }
  }
  return { guard, handle };
}
