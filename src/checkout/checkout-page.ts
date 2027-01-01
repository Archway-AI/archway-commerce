// The Archway checkout page (CHECKOUT_UI=elements): server-rendered HTML around Stripe's Elements. The order summary comes
// from the checkout snapshot, never from the browser. The client secret sits in one data attribute of the page body.
import { eq } from "drizzle-orm";
import type { ExpressWallet } from "../shop/settings.ts";
import type { RoutedShop } from "../shop/resolve.ts";
import type { Db } from "../db/client.ts";
import { shops } from "../db/schema.ts";
import { esc, logoHosts, page, safeLogoUrl, siteHeader, summaryHtml, formatMoney } from "./pages.ts";
import { storedExponent } from "../money/currencies.ts";
import { assetUrl, STRIPE_ENTRY } from "./asset-names.ts";
import type { PaymentProviderId } from "./asset-names.ts";
import { addressFormat, countryName, deliveryFieldsHtml, formatKeyOf, requiredAttr } from "./address-format.ts";
import type { Brand, SummaryLine } from "./pages.ts";
import { checkoutAnalytics, checkoutCatalog } from "./analytics-data.ts";
import type { PageShop } from "./page-data.ts";
import type { LegacyIds } from "./analytics-data.ts";
import type { Created } from "./start.ts";
import type { BlockPage } from "./block-page.ts";
import type { ThemeRender } from "./theme.ts";
import type { PagePixels } from "../pixels/custom.ts";
import { ASSET_PATH } from "./pages.ts";
import { checkoutChargeOf, recurringParams, recurringShippingPlan, trialDaysOf, trialSignupTotals } from "../subscriptions/checkout.ts";
import { multiplyMinor, subtractMinor, sumMinor } from "../money/money.ts";
import { deferredBalance } from "../subscriptions/deferred.ts";
import type { DeferredTerms } from "../subscriptions/deferred.ts";
import type { ActiveFraudProviderId } from "../fraud/port.ts";
import { fraudDeviceSessionId } from "../fraud/device.ts";

export type PageContext = {
  shopName: string;
  /** The shop's logo, when it has one a page may show (shopBrand). */
  logoUrl?: string | null;
  policies: PageShop["policies"];
  /** Thumbnail by variant id: the variant's own image, else the product's first image. */
  images: LineImages;
  /** Shopify-style numeric ids of the cart's variants and products, for analytics. */
  legacy: LegacyIds;
};

export type LineImages = Map<string, { url: string; alt: string | null }>;

/** The thumbnail of each line, by variant id: the variant's own image, else the product's first image. A line with neither has no entry. */
export async function loadLineImages(db: Db, orgId: string, lines: { variantId: string | null; productId: string | null }[]): Promise<LineImages> {
  return (await checkoutCatalog(db, orgId, lines)).images;
}

/** What a page's header shows of a shop: its name, and its wide logo, else its square one, when that is an address a page may show (safeLogoUrl). */
export async function shopBrand(db: Db, orgId: string, routed?: RoutedShop["brand"]): Promise<Brand> {
  return brandOf(routed ?? (await db.select({ name: shops.name, wide: shops.brandLogoUrl, square: shops.brandSquareLogoUrl }).from(shops).where(eq(shops.orgId, orgId)))[0]);
}

const brandOf = (shop: { name: string; wide: string | null; square: string | null } | undefined): Brand =>
  shop ? { shopName: shop.name, logoUrl: safeLogoUrl(shop.wide) ?? safeLogoUrl(shop.square) } : {};

/** What the checkout page shows of the shop, from the page read (page-data.ts) of the checkout's lines; a routed shop's brand is the one its domain carries. */
export function pageContextOf(read: Pick<PageShop, "shop" | "policies" | "catalog">, routed?: RoutedShop["brand"]): PageContext {
  const brand = brandOf(routed ?? read.shop ?? undefined);
  return { shopName: brand.shopName ?? "Checkout", logoUrl: brand.logoUrl, policies: read.policies, ...read.catalog };
}

/** The https hosts of a page's line images, each once: what its policy's img-src must allow for the thumbnails. */
export const imageHosts = (images: LineImages): string[] => [...new Set([...images.values()].map((i) => httpsHost(i.url)).filter((h): h is string => !!h))];

export const httpsHost = (url: string) => {
  try {
    const u = new URL(url);
    return u.protocol === "https:" ? u.origin : null;
  } catch {
    return null;
  }
};

// Stripe-documented checkout hosts (docs.stripe.com).
// "Integration security guide", https://docs.stripe.com/security/guide:
//   Stripe.js (covers Payment Element, Express Checkout Element and Address Element):
//     connect-src https://api.stripe.com https://maps.googleapis.com
//     frame-src   https://*.js.stripe.com https://js.stripe.com https://hooks.stripe.com   (hooks: redirect and 3-D Secure flows)
//     script-src  https://*.js.stripe.com https://js.stripe.com https://maps.googleapis.com
//     maps.googleapis.com is Google Places, which the Address Element's autocomplete loads. Stripe lists it under Stripe.js and
//     adds that your own Google Maps API key needs it as connect-src and script-src (https://docs.stripe.com/payments/advanced/collect-addresses).
//   Link ("in addition to the Stripe.js directives"; the Express Checkout Element shows Link too):
//     frame-src https://link.com https://*.link.com    connect-src https://link.com https://*.link.com    img-src https://*.link.com
// That guide names no further host for the Payment Element or the Express Checkout Element: their wallet and card frames are served
// from the Stripe.js frame origins above and carry a policy of their own. `https://*.stripe.com` in img-src is the one entry kept from
// before this review; the guide lists it for Stripe Checkout, not for Elements, so it is a candidate to drop once a browser run shows
// nothing on this page needs it.
// Wallets and local payment methods, rechecked against the same guide on 2026-12-18: it names no host for Apple Pay, Google Pay, PayPal, Amazon
// Pay, Klarna, iDEAL, SEPA Direct Debit, Bancontact, Pix or any other method beyond the Stripe.js and Link lists above. Their buttons and forms
// render inside the Stripe.js frames, and "a payment method with redirect functions (for example ... iDeal)" needs only hooks.stripe.com in
// frame-src. A redirect method (Klarna, iDEAL, Bancontact, PayPal) leaves this page by a top-level navigation, which no directive here governs
// (form-action covers form submissions only), and comes back to the session's return_url on this origin.
// Google Maps is allowed only on a page that has the Address Element (checkout.addressAutocomplete): no other element of the page loads it.
const MAPS = "https://maps.googleapis.com";
const CSP_SCRIPT = ["'self'", "https://js.stripe.com", "https://*.js.stripe.com"];
const CSP_FRAME = ["https://js.stripe.com", "https://*.js.stripe.com", "https://hooks.stripe.com", "https://link.com", "https://*.link.com"];
const CSP_CONNECT = (maps: boolean) => ["'self'", "https://api.stripe.com", ...(maps ? [MAPS] : []), "https://link.com", "https://*.link.com"];
const CSP_IMG = ["'self'", "data:", "https://*.stripe.com", "https://*.link.com"];

