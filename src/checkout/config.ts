// Checkout settings read from the environment. Stripe is optional: without a key the server still serves the
// storefront API, and the checkout and webhook routes answer 503.
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { shopDomains } from "../db/schema.ts";
import { fastlaneRoot } from "../shop/fastlane-domains.ts";
import type { RateOptions } from "../fulfillment/shop-ports.ts";
import { fakeStripeOrigin, type FakeStripeOrigin } from "./fake-stripe-lock.ts";
import { environmentTag } from "./environment.ts";
import { checkoutOrigin } from "./origin.ts";
import { configuredShippingCountries } from "./shipping-countries.ts";
import type { EnvironmentTag } from "./environment.ts";
import { areExperimentalAdaptersEnabled, isExperimentalProvider } from "../payments/experimental.ts";
import { isLivePaymentsAllowed } from "../payments/port.ts";
import { paymentsFor, paymentsFromSettings, assertStripeKeyAllowed } from "../shop/payments.ts";
import { cartUrlOn, isPaymentMethodConfiguration, settingsFromEnv } from "../shop/settings.ts";
import { assertStorefrontConfigured, assumeConsentFromEnv } from "../ops/deployment.ts";
import type { TaxProviderPort } from "../tax/port.ts";
import type { StripePort } from "./stripe.ts";

export type CheckoutDeps = {
  /** Test and ops seams for live carrier rates (local base URLs). Never from a shop's settings, which name no host (src/fulfillment/shop-ports.ts). */
  liveRates?: RateOptions;
  fakeStripeOrigin?: FakeStripeOrigin;
  stripe?: StripePort;
  hostedCardPrimary?: "nmi" | "authorizenet";
  hostedCard?: { provider: "nmi"; live: boolean; tokenizationKey: string }
    | { provider: "authorizenet"; live: boolean; apiLoginId: string; clientKey: string };
  paypalPrimary?: boolean;
  paypal?: import("../shop/payments.ts").Payments["paypal"];
  paypalWallets?: readonly import("../shop/settings.ts").ExpressWallet[];
  braintreePrimary?: boolean;
  braintreeLive?: boolean;
  braintreeThreeDSecure?: "off" | "required" | "sca_only";
  challengeOrigin?: string;
  threeDSecureSecret?: string;
  braintreeFastlaneEnabled?: boolean;
  braintreeFastlaneDomains?: string[];
  scheduledRegistry?: import("../shop/payments.ts").Payments["scheduledRegistry"];
  registry?: import("../shop/payments.ts").Payments["registry"];
  tax?: TaxProviderPort;
  taxFor?: import("../shop/payments.ts").Payments["taxFor"];
  /** The signing secret for an org's webhook endpoint, or undefined when the org has none. */
  webhookSecret?: (orgId: string) => string | undefined;
  /** The org's Adyen account (merchant account, client key, HMAC and API keys, mode), or undefined when it has none. */
  adyen?: (orgId: string) => import("../shop/payments.ts").AdyenShopConfig | undefined;
  /** Builds the Adyen gateway of a route resolved from the org's payment accounts (when no pre-bound gateway is in `registry`). */
  adyenGateway?: import("../shop/payments.ts").Payments["adyenGateway"];
  /** The shop's primary provider is Adyen (payments.primary): new checkouts start on its Adyen route (src/checkout/adyen.ts). Absent: Stripe, as ever. */
  adyenPrimary?: boolean;
  /** Where this server is reachable by shoppers (Stripe's success_url) and by the storefront (cancel_url). */
  publicUrl: string;
  storefrontUrl: string;
  /** Where the checkout page's Return to cart and its stale-session recovery go: urls.cartUrl when it is https without credentials on the storefront's origin, else `${storefrontUrl}/cart`. */
  cartUrl?: string;
  /** The origin shoppers see for checkout and Stripe's return address: urls.checkoutUrl, else the storefront URL, else the public URL (src/checkout/origin.ts). */
  checkoutOrigin: string;
  /** Which deployment this is. Stamped on every Stripe session and payment intent; events that name another one are ignored. */
  tag: EnvironmentTag;
  /** Countries the checkout may ship to; the shop's own country when omitted. */
  shippingCountries?: string[];
  /** "elements": Archway renders the checkout page and Stripe's Elements fill it. "hosted": redirect to Stripe's own page. */
  checkoutUi: CheckoutUi;
  /** The currency the Stripe account settles in. A charge in another currency must meet this one's minimum after conversion (see checkout/minimum.ts). */
  settlementCurrency?: string;
  /** stripe.paymentMethodConfiguration: the `pmc_` configuration every session names. Unset: the account's default (dynamic payment methods). */
  paymentMethodConfiguration?: string;
  /** checkout.addressAutocomplete: the checkout page adds Stripe's Address Element over its own Delivery fields, and its policy allows Google Maps. */
  addressAutocomplete?: boolean;
  /** The key Stripe.js on the checkout page starts with. Safe to put in a page; the checkout page needs it. */
  stripePublishableKey?: string;
  stripeAccount?: string;
  stripeLiveAllowed?: () => boolean;
  /** True when the configured Stripe key is a live key; false/undefined in test mode. */
  stripeLivemode?: boolean;
  /** The shop whose credentials back this checkout adapter. */
  paymentsShop?: string;
  /** ARCHWAY_ALLOW_ENVIRONMENT_MIGRATION=1: an event tagged for another environment or host is still processed when its checkout is in this database (a cutover). */
  allowEnvironmentMigration?: boolean;
  /** ARCHWAY_DEV_ASSUME_CONSENT=1 off a live deployment: the pages tell the tracker to assume consent while no consent signal exists (src/ops/deployment.ts). */
  assumeConsent?: boolean;
  /** privacy.defaultConsentMode: what the pages' tracker does before the shopper answers (opt_in unless the shop chose opt_out). */
  consentMode?: "opt_in" | "opt_out";
  /**
   * ARCHWAY_ACP_TEST_VAULT=1 in test-mode Stripe: the contract-tested stand-in for an ACP delegated-payment vault (`delegate_payment` and `vt_*` tokens) is on.
   * It decides a card's fate from its last digits and charges a fixed test payment method, so it must never face real cards: off by default, and never on with a live key.
   */
  acpTestVault?: boolean;
  /** The secret order-status links are signed with (ARCHWAY_CUSTOMER_SECRET, at least 32 characters). An agent order's permalink is such a link; without it the permalink is the shop's address. */
  statusLinkSecret?: string;
  fraudDevice?: (orgId: string) => readonly ("signifyd" | "nofraud")[];
};