// The other providers' hosts, as ADR docs/multi-provider-payments-adr.md §7 "Host matrix" gives them. Every bare host there means HTTPS.
// Braintree Hosted Fields (https://braintree.github.io/braintree-web/current/): B is the sandbox or the production API and analytics pair, never
// both. PayPal JS with Venmo (https://developer.paypal.com/sdk/js/v5/best-practices): W, with a fresh response nonce for the SDK script and the
// styles it creates. Braintree mirrors its frames in child-src. Braintree native 3DS (Cardinal) is not allowed here: its wildcard frame and form
// needs break this policy, so its cards stay off wherever SCA is mandatory (ADR §7).
const BRAINTREE_SCRIPT = ["https://js.braintreegateway.com", "https://assets.braintreegateway.com"];
const BRAINTREE_FRAME = ["https://assets.braintreegateway.com"];
const BRAINTREE_API = (live: boolean) => live
  ? ["https://api.braintreegateway.com", "https://client-analytics.braintreegateway.com"]
  : ["https://api.sandbox.braintreegateway.com", "https://client-analytics.sandbox.braintreegateway.com"];
const BRAINTREE_GRAPHQL = "https://*.braintree-api.com";
const PAYPAL_VENMO = ["https://*.paypal.com", "https://*.paypalobjects.com", "https://*.venmo.com"];
// Adyen Web Drop-in, the redirect 3DS profile (https://docs.adyen.com/standard/integration/drop-in/best-practices): D is the version-pinned CDN of
// the account's environment, test or live, never both. EU live is the default; another region's live CDN is used only from this allowlist.
const ADYEN_TEST_CDN = "https://checkoutshopper-test.cdn.adyen.com";
const ADYEN_LIVE_CDN = /^https:\/\/checkoutshopper-live(?:-(?:us|au|in|apse))?\.cdn\.adyen\.com$/;
const ADYEN_HOSTS = "https://*.adyen.com";
/** A response nonce: base64 or base64url of at least 128 bits, as CSP's nonce-source grammar takes it. */
const NONCE = /^[A-Za-z0-9+/_-]{22,}={0,2}$/;

/**
 * The registrable domains of each payment module: a tenant image on a module this page does not run never widens its img-src. PayPal's and Venmo's
 * are Braintree's only with its wallet on.
 */
const PAYMENT_DOMAINS = {
  stripe: ["stripe.com", "link.com"],
  braintree: ["braintreegateway.com", "braintree-api.com"],
  wallet: ["paypal.com", "paypalobjects.com", "venmo.com"],
  adyen: ["adyen.com"],
  nmi: ["networkmerchants.com", "nmi.com"],
  authorizenet: ["authorize.net"],
} as const;
const FRAUD_DOMAINS: Record<ActiveFraudProviderId, readonly string[]> = {
  signifyd: ["signifyd.com"],
  nofraud: ["nofraud.com"],
};
const onDomain = (origin: string, domain: string) => { const host = new URL(origin).hostname.replace(/\.+$/, ""); return host === domain || host.endsWith(`.${domain}`); };
export const checkoutImageAllowed = (origin: string, provider: PaymentProviderId, wallet = false) =>
  !origin.includes("*") && !Object.entries(PAYMENT_DOMAINS)
    .some(([m, domains]) => (m !== provider || m === "nmi" || m === "authorizenet") && !(m === "wallet" && wallet) && domains.some((d) => onDomain(origin, d)))
  && !Object.values(FRAUD_DOMAINS).some((domains) => domains.some((d) => onDomain(origin, d)));

const SIGNIFYD_DEVICE = { script: ["https://cdn-scripts.signifyd.com"], connect: ["https://*.signifyd.com"] } as const;
const NOFRAUD_DEVICE = { script: ["https://services.nofraud.com"], connect: ["https://services.nofraud.com"] } as const;

export function fraudDirectives(provider: ActiveFraudProviderId): { script: string[]; connect: string[]; frame: string[]; img: string[] } {
  const hosts = provider === "signifyd" ? SIGNIFYD_DEVICE : NOFRAUD_DEVICE;
  return { script: [...hosts.script], connect: [...hosts.connect], frame: [], img: [] };
}

export type FraudDeviceCsp = { provider: ActiveFraudProviderId; live: boolean };
export type CheckoutFraudDevice = FraudDeviceCsp & { sessionId: string };

export function checkoutFraudDevice(
  checkout: { orgId: string; checkoutId: string; fraudProvider?: ActiveFraudProviderId | null },
  opts: { enabled?: readonly ActiveFraudProviderId[]; live: boolean; key: string | undefined },
): CheckoutFraudDevice | null {
  const provider = checkout.fraudProvider;
  if (!provider || !opts.enabled?.includes(provider) || !opts.key) return null;
  return { provider, live: opts.live, sessionId: fraudDeviceSessionId(opts.key, checkout.orgId, checkout.checkoutId) };
}

export type CheckoutCspOptions = {
  tipping?: boolean;
  addressAutocomplete?: boolean;
  logoUrl?: string | null;
  /** The provider frozen on the checkout (ADR §7); Stripe when absent. Only that provider's hosts are allowed. */
  provider?: PaymentProviderId;
  /** The route's mode: live hosts when true, sandbox or test hosts otherwise. A policy never names both. */
  live?: boolean;
  /** Stripe Link's hosts; on unless false. */
  link?: boolean;
  /** Braintree's PayPal and Venmo wallet: W hosts and `cspNonce`, which must then be a fresh response nonce (no fallback to unsafe-inline). */
  paypalVenmo?: boolean;
  challengeOrigin?: string;
  fastlane?: boolean;
  cspNonce?: string;
  expressWallets?: readonly ExpressWallet[];
  /** An Adyen live account's regional CDN origin, from the allowlist only; EU live when absent. */
  adyenCdnOrigin?: string;
  fraudDevice?: FraudDeviceCsp | null;
};

/** A policy the options cannot make safely (a wallet without a valid nonce, an unknown or mixed-mode CDN): the page is refused, never loosened. */
export class CheckoutCspError extends Error {}

/** Adyen's D for this route: the test CDN, or one live CDN from the allowlist. A CDN of the other mode is refused, never combined. */
function adyenCdn(live: boolean, origin: string | undefined): string {
  if (!live) {
    if (origin !== undefined && origin !== ADYEN_TEST_CDN) throw new CheckoutCspError("An Adyen test route takes only the test CDN");
    return ADYEN_TEST_CDN;
  }
  if (origin === undefined) return "https://checkoutshopper-live.cdn.adyen.com";
  if (!ADYEN_LIVE_CDN.test(origin)) throw new CheckoutCspError("Not an allowlisted Adyen live CDN");
  return origin;
}

/** The directives the provider adds over the strict base, per ADR §7. Stripe's are exactly the ones this page has always had. */
function providerDirectives(provider: PaymentProviderId, opts: CheckoutCspOptions) {
  const live = opts.live === true;
  switch (provider) {
    case "paypal": {
      if (!opts.cspNonce || !NONCE.test(opts.cspNonce)) throw new CheckoutCspError("PayPal needs a fresh response nonce");
      const venmo = opts.paypalVenmo === true || opts.expressWallets?.includes("venmo") === true;
      const hosts = venmo
        ? PAYPAL_VENMO
        : ["https://www.paypal.com", ...(!live ? ["https://www.sandbox.paypal.com"] : []), "https://www.paypalobjects.com"];
      const scripts = [...hosts, `'nonce-${opts.cspNonce}'`];
      return { script: scripts, frame: hosts, child: hosts, connect: hosts, img: hosts, style: scripts, formAction: "'none'" };
    }
    case "nmi": {
      const host = "https://secure.networkmerchants.com";
      return { script: [host], frame: [host], child: null, connect: [host], img: [], style: [], formAction: "'none'" };
    }
    case "authorizenet": {
      const host = live ? "https://js.authorize.net" : "https://jstest.authorize.net";
      const api = live ? "https://api2.authorize.net" : "https://apitest.authorize.net";
      return { script: [host], frame: [host], child: null, connect: [host, api], img: [], style: [], formAction: "'none'" };
    }
    case "braintree": {
      const wallet = opts.paypalVenmo === true || opts.fastlane === true;
      if (wallet && !(typeof opts.cspNonce === "string" && NONCE.test(opts.cspNonce))) throw new CheckoutCspError("PayPal, Venmo and Fastlane need a fresh response nonce");
      const w = wallet ? PAYPAL_VENMO : [];
      const nonce = wallet ? [`'nonce-${opts.cspNonce}'`] : [];
      const frame = [...BRAINTREE_FRAME, ...w];
      return {
        script: [...BRAINTREE_SCRIPT, ...w, ...nonce], frame, child: frame, connect: [...BRAINTREE_API(live), BRAINTREE_GRAPHQL, ...w],
        img: ["https://assets.braintreegateway.com", ...w], style: [...w, ...nonce], formAction: "'none'",
      };
    }
    case "adyen": {
      const cdn = adyenCdn(live, opts.adyenCdnOrigin);
      if (opts.cspNonce !== undefined && (typeof opts.cspNonce !== "string" || !NONCE.test(opts.cspNonce))) throw new CheckoutCspError("Adyen express needs a fresh response nonce");
      const allowed = (wallet: ExpressWallet) => opts.cspNonce && (!opts.expressWallets || opts.expressWallets.includes(wallet));
      const wallets = [
        ...(allowed("apple_pay") ? ["https://applepay.cdn-apple.com"] : []),
        ...(allowed("google_pay") ? ["https://pay.google.com"] : []),
        ...(allowed("paypal") ? ["https://*.paypal.com", "https://*.paypalobjects.com"] : []),
      ];
      const nonce = opts.cspNonce ? [`'nonce-${opts.cspNonce}'`] : [];
      const hosts = [ADYEN_HOSTS, ...wallets];
      return { script: [cdn, ...wallets, ...nonce], frame: hosts, child: null, connect: hosts, img: hosts, style: [cdn, ...wallets, ...nonce], formAction: "'self'" };
    }
    case "stripe": {
      const maps = opts.addressAutocomplete === true;
      const link = opts.link !== false;
      return {
        script: [...CSP_SCRIPT.slice(1), ...(maps ? [MAPS] : [])],
        frame: CSP_FRAME.filter((h) => link || !h.includes("link.com")),
        child: null,
        connect: CSP_CONNECT(maps).slice(1).filter((h) => link || !h.includes("link.com")),
        img: CSP_IMG.slice(2).filter((h) => link || !h.includes("link.com")),
        style: [],
        formAction: "'none'",
      };
    }
    default: {
      const unhandled: never = provider;
      throw new CheckoutCspError(`Unknown payment provider: ${unhandled}`);
    }
  }
}

/**
 * Allows this page's own files, the hosts of the checkout's one payment provider (Stripe.js and Link by default, see above; Braintree or Adyen per
 * ADR §7), and the image hosts of the thumbnails and logo on this page, except another provider's payment hosts. No inline script and no inline
 * style: a wallet that styles itself gets a nonce, never unsafe-inline. Throws CheckoutCspError rather than loosen the policy.
 */