export async function fastlaneDomainsFor(db: Db, orgId: string, deps: Pick<CheckoutDeps, "braintreeFastlaneEnabled" | "braintreeFastlaneDomains">): Promise<string[] | undefined> {
  if (!deps.braintreeFastlaneEnabled) return;
  if (deps.braintreeFastlaneDomains) return deps.braintreeFastlaneDomains;
  const rows = await withOrg(orgId, () => db.select({ host: shopDomains.host }).from(shopDomains)
    .where(and(eq(shopDomains.orgId, orgId), eq(shopDomains.verified, true))).orderBy(shopDomains.host));
  const roots = new Set(rows.map(({ host }) => fastlaneRoot(host)).filter(root => root !== undefined));
  return roots.size ? [...roots] : undefined;
}

export type CheckoutUi = "elements" | "hosted";

const trimSlash = (url: string) => url.replace(/\/+$/, "");

export { assertStripeKeyAllowed };

/**
 * Whether payments for this shop are live. Live if the shop's own Stripe key is a live key or the deps built for it say so: a deployment key in test mode
 * does not make a shop with its own live key a test shop (the gate for test fixtures, such as pm_* tokens and the stand-in vault, reads this).
 */
export const livemodeFor = (checkout: Pick<CheckoutDeps, "stripeLivemode">, orgId: string): boolean => checkout.stripeLivemode === true || paymentsFor(orgId).livemode;

export function checkoutDepsFromEnv(env: NodeJS.ProcessEnv, settings = settingsFromEnv(env)): CheckoutDeps {
  assertStripeKeyAllowed(settings.stripe.secretKey, env);
  assertStorefrontConfigured(env);
  return checkoutDepsFor(env, settings, paymentsFromSettings(settings, env));
}

export function threeDSecureSecret(env: NodeJS.ProcessEnv, statusLinkSecret?: string) {
  return [env.ARCHWAY_3DS_GRANT_SECRET, statusLinkSecret].find(key => key && key.length >= 32);
}