export function checkoutCsp(images: PageContext["images"], opts: CheckoutCspOptions = {}): string {
  const provider = opts.provider === undefined ? "stripe" : opts.provider;
  if (opts.fastlane === true && provider !== "braintree") throw new CheckoutCspError("Fastlane requires Braintree");
  const add = providerDirectives(provider, opts);
  const wallet = (provider === "braintree" && (opts.paypalVenmo === true || opts.fastlane === true))
    || (provider === "paypal" && (opts.paypalVenmo === true || opts.expressWallets?.includes("venmo") === true));
  const tenant = [...imageHosts(images), ...logoHosts(opts.logoUrl)].filter((origin) => checkoutImageAllowed(origin, provider, wallet));
  const fraud = opts.fraudDevice ? fraudDirectives(opts.fraudDevice.provider) : { script: [], connect: [], frame: [], img: [] };
  return [
    "default-src 'none'",
    `script-src ${[...new Set(["'self'", ...add.script, ...fraud.script])].join(" ")}`,
    `frame-src ${[...new Set([...add.frame, ...(provider === "braintree" && opts.challengeOrigin ? [opts.challengeOrigin] : []), ...fraud.frame])].join(" ")}`,
    ...(add.child ? [`child-src ${add.child.join(" ")}`] : []),
    `connect-src ${[...new Set(["'self'", ...add.connect, ...fraud.connect])].join(" ")}`,
    `img-src ${[...new Set(["'self'", "data:", ...add.img, ...fraud.img, ...tenant])].join(" ")}`,
    `style-src ${["'self'", ...add.style].join(" ")}`,
    opts.fastlane === true ? "font-src 'self' https://*.paypalobjects.com" : "font-src 'self'",
    "base-uri 'none'",
    `form-action ${opts.tipping ? "'self'" : add.formAction}`,
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
}

/**
 * The policy of the thank-you and "payment is being confirmed" pages: this server's stylesheet, the image hosts of the order's lines, and
 * a script only when the page runs one (the analytics hook, or the loader of the pending page, which also asks this server for the order's status).
 */
export function thanksCsp(images: LineImages, opts: { script?: boolean; connect?: boolean; logoUrl?: string | null } = {}): string {
  return [
    "default-src 'none'",
    ...(opts.script ? ["script-src 'self'"] : []),
    ...(opts.connect ? ["connect-src 'self'"] : []),
    "style-src 'self'",
    `img-src ${[...new Set(["'self'", ...imageHosts(images), ...logoHosts(opts.logoUrl)])].join(" ")}`,
    "font-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
}

/** Strict no-script CSP for the zero-due review page: allows same-origin POST confirmation form and line/logo images only. */
export function reviewCsp(images: LineImages, logoUrl?: string | null): string {
  return [
    "default-src 'none'",
    "style-src 'self'",
    `img-src ${[...new Set(["'self'", ...imageHosts(images), ...logoHosts(logoUrl)])].join(" ")}`,
    "font-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join("; ");
}

export type CheckoutPageInput = {
  checkout: Created;
  clientSecret: string;
  sessionId: string;
  publishableKey: string;
  stripeAccount?: string;
  fakeStripe?: boolean;
  storefrontUrl: string;
  /** urls.cartUrl (src/checkout/config.ts); the storefront URL's /cart when absent. */
  cartUrl?: string;
  context: PageContext;
  /** The countries the delivery address may be in (Stripe's allowed list for this session). */
  countries?: string[];
  /** The "Email me with news and offers" box, as the shopper left it. */
  acceptsMarketing?: boolean;
  /** Whether the email marketing opt-in checkbox is shown at checkout (Settings > Customer privacy). Defaults to true. */
  emailMarketingEnabled?: boolean;
  /** ARCHWAY_DEV_ASSUME_CONSENT off a live deployment (src/ops/deployment.ts): the tracker assumes consent while no consent signal exists. */
  assumeConsent?: boolean;
  /** privacy.defaultConsentMode; only opt_out is written on the page (data-consent-mode), so an opt_in shop's page is unchanged. */
  consentMode?: "opt_in" | "opt_out";
  /** checkout.addressAutocomplete: a slot for Stripe's Address Element at the top of Delivery. Only a page that collects an address has one. */
  addressAutocomplete?: boolean;
  theme?: ThemeRender;
  blocks?: BlockPage;
  /** The shop's connected custom pixels (src/pixels/store.ts pagePixelsFor); null or absent leaves the page unchanged. */
  pixels?: PagePixels | null;
  /**
   * The checkout's payment client (ADR §7): the provider frozen on the checkout and its public, non-secret config, written as data-payment-provider
   * and data-provider-config, and the hashed URL of the provider's adapter from the closed registry (asset-names.ts providerAdapterUrl). Absent
   * leaves the page as it was, a Stripe page.
   */
  client?: CheckoutClient;
  fraudDevice?: CheckoutFraudDevice | null;
};

/** What a checkout page's script may know of its payment client. Public metadata only: never a key, a secret, a merchant account or an SDK URL. */
export type CheckoutClient = {
  threeDSecure?: { required: true; challengeOrigin: string; startPath: string };
  methods?: ("card" | "paypal" | "venmo" | "fastlane")[];
  methodLabels?: Partial<Record<"card" | "paypal" | "venmo", string>>;
  billingAddress?: {
    cardholderName: string; streetAddress: string; extendedAddress: string; locality: string; region: string; postalCode: string; countryCodeAlpha2: string;
  };
  revision?: string;
  amount?: string;
  cspNonce?: string;
  expressWallets?: readonly ExpressWallet[];
  provider: PaymentProviderId;
  live: boolean;
  locale: string;
  /** The checkout's opaque Commerce handle, when it has one. */
  handle: string | null;
  /** The same-origin path the page asks for its short-lived client grant (POST, routes.ts). */
  grantPath: string;
  /** /checkout-assets/providers/<provider>.<hash>.js, from asset-names.ts only. */
  adapterSrc: string;
  /** Adyen only: the account's client key, Adyen's public browser key for this mode. Never an API key or an HMAC key. */
  clientKey?: string;
};

/** The JSON of data-provider-config: exactly these public fields, whatever else a caller's object carries. */
export const providerConfig = (c: CheckoutClient) => ({ provider: c.provider, live: c.live, locale: c.locale, handle: c.handle, grantPath: c.grantPath, ...(c.methods && { methods: c.methods }),
  ...(c.provider === "braintree" && c.methodLabels && { methodLabels: {
    card: c.methodLabels.card, paypal: c.methodLabels.paypal, venmo: c.methodLabels.venmo,
  } }),
  ...(c.provider === "braintree" && c.threeDSecure && { threeDSecure: c.threeDSecure }),
  ...(c.provider === "braintree" && (c.threeDSecure || c.methods?.includes("fastlane")) && c.billingAddress ? { billingAddress: c.billingAddress } : {}),
  ...(c.provider === "adyen" && c.clientKey ? { clientKey: c.clientKey, environment: c.live ? "live" : "test" } : {}) });

const clientAttributes = (c: CheckoutClient | undefined) => c
  ? ` data-payment-provider="${esc(c.provider)}" data-provider-config="${esc(JSON.stringify(providerConfig(c)))}" data-provider-src="${esc(c.adapterSrc)}"${c.revision ? ` data-revision="${esc(c.revision ?? "")}"` : ""}${c.provider === "braintree" ? ` data-amount="${esc(c.amount ?? "")}"` : ""}${c.provider === "braintree" || c.provider === "paypal" || (c.provider === "adyen" && c.cspNonce) ? ` data-csp-nonce="${esc(c.cspNonce ?? "")}"` : ""}${c.provider === "adyen" && c.expressWallets ? ` data-express-wallets="${esc(c.expressWallets.join(","))}"` : ""}`
  : "";

/** Whether the page has the Address Element: the setting is on and the page collects a delivery address. The page's policy follows this. */
export const hasAddressElement = (c: Created, addressAutocomplete: boolean | undefined): boolean =>
  addressAutocomplete === true && Boolean(c.shipping && c.landedCostMode !== "ddp" && !((c.giftCardMinor || c.storeCreditMinor) && c.deliveryAddress));

const usesFrozenDeliveryAddress = (landedCostMode: Created["landedCostMode"], provider: PaymentProviderId | undefined): boolean =>
  landedCostMode === "ddp" || (provider !== undefined && provider !== "stripe");

// startCheckout admits only one billing interval and trial. The renewal includes the recurring
// Stripe items at their snapshot prices. The checkout coupon applies only to the first invoice.
function subscriptionOffer(c: Created, policies: PageContext["policies"], storefrontUrl: string, discountMinor: bigint) {
  if (c.mode !== "subscription") return null;
  const plans = c.lines.filter(l => l.sellingPlan);
  const plan = plans[0]?.sellingPlan;
  if (!plan) throw new Error("Subscription checkout has no selling plan");
  const { interval } = recurringParams(plan);
  const count = plan.billingIntervalCount;
  const cadence = count === 1 ? interval : `${count} ${interval}s`;
  const shipping = recurringShippingPlan(c.lines) ? c.shippingMinor : 0n;
  const amount = sumMinor([shipping, ...plans.map(l => multiplyMinor(BigInt(l.unitMinor), BigInt(l.quantity)))]);
  const trial = trialDaysOf(c.lines);
  const price = `${trial ? `${trial}-day free trial, then ` : ""}${formatMoney(amount, c.currency)} every ${cadence}`;
  const details = [
    "Renews automatically until you cancel.",
    shipping > 0n ? `Includes ${formatMoney(shipping, c.currency)} shipping.` : "",
    discountMinor > 0n ? `The ${formatMoney(discountMinor, c.currency)} item discount applies today only.` : "",
  ].filter(Boolean).join(" ");
  const policy = policies.some(p => p.handle === "subscription-policy")
    ? ` <a href="${esc(storefrontUrl)}/policies/subscription-policy" target="_blank" rel="noopener noreferrer">Subscription policy</a>` : "";
  const terms = `<strong>${esc(price)}${c.taxMode === "stripe_tax" ? " plus applicable tax" : ""}</strong> ${esc(details)}${policy}`;
  return { terms, label: `Subscription · Every ${cadence}` };
}

/** When a pre-order's balance is due, as the page says it: the release date, or the days after the order. */
function balanceDue(t: DeferredTerms): string {
  if (t.remainingBalanceChargeTrigger === "EXACT_TIME") {
    return `on ${new Date(t.remainingBalanceChargeExactTime!).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" })}`;
  }
  const days = t.remainingBalanceChargeAfterDays!;
  return `${days} day${days === 1 ? "" : "s"} after your order`;
}

export function checkoutPage({ checkout: c, clientSecret, sessionId, publishableKey, stripeAccount, fakeStripe, storefrontUrl, cartUrl, context, assumeConsent, consentMode, countries = [], acceptsMarketing, emailMarketingEnabled = true, addressAutocomplete, theme, blocks, pixels = null, client, fraudDevice = null }: CheckoutPageInput): string {
  const withPixels = pixels && pixels.pixels.length ? pixels : null;
  const trial = trialSignupTotals(c);
  const discountMinor = trial?.discountMinor ?? c.discountMinor;
  const offer = subscriptionOffer(c, context.policies, storefrontUrl, discountMinor);
  const lines: SummaryLine[] = c.lines.map((l) => {
    const image = context.images.get(l.variantId);
    return {
      title: l.productTitle, variantTitle: l.variantTitle, quantity: l.quantity,
      lineMinor: checkoutChargeOf(l.sellingPlan, multiplyMinor(BigInt(l.unitMinor), BigInt(l.quantity))),
      purchaseLabel: offer ? (l.sellingPlan ? offer.label : "One-time purchase") : l.deferredPlan ? l.deferredPlan.name : undefined,
      imageUrl: image?.url, imageAlt: image?.alt ?? l.productTitle, attributes: l.attributes,
    };
  });
  const tenderMinor = sumMinor([c.giftCardMinor ?? 0n, c.storeCreditMinor ?? 0n]);
  // Pay now: a trial charges what is payable at signup (trialSignupTotals; Stripe adds its tax when the page loads), any other checkout what is due.
  // A pre-order charges its deposit now and its balance later (src/subscriptions/deferred.ts): what is due is the total less that balance.
  const balance = deferredBalance(c.lines);
  const payNow = subtractMinor(subtractMinor(trial?.totalMinor ?? c.totalMinor, tenderMinor), balance?.remainingMinor ?? 0n);
  const payLabel = trial ? (payNow > 0n ? "Start trial and pay" : "Start free trial") : offer ? "Subscribe and pay" : "Pay now";
  const hasTender = tenderMinor > 0n;
  const providerAddress = usesFrozenDeliveryAddress(c.landedCostMode, client?.provider) && c.shipping && c.deliveryAddress ? c.deliveryAddress : null;
  const collectAddress = c.shipping && !((hasTender || providerAddress) && c.deliveryAddress);
  const addressElement = hasAddressElement(c, addressAutocomplete);
  const layout = theme?.layout;
  const compact = layout?.headerLayout === "inline" || layout?.colorScheme === "dark";
  const shell = {
    shopName: context.shopName, logoUrl: context.logoUrl, homeUrl: storefrontUrl,
    cartUrl: cartUrl ?? `${storefrontUrl}/cart`, layout,
  };
  const header = layout?.headerLayout === "inline" ? siteHeader(shell) : "";
  const summary = summaryHtml({
    currency: c.currency, lines, subtotalMinor: trial?.subtotalMinor ?? c.subtotalMinor, discountMinor, discountCodes: c.discountCodes,
    tipMinor: c.tipMinor, shippingMinor: trial?.shippingMinor ?? c.shippingMinor, taxMinor: c.taxMinor ?? 0n, giftCardMinor: c.giftCardMinor,
    storeCreditMinor: c.storeCreditMinor,
    storeCredit: c.storeCreditAvailableMinor && c.storeCreditAvailableMinor > 0n ? { availableMinor: c.storeCreditAvailableMinor, applied: Boolean(c.useStoreCredit) } : undefined,
    totalMinor: payNow,
    // Tax follows the delivery address on a page that asks for one: until the Session has it, the figure is an estimate.
    checkout: { estimatedTax: Boolean(collectAddress), compact, subscription: Boolean(offer),
      ...(balance && balance.remainingMinor > 0n ? { deferred: { remainingMinor: balance.remainingMinor, due: balanceDue(balance.terms) } } : {}) },
  });
  const total = esc(formatMoney(payNow, c.currency));
  const policyLinks = context.policies.map((p) => ({
    kind: p.kind,
    link: `<a href="${esc(storefrontUrl)}/policies/${esc(encodeURIComponent(p.handle))}" target="_blank" rel="noopener noreferrer">${esc(p.title)}</a>`,
  }));
  const noticeLinks = policyLinks.filter(({ kind }) => kind !== "contact").map(({ link }) => link);
  const policyNotice = !layout?.compactPolicyLinks && noticeLinks.length
    ? `<p id="pay-policies" class="hint">Review our shop policies before paying. ${noticeLinks.join(" · ")}</p>`
    : "";
  const policies = policyLinks.length
    ? `<footer class="policies">${layout?.compactPolicyLinks ? `<button type="button" id="show-policies" aria-haspopup="dialog" aria-controls="policy-dialog" hidden>Terms and policies</button>
<dialog id="policy-dialog" aria-labelledby="show-policies"><form method="dialog"><button class="button secondary">Close</button></form></dialog>` : ""}<nav aria-label="Shop policies"><ul>${policyLinks.map(({ link }) => `<li>${link}</li>`).join("")}</ul></nav></footer>`
    : "";
  const destination = deliveryCountries(c, countries);
  const preselect = acceptsMarketing === undefined && collectAddress ? c.formSettings?.emailMarketingPreselectCountries ?? [] : [];
  const checked = acceptsMarketing ?? (destination.list.length > 0 && preselect.includes(destination.first));
  const marketing = preselect.length ? ` data-marketing-countries="${esc(preselect.join(" "))}"` : "";
  const delivery = providerAddress
    ? `<section class="step"><h2>Delivery</h2><p>${esc([providerAddress.address1, providerAddress.address2, providerAddress.city, providerAddress.provinceCode, providerAddress.zip, providerAddress.countryCode].filter(Boolean).join(", "))}</p></section>`
    : collectAddress ? `
${deliverySection(c, destination, addressElement, compact)}
${c.offer?.shipments?.length ? shipmentMethods(c) : hasTender ? "" : c.mode === "subscription" ? subscriptionMethods(c) : `<section class="step" id="shipping-method" data-archway-slot="shipping-method" aria-labelledby="method-h"><h2 id="method-h">Shipping method</h2>
<fieldset class="methods"><legend class="sr-only">Shipping method</legend><div id="shipping-options"><p class="hint">Enter your delivery address to see shipping methods.</p></div></fieldset></section>`}` : "";
  const analytics = {
    ...checkoutAnalytics(c, context.legacy),
    ...(blocks?.events.length ? { blockPlacements: blocks.events } : {}),
  };
  const duties = c.landedCostMode === "ddp" ? `<p>Duties and import taxes included · ${esc(formatMoney(c.landedCostMinor ?? 0n, c.currency))}</p>`
    : c.landedCostMode === "dap" ? `<p>Duties and taxes will be collected on delivery.${c.landedCostEstimateMinor != null ? ` Estimated at ${esc(formatMoney(c.landedCostEstimateMinor, c.currency))}.` : ""}</p>` : "";
  const tipping = c.tipping;
  const digits = tipping?.tippingEnabled ? storedExponent(c.currency) : 0;
  const tipForm = tipping?.tippingEnabled ? `<form class="step" id="tip-form" method="post">
<fieldset class="methods"><legend>${esc(tipping.tippingLabel ?? "Add a tip")}</legend>
<div class="discount-row"><button class="button secondary" formnovalidate name="bps" value="0">No tip</button>
${tipping.tippingPresets.map(bps => `<button class="button secondary" formnovalidate name="bps" value="${bps}">${bps / 100}%</button>`).join("")}</div>
${tipping.tippingCustomEnabled ? `<label class="field">Custom tip (${esc(c.currency)}, up to ${tipping.tippingMaxBps / 100}%)<input name="amount" inputmode="decimal" data-digits="${digits}" pattern="[0-9]+${digits ? `([.,][0-9]{1,${digits}})?` : ""}" maxlength="16" required><input type="hidden" name="minor"></label>
<button class="button secondary" name="bps" value="custom">Apply tip</button>` : ""}</fieldset></form>` : "";
  const appearance = theme?.style ? ` data-stripe-appearance="${esc(JSON.stringify(theme.stripeAppearance))}"` : "";
  const visible = (placement: "ACCELERATED_CHECKOUT" | "PAYMENT_METHOD") =>
    c.paymentMethods?.filter(method => method.placements?.includes(placement)).map(method => method.key).join(",");
  // Send only the method identifiers for this placement. Never expose run inputs or registration settings.
  const methodOrder = c.paymentCatalog !== "provider" || !c.paymentMethods ? "" : client?.provider === "adyen"
    ? ` data-dropin-methods="${esc(visible("PAYMENT_METHOD") ?? "")}"`
    : !client || client.provider === "stripe" ? ` data-express-wallets="${esc(visible("ACCELERATED_CHECKOUT") ?? "")}"` : "";
  const body = `<div class="layout${compact ? " compact" : ""}" id="checkout-root"${methodOrder}${c.landedCostMode === "ddp" ? ` data-ddp="1"` : ""}${appearance}${marketing}${fakeStripe ? ` data-stripe-src="${ASSET_PATH}/fake-stripe.js"` : ""}${stripeAccount ? ` data-stripe-account="${esc(stripeAccount)}"` : ""} data-publishable-key="${esc(publishableKey)}" data-client-secret="${esc(clientSecret)}" data-session-id="${esc(sessionId)}"${c.successUrl ? ` data-success-url="${esc(c.successUrl)}"` : ""}${clientAttributes(client)}${fraudDevice ? ` data-fraud-session="${esc(fraudDevice.sessionId)}"` : ""} data-gift-card="${hasTender ? "1" : "0"}"${c.mode === "subscription" ? ` data-subscription="1"` : ""} data-shipping="${collectAddress ? "1" : "0"}" data-phone="${esc(c.shippingPhone)}" data-currency="${esc(c.currency)}" data-analytics="${esc(JSON.stringify(analytics))}"${assumeConsent ? ` data-assume-consent="1"` : ""}${consentMode === "opt_out" ? ` data-consent-mode="opt_out"` : ""}${addressElement ? ` data-address-autocomplete="1"` : ""}${withPixels ? ` data-pixels="${esc(JSON.stringify(withPixels))}"` : ""}>
${header}<main id="main" class="form-col">
${tipForm}<form id="checkout-form" novalidate aria-label="Checkout">
${blocks?.html.before_express_checkout ?? ""}<section class="step" id="express" data-archway-slot="express-pay" aria-labelledby="express-h" hidden><h2 id="express-h"${compact ? "" : ` class="sr-only"`}>Express checkout</h2>${offer ? `<p class="renewal">${offer.terms}</p>` : ""}<div id="express-element" class="slot"></div><p class="or"><span>${compact ? "OR" : "or pay another way"}</span></p></section>
${contactSection(c.buyerEmail, checked, c.formSettings?.emailMarketingLabel, compact, emailMarketingEnabled)}${delivery}${duties}
<section class="step" data-archway-slot="payment" aria-labelledby="payment-h"><h2 id="payment-h">Payment</h2><p class="hint">All transactions are secure and encrypted.</p><div id="payment-element" class="slot"></div></section>
<p id="stripe-loading" class="hint" role="status">Loading secure payment form&hellip;</p>
<div id="checkout-error" class="error" role="alert" aria-live="assertive" tabindex="-1"></div>
<button type="button" id="stripe-retry" class="button retry" hidden>Try again</button>
${blocks?.html.before_pay_button ?? ""}${offer ? `<p id="renewal-terms" class="renewal">${offer.terms}</p>` : ""}<button type="submit" id="pay" class="button primary" disabled${offer ? ` aria-describedby="renewal-terms${policyNotice ? " pay-policies" : ""}"` : policyNotice ? ' aria-describedby="pay-policies"' : ""}><span class="label">${payLabel}</span><span class="spinner" aria-hidden="true"></span><span class="amount" data-total>${total}</span></button>${policyNotice}
<p id="pay-status" class="sr-only" role="status" aria-live="polite" tabindex="-1"></p>
</form>${policies}
<div id="pay-overlay" class="pay-overlay" hidden aria-hidden="true"><div class="pay-overlay-card"><span class="spinner-lg"></span><p id="pay-overlay-text">Processing payment&hellip;</p></div></div>
</main>
<aside class="summary" data-archway-slot="order-summary" aria-label="Order summary">
<button type="button" class="summary-toggle" id="summary-toggle" aria-expanded="false" aria-controls="summary-body"><span class="toggle-label">Show order summary</span><strong data-total>${total}</strong></button>
<div class="summary-body" id="summary-body">${summary}${blocks?.html.after_order_summary ?? ""}</div>
</aside>
</div>`;
  const bundled = client?.provider === "stripe";
  const script = bundled ? `${ASSET_PATH}/${STRIPE_ENTRY.file}` : assetUrl("checkout.js");
  const preload = client && !bundled ? `<link rel="modulepreload" href="${esc(client.adapterSrc)}">` : "";
  return page("Checkout", body, {
    ...shell,
    bodyClass: "checkout",
    // The tip module restores the cart URL before checkout.js starts. Checkout inserts Stripe.js after its listeners exist, from
    // https://js.stripe.com only (never bundled). The module does not block first paint.
    // With custom pixels, their host (pixels.js) comes first: module scripts run in order, so it listens before checkout.js sends an event.
    head: `${preload}${tipForm ? `<link rel="stylesheet" href="${assetUrl("tip.css")}"><script type="module" src="${assetUrl("tip.js")}"></script>` : ""}${withPixels ? `<script type="module" src="${ASSET_PATH}/pixels.js"></script>` : ""}<script type="module" src="${script}"></script>${theme?.style ?? ""}${blocks?.style ?? ""}`,
  });
}

/** Contact: the email, an ordinary field of this page. checkout.js hands it to the Checkout Session (actions.updateEmail) once it is valid. */
function contactSection(email: string | null, acceptsMarketing: boolean, label = "Email me with news and offers", compact = false, showMarketing = true): string {
  return `<section class="step" data-archway-slot="contact" aria-labelledby="contact-h"><h2 id="contact-h">Contact</h2>
<div class="field field-email"><label for="f-email">Email</label><input type="email" id="f-email" name="email"${compact ? ` placeholder=" "` : ""} autocomplete="email" inputmode="email" autocapitalize="off" spellcheck="false" required aria-required="true" value="${esc(email ?? "")}"><span class="field-error" id="e-email" role="alert"></span></div>${showMarketing ? `\n<div class="check"><input type="checkbox" id="f-marketing" name="marketing"${acceptsMarketing ? " checked" : ""}><label for="f-marketing">${esc(label)}</label></div>` : ""}
</section>`;
}

/**
 * A subscription's rates. Its Stripe session charges the shipping as a line priced when the session starts (start.ts sessionParams), so Stripe has
 * no methods to show: the page lists the checkout's rates itself, the priced one picked, and checkout.js loads the link again with a pick
 * (`shipping_rate`). No rates (a checkout with nothing to ship): no section.
 */
function subscriptionMethods(c: Created): string {
  const options = c.offer?.options ?? [];
  if (!options.length) return "";
  const radios = options.map((o, i) => `<label class="method"><input type="radio" name="shipping-method" value="${esc(o.id)}"${i === 0 ? " checked" : ""}><span class="method-name">${esc(o.title)}</span><span class="method-price">${esc(formatMoney(BigInt(o.amountMinor), c.currency))}</span></label>`).join("");
  return `<section class="step" id="shipping-method" data-archway-slot="shipping-method" aria-labelledby="method-h"><h2 id="method-h">Shipping method</h2>
<fieldset class="methods"><legend class="sr-only">Shipping method</legend><div id="shipping-options">${radios}</div></fieldset></section>`;
}

/**
 * The rates of each shipment, picked on this page: a cart in two or more shipping profiles ships in a shipment each, and a cart with more rates
 * than Stripe's form shows (SHIP-14) has its one shipment's rates listed here. The session was given the one rate the picks add up to, so
 * checkout.js loads the link again with every pick (`shipping_rates`) when one changes.
 */
function shipmentMethods(c: Created): string {
  const shipments = c.offer?.shipments ?? [];
  const titles = new Map(c.lines.map((l) => [l.lineId, l.productTitle]));
  const groups = shipments.map((m) => {
    const items = shipments.length > 1 ? `<p class="hint">${esc(m.lineIds.map((id) => titles.get(id) ?? "").filter(Boolean).join(", "))}</p>` : "";
    const radios = m.options.map((o) => `<label class="method"><input type="radio" name="shipment-${esc(m.groupKey)}" data-group="${esc(m.groupKey)}" value="${esc(o.id)}"${o.id === m.selectedRateId ? " checked" : ""}><span class="method-name">${esc(o.title)}</span><span class="method-price">${esc(formatMoney(BigInt(o.amountMinor), c.currency))}</span></label>`).join("");
    return `<fieldset class="methods shipment"><legend${shipments.length > 1 ? "" : ` class="sr-only"`}>${esc(m.title)}</legend>${items}${radios}</fieldset>`;
  }).join("");
  // A split cart can still be picked up or delivered locally instead: the session holds those beside the shipments' one rate, and checkout.js
  // lists the session's options here (renderMethods), as it does on a page with no shipments.
  const instead = shipments.length > 1 && (c.offer?.options.length ?? 0) > 1
    ? `<fieldset class="methods"><legend>Delivery</legend><div id="shipping-options"></div></fieldset>` : "";
  return `<section class="step" id="shipping-method" data-archway-slot="shipping-method" data-shipments="1" aria-labelledby="method-h"><h2 id="method-h">Shipping method</h2>${groups}${instead}</section>`;
}

function deliveryCountries(c: Created, countries: string[]) {
  const list = [...new Set(countries.map((x) => x.toUpperCase()))].sort((a, b) => countryName(a).localeCompare(countryName(b)));
  const address = c.deliveryAddress;
  const wanted = address?.countryCode?.toUpperCase();
  const first = (wanted && list.includes(wanted) ? wanted : list.includes(c.shopCountry.toUpperCase()) ? c.shopCountry.toUpperCase() : list[0] ?? c.shopCountry).toUpperCase();
  return { list, first };
}

/** Delivery: the country list, the fields of the first country, and one template per layout. */
function deliverySection(c: Created, { list, first }: ReturnType<typeof deliveryCountries>, addressElement: boolean, compact: boolean): string {
  const address = c.deliveryAddress;
  const wanted = address?.countryCode?.toUpperCase();
  const options = list.map((code) => `<option value="${esc(code)}" data-format="${esc(formatKeyOf(code))}"${code === first ? " selected" : ""}>${esc(countryName(code))}</option>`).join("");
  const keys = [...new Set(list.map(formatKeyOf))];
  const templates = keys.map((key) => {
    const sample = list.find((code) => formatKeyOf(code) === key)!;
    return `<template id="format-${esc(key)}" data-required="${esc(requiredAttr(sample, c.shippingPhone, c.formSettings))}">${deliveryFieldsHtml(sample, { phone: c.shippingPhone, settings: c.formSettings, compact })}</template>`;
  }).join("");
  const values = address && wanted === first ? { firstName: address.firstName, lastName: address.lastName, company: address.company, address1: address.address1, address2: address.address2, city: address.city, province: address.provinceCode, postalCode: address.zip, phone: address.phone } : {};
  // The Address Element's slot (checkout.addressAutocomplete). checkout.js fills the fields below from it; they stay, as the fallback and as what is sent.
  const slot = addressElement ? `\n<div id="address-element" class="slot address-slot" data-archway-slot="address-autocomplete"></div>` : "";
  return `<section class="step" data-archway-slot="delivery" aria-labelledby="delivery-h"><h2 id="delivery-h">Delivery</h2>${slot}
<div class="field field-country"><label for="f-country">Country/region</label><select id="f-country" name="country" autocomplete="country" required aria-required="true">${options}</select></div>
<div id="delivery-fields" data-format="${esc(addressFormat(first).key)}" data-required="${esc(requiredAttr(first, c.shippingPhone, c.formSettings))}">${deliveryFieldsHtml(first, { values, phone: c.shippingPhone, settings: c.formSettings, compact })}</div>${templates}
</section>`;
}

export type ZeroDueReviewPageInput = {
  checkout: Created;
  token: string;
  key: string;
  confirmToken: string;
  shippingRate?: string;
  shippingRates?: string;
  storefrontUrl: string;
  cartUrl?: string;
  context: PageContext;
  theme?: ThemeRender;
};

function reviewAddressLines(address: NonNullable<Created["deliveryAddress"]>): string[] {
  const name = [address.firstName, address.lastName].filter(Boolean).join(" ").trim();
  const regionLine = [address.city, address.provinceCode, address.zip].filter(Boolean).join(", ").trim();
  const country = address.countryCode ? countryName(address.countryCode.toUpperCase()) : "";
  return [name, address.company ?? "", address.address1 ?? "", address.address2 ?? "", regionLine, country, address.phone ?? ""]
    .map((v) => v.trim())
    .filter(Boolean);
}

/** Final review page for $0 / stored-value-covered checkouts: zero side effects on GET, explicit POST confirmation form. */
export function zeroDueReviewPage({
  checkout: c,
  token,
  key,
  confirmToken,
  shippingRate,
  shippingRates,
  storefrontUrl,
  cartUrl,
  context,
  theme,
}: ZeroDueReviewPageInput): string {
  const m = (minor: bigint) => esc(formatMoney(minor, c.currency));
  const layout = theme?.layout;
  const compact = layout?.headerLayout === "inline" || layout?.colorScheme === "dark";
  const shell = {
    shopName: context.shopName,
    logoUrl: context.logoUrl,
    homeUrl: storefrontUrl,
    cartUrl: cartUrl ?? `${storefrontUrl}/cart`,
    layout,
  };
  const header = layout?.headerLayout === "inline" ? siteHeader(shell) : "";
  const lines: SummaryLine[] = c.lines.map((l) => {
    const image = context.images.get(l.variantId);
    const unitMinor = BigInt(l.unitMinor);
    const lineMinor = multiplyMinor(unitMinor, BigInt(l.quantity));
    return {
      title: l.productTitle,
      variantTitle: l.variantTitle,
      quantity: l.quantity,
      lineMinor,
      purchaseLabel: l.quantity > 1 ? `${formatMoney(unitMinor, c.currency)} each` : undefined,
      imageUrl: image?.url,
      imageAlt: image?.alt ?? l.productTitle,
      attributes: l.attributes,
    };
  });
  const summary = summaryHtml({
    currency: c.currency,
    lines,
    subtotalMinor: c.subtotalMinor,
    discountMinor: c.discountMinor,
    discountCodes: c.discountCodes,
    shippingMinor: c.shippingMinor,
    taxesIncluded: c.taxesIncluded,
    taxMinor: c.taxMinor ?? 0n,
    giftCardMinor: c.giftCardMinor,
    storeCreditMinor: c.storeCreditMinor,
    tipMinor: c.tipMinor,
    totalMinor: 0n,
    totalLabel: "Due today",
  });
  const dueZero = m(0n);
  const row = (label: string, value: string, cls = "") =>
    `<div${cls ? ` class="${cls}"` : ""}><dt>${label}</dt><dd>${value}</dd></div>`;
  const detailRows: string[] = [];
  if (c.buyerEmail) detailRows.push(row("Contact", esc(c.buyerEmail), "contact"));
  if (c.shipping && c.deliveryAddress) {
    const addr = reviewAddressLines(c.deliveryAddress);
    if (addr.length) detailRows.push(row("Delivery address", addr.map(esc).join("<br>")));
  }
  if (c.shipping && c.offer?.options[0]) {
    const chosen = c.offer.options[0];
    const shipCost = BigInt(chosen.amountMinor) > 0n ? ` &middot; ${m(BigInt(chosen.amountMinor))}` : " &middot; Free";
    detailRows.push(row("Shipping method", `${esc(chosen.title)}${shipCost}`));
  }
  if (c.discountMinor > 0n || c.discountCodes.length > 0) {
    const label = c.discountCodes.length ? c.discountCodes.map(esc).join(", ") : "Automatic discount";
    detailRows.push(row("Discounts", `${label}${c.discountMinor > 0n ? ` &middot; &minus;${m(c.discountMinor)}` : ""}`));
  }
  const tenders: string[] = [];
  for (const gc of c.giftCardTenders ?? []) {
    const cardLabel = gc.lastCharacters ? `Gift card ending in ${esc(gc.lastCharacters)}` : "Gift card";
    tenders.push(`${cardLabel} &middot; &minus;${m(gc.amountMinor)}`);
  }
  if ((c.giftCardMinor ?? 0n) > 0n && !(c.giftCardTenders?.length)) {
    tenders.push(`Gift cards &middot; &minus;${m(c.giftCardMinor!)}`);
  }
  if ((c.storeCreditMinor ?? 0n) > 0n) {
    tenders.push(`Store credit &middot; &minus;${m(c.storeCreditMinor!)}`);
  }
  if (!tenders.length) tenders.push("No payment required");
  tenders.push(`Due today &middot; <strong>${dueZero}</strong>`);
  detailRows.push(row("Payment", tenders.join("<br>")));

  const action = `/checkouts/cn/${encodeURIComponent(token)}/complete?key=${encodeURIComponent(key)}`;
  const hiddenInputs = [
    `<input type="hidden" name="confirm_token" value="${esc(confirmToken)}">`,
    ...(shippingRate ? [`<input type="hidden" name="shipping_rate" value="${esc(shippingRate)}">`] : []),
    ...(shippingRates ? [`<input type="hidden" name="shipping_rates" value="${esc(shippingRates)}">`] : []),
  ].join("");
  const policyLinks = context.policies.map((p) =>
    `<a href="${esc(storefrontUrl)}/policies/${esc(encodeURIComponent(p.handle))}" target="_blank" rel="noopener noreferrer">${esc(p.title)}</a>`);
  const policies = policyLinks.length
    ? `<footer class="policies"><nav aria-label="Shop policies"><ul>${policyLinks.map((link) => `<li>${link}</li>`).join("")}</ul></nav></footer>`
    : "";

  const body = `<div class="layout${compact ? " compact" : ""}" id="zero-due-review-root">
${header}<main id="main" class="form-col"><div class="thanks-col">
<header><p class="eyebrow">Final review</p><h1>Review and place your order</h1><p class="hint">Nothing is due today. Confirm your details below to place your order.</p></header>
<section class="box" aria-labelledby="review-details-h"><h2 id="review-details-h">Order details</h2><dl class="details">${detailRows.join("")}</dl></section>
<form method="post" action="${esc(action)}" id="zero-due-confirm-form">${hiddenInputs}<button type="submit" id="place-order" class="button primary">Place order</button></form>
${policies}
</div></main>
<aside class="summary" data-archway-slot="order-summary" aria-label="Order summary">
<input type="checkbox" id="summary-check" class="summary-check sr-only"><label for="summary-check" class="summary-toggle"><span class="toggle-label"><span class="when-closed">Show order summary</span><span class="when-open">Hide order summary</span></span><strong data-total>${dueZero}</strong></label>
<div class="summary-body"><h2 class="sr-only">Order summary</h2>${summary}</div>
</aside>
</div>`;

  return page("Review your order", body, {
    ...shell,
    bodyClass: "checkout",
    head: theme?.style ?? "",
  });
}