export function checkoutDepsFor(env: NodeJS.ProcessEnv, settings: ReturnType<typeof settingsFromEnv>, payments: ReturnType<typeof paymentsFromSettings>): CheckoutDeps {
  const experimental = areExperimentalAdaptersEnabled(env);
  const { urls, checkout } = settings;
  const publicUrl = trimSlash(urls.publicUrl ?? "http://127.0.0.1:4318");
  const storefrontUrl = trimSlash(urls.storefrontUrl ?? "http://127.0.0.1:3000");
  const tax = payments.tax && (!isExperimentalProvider(payments.tax.id) || experimental) ? payments.tax : undefined;
  const taxFor = payments.taxFor
    ? (id: Parameters<NonNullable<typeof payments.taxFor>>[0]) => (isExperimentalProvider(id) && !experimental ? undefined : payments.taxFor!(id))
    : undefined;
  return {
    fakeStripeOrigin: payments.stripeAccount ? undefined : fakeStripeOrigin(env),
    stripe: payments.stripe,
    registry: payments.registry,
    scheduledRegistry: payments.braintreeLive === undefined && (!experimental || (!payments.nmi && !payments.authorizenet)) && !payments.hasPayPalAccounts ? undefined : payments.scheduledRegistry?.bind(payments),
    hostedCardPrimary: experimental && (settings.payments.primary === "nmi" || settings.payments.primary === "authorizenet") ? settings.payments.primary : undefined,
    hostedCard: experimental && settings.payments.primary === "nmi" && payments.nmi
      ? { provider: "nmi", live: payments.nmi.live, tokenizationKey: payments.nmi.tokenizationKey }
      : experimental && settings.payments.primary === "authorizenet" && payments.authorizenet
        ? { provider: "authorizenet", live: payments.authorizenet.live, apiLoginId: payments.authorizenet.apiLoginId, clientKey: payments.authorizenet.clientKey }
        : undefined,
    paypalPrimary: settings.payments.primary === "paypal",
    paypal: payments.paypal,
    paypalWallets: checkout.expressButtonsEnabled === false ? ["paypal"] : checkout.expressWallets,
    braintreePrimary: settings.payments.primary === "braintree",
    braintreeLive: payments.braintreeLive,
    braintreeThreeDSecure: settings.braintree.threeDSecure ?? "off",
    challengeOrigin: env.ARCHWAY_3DS_CHALLENGE_ORIGIN,
    threeDSecureSecret: threeDSecureSecret(env, settings.customer.secret),
    braintreeFastlaneEnabled: settings.braintree.fastlaneEnabled ?? false,
    braintreeFastlaneDomains: settings.braintree.fastlaneDomains?.slice(),
    tax,
    taxFor,
    webhookSecret: () => payments.webhookSecret,
    adyen: () => (experimental ? payments.adyen : undefined),
    adyenGateway: experimental ? payments.adyenGateway : undefined,
    adyenPrimary: (experimental && settings.payments.primary === "adyen") || undefined,
    publicUrl,
    tag: environmentTag(env, publicUrl),
    storefrontUrl,
    cartUrl: (urls.cartUrl && cartUrlOn(urls.cartUrl, storefrontUrl)) || `${storefrontUrl}/cart`,
    checkoutOrigin: checkoutOrigin(urls),
    checkoutUi: checkout.ui === "hosted" ? "hosted" : "elements",
    stripePublishableKey: payments.publishableKey,
    stripeAccount: payments.stripeAccount,
    stripeLiveAllowed: () => isLivePaymentsAllowed("stripe", env),
    stripeLivemode: payments.livemode,
    allowEnvironmentMigration: env.ARCHWAY_ALLOW_ENVIRONMENT_MIGRATION === "1",
    acpTestVault: env.ARCHWAY_ACP_TEST_VAULT === "1" && !payments.livemode,
    statusLinkSecret: (settings.customer.secret ?? "").length >= 32 ? settings.customer.secret : undefined,
    assumeConsent: assumeConsentFromEnv(env, {}, settings),
    consentMode: settings.privacy.defaultConsentMode === "opt_out" ? "opt_out" : "opt_in",
    settlementCurrency: settings.stripe.settlementCurrency?.trim().toUpperCase() || undefined,
    paymentMethodConfiguration: !payments.stripeAccount && isPaymentMethodConfiguration(settings.stripe.paymentMethodConfiguration) ? settings.stripe.paymentMethodConfiguration : undefined,
    shippingCountries: configuredShippingCountries(checkout.shippingCountries),
    addressAutocomplete: checkout.addressAutocomplete === "true",
  };
}
