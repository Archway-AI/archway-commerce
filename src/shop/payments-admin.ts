// GET /admin/v1/orgs/:orgId/payments: what Settings > Payments shows, in Shopify's terms: the provider's status, the methods checkout offers and the capture
// setting. Read only. The provider's keys, mode switch, webhook secret, payout currency, routing and checkout page are Archway Commerce > Payment provider
// credentials (GET /settings-pages/payment-provider): this answer never carries one, only whether the provider is connected and usable. A shop whose
// primary provider is unset or Stripe gets exactly the Stripe answer it always had.
import { and, desc, eq, sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { paymentAccounts as accounts, shops } from "../db/schema.ts";
import { connectDomainStatus } from "../payments/connect-domains.ts";
import { paypalConnectEnabled, paypalPartnerConfig } from "../payments/paypal-connect-config.ts";
import { connectEnabled, connectPublishableKey } from "../payments/stripe-connect-config.ts";
import { isolatedOrigin } from "../checkout/braintree-3ds.ts";
import { checkoutDepsFor } from "../checkout/config.ts";
import { checkoutOrigin } from "../checkout/origin.ts";
import { environmentTag } from "../checkout/environment.ts";
import { checkoutPaymentReadiness, paymentRoutesSql, paymentRulesSql, type CheckoutRuleTarget } from "../checkout/payment-readiness.ts";
import type { CheckoutCandidate } from "../checkout/routing.ts";
import type { Hono } from "hono";
import type { AdminKit } from "../admin/kit.ts";
import { areExperimentalAdaptersEnabled, experimentalAdapterMessage, isExperimentalProvider } from "../payments/experimental.ts";
import { isLivePaymentsAllowed } from "../payments/port.ts";
import type { PaymentProviderId } from "../payments/port.ts";
import { isLiveStripeKey, paymentsFromSettings } from "./payments.ts";
import { CAPTURE_METHODS, isAdyenLivePrefix, isAuthorizeNetSignatureKey, isStripePublishableKey, loadShopSettings, paypalBindings } from "./settings.ts";
import type { ShopSettings } from "./settings.ts";

const set = (value: string | undefined) => Boolean(value?.trim());

/** One provider's readiness from the shop's settings: presence and mode only, never a credential or an account identifier. */
type ConsoleProvider = PaymentProviderId | "zonos" | "signifyd" | "nofraud";
export type ProviderReadiness = { configured: boolean; live: boolean; livePaymentsAllowed: boolean; usable: boolean; problems: string[] };

/** The provider new checkouts use: payments.primary when it names one, else Stripe. */
export const primaryProvider = (s: ShopSettings): PaymentProviderId => s.payments.primary ?? "stripe";

/** Whether Braintree's PayPal and Venmo wallet is chosen, beside the primary provider's cards or as part of a Braintree primary. */
export const braintreeWallet = (s: ShopSettings) => s.payments.walletProvider === "braintree" || primaryProvider(s) === "braintree";

/** Each provider's readiness. A provider with no credentials at all is simply not configured; a partial or mixed-mode one names its problem. */
export function providerReadiness(s: ShopSettings, env: NodeJS.ProcessEnv): Record<ConsoleProvider, ProviderReadiness> {
  const of = (provider: ConsoleProvider, configured: boolean, live: boolean, problems: string[]): ProviderReadiness => {
    const livePaymentsAllowed = isLivePaymentsAllowed(provider, env);
    if (configured && live && !livePaymentsAllowed) problems.push("Live payments are off for this deployment.");
    if (isExperimentalProvider(provider) && !areExperimentalAdaptersEnabled(env)) {
      if (configured) problems.push(experimentalAdapterMessage(provider));
      return { configured, live, livePaymentsAllowed, usable: false, problems };
    }
    return { configured, live, livePaymentsAllowed, usable: configured && problems.length === 0, problems };
  };
  const credentials = (id: "paypal" | "nmi" | "authorizenet" | "zonos" | "signifyd" | "nofraud", keys: (string | undefined)[]) => {
    const { environment } = s[id];
    const problems: string[] = [];
    const mode = environment === "production" || environment === "sandbox";
    if (!mode && keys.some(set)) problems.push("Choose sandbox or production.");
    if (id === "signifyd" && /[\r\n:]/.test(s.signifyd.apiKey ?? "")) problems.push("Enter a valid Signifyd team key.");
    if (id === "nofraud" && /[\r\n/]/.test(s.nofraud.apiKey ?? "")) problems.push("Enter a valid NoFraud API key.");
    if (id === "authorizenet" && s.authorizenet.signatureKey && !isAuthorizeNetSignatureKey(s.authorizenet.signatureKey)) {
      problems.push("Enter a 128-character hexadecimal signature key.");
    }
    return of(id, mode && keys.every(set), environment === "production", problems);
  };
  const b = s.braintree;
  const braintreeProblems: string[] = [];
  if ([b.merchantId, b.merchantAccountId, b.publicKey, b.privateKey].some(set) && !["sandbox", "production"].includes(b.environment ?? "")) braintreeProblems.push("Choose sandbox or production.");
  const a = s.adyen;
  const adyenProblems: string[] = [];
  const adyenLive = a.environment === "live";
  if ([a.merchantAccount, a.clientKey, a.apiKey, a.hmacKey].some(set) && !set(a.environment)) adyenProblems.push("Choose test or live.");
  // Never mix modes in one route: a client key of the other environment, or a live account without its endpoint prefix, is refused.
  if (set(a.clientKey) && set(a.environment) && !a.clientKey!.startsWith(adyenLive ? "live_" : "test_")) adyenProblems.push("The client key is for the other environment.");
  if (adyenLive && !isAdyenLivePrefix(a.livePrefix ?? "")) adyenProblems.push("A live account needs its live endpoint prefix.");
  return {
    zonos: credentials("zonos", [s.zonos.accountNumber, s.zonos.apiToken]),
    signifyd: credentials("signifyd", [s.signifyd.apiKey]),
    nofraud: credentials("nofraud", [s.nofraud.apiKey]),
    nmi: credentials("nmi", [s.nmi.securityKey, s.nmi.tokenizationKey, s.nmi.webhookSigningKey]),
    paypal: credentials("paypal", [s.paypal.clientId, s.paypal.clientSecret, s.paypal.merchantId, s.paypal.webhookId]),
    authorizenet: credentials("authorizenet", [s.authorizenet.apiLoginId, s.authorizenet.clientKey, s.authorizenet.transactionKey, s.authorizenet.signatureKey]),
    stripe: of("stripe", set(s.stripe.secretKey), isLiveStripeKey(s.stripe.secretKey?.trim()), []),
    braintree: of("braintree", [b.merchantId, b.merchantAccountId, b.publicKey, b.privateKey, b.environment].every(set), b.environment === "production", braintreeProblems),
    adyen: of("adyen", [a.merchantAccount, a.clientKey, a.apiKey, a.hmacKey, a.environment].every(set), adyenLive, adyenProblems),
  };
}

export const PAYMENT_NAMES: Record<PaymentProviderId, string> = { stripe: "Stripe", braintree: "Braintree", adyen: "Adyen", nmi: "NMI", authorizenet: "Authorize.Net", paypal: "Direct PayPal" };
type TaxReadiness = {
  provider: string;
  configured: boolean;
  mode: "test" | "live" | null;
  liveAllowed: boolean;
  usable: boolean;
  problems: string[];
};

/** Readiness for a saved tax engine, independent of whether it is currently selected. */
export function taxReadiness(s: ShopSettings, env: NodeJS.ProcessEnv, provider = s.tax.provider ?? s.commerce.taxMode ?? "none"): TaxReadiness {
  const liveAllowed = env.ARCHWAY_ALLOW_LIVE_PAYMENTS === "1";
  if (provider === "stripe_tax") {
    const stripe = providerReadiness(s, env).stripe;
    return {
      provider, configured: stripe.configured, mode: stripe.configured ? (stripe.live ? "live" : "test") : null,
      liveAllowed: stripe.livePaymentsAllowed, usable: stripe.usable,
      problems: stripe.configured ? stripe.problems : ["Save your Stripe secret key first."],
    };
  }
  if (provider === "none") return { provider, configured: false, mode: null, liveAllowed, usable: false, problems: [] };
  if (provider !== "avalara" && provider !== "anrok") {
    // Both are settings choices, but neither has a checkout adapter in shop/payments.ts.
    return { provider, configured: false, mode: null, liveAllowed, usable: false, problems: ["This tax engine is unavailable at checkout."] };
  }
  if (!areExperimentalAdaptersEnabled(env)) {
    return { provider, configured: false, mode: null, liveAllowed, usable: false, problems: [experimentalAdapterMessage(provider)] };
  }

  const { environment } = s[provider];
  const mode = environment === "production" ? "live" : environment === "sandbox" ? "test" : null;
  const problems: string[] = [];
  if (!mode) problems.push("Choose sandbox or production.");
  if (provider === "avalara") {
    const { accountId, companyCode, licenseKey } = s.avalara;
    if (!set(accountId) || accountId?.includes(":")) problems.push("Enter a valid account ID.");
    if (!set(companyCode)) problems.push("Enter a company code.");
    if (!set(licenseKey)) problems.push("Save a license key.");
  } else if (!set(s.anrok.apiKey)) problems.push("Save an API key.");
  const configured = problems.length === 0;
  if (mode === "live" && !liveAllowed) problems.push("Live payments are off for this deployment.");
  return { provider, configured, mode, liveAllowed, usable: problems.length === 0, problems };
}

const GIFT_CARDS = { id: "gift_cards", name: "Gift cards", enabled: true, detail: "Always available at checkout." };
const GIFT_CARDS_STRIPE_REQUIRED = { id: "gift_cards", name: "Gift cards", enabled: false, detail: "Checkout gift cards require Stripe as the primary provider." };
const MANUAL = { id: "manual", name: "Manual payments", enabled: true, detail: "Staff can mark a draft order as paid." };
const walletMethods = (paypalEnabled: boolean, venmoEnabled = paypalEnabled) => [
  { id: "paypal", name: "PayPal", enabled: paypalEnabled, detail: "Through Braintree." },
  { id: "venmo", name: "Venmo", enabled: venmoEnabled, detail: "Through Braintree, for eligible US shoppers." },
];

async function connectSummary(db: Db, orgId: string, env: NodeJS.ProcessEnv, byok: boolean) {
  const testEnabled = connectEnabled(false, env);
  const liveEnabled = connectEnabled(true, env);
  const [row] = await db.select({ account: accounts }).from(accounts).innerJoin(shops, eq(shops.orgId, accounts.orgId))
    .where(and(eq(accounts.orgId, orgId), eq(accounts.paymentProvider, "stripe")))
    .orderBy(desc(sql`${accounts.id} is not distinct from ${shops.defaultPaymentAccountId}`),
      desc(sql`${accounts.retiredAt} is null`), desc(accounts.live), desc(accounts.createdAt)).limit(1);
  const account = row?.account;
  const standard = account?.authMode === "connect_standard";
  const disconnected = standard && Boolean(account.retiredAt);
  const live = account?.live ?? !testEnabled;
  const banner = !standard ? null : disconnected ? "Stripe is disconnected. Reconnect to process pending payments, refunds and disputes."
    : !account.chargesEnabled ? "Stripe has disabled charges. Review your account in the Stripe Dashboard."
    : !account.accepting || !(live ? liveEnabled : testEnabled) ? "Stripe payments are suspended. Check the connection before accepting payments." : null;
  return {
    enabled: testEnabled || liveEnabled, testEnabled, liveEnabled, live,
    authMode: account?.authMode ?? (byok ? "byok" as const : null),
    chargesEnabled: account?.chargesEnabled ?? false, payoutsEnabled: account?.payoutsEnabled ?? false,
    detailsSubmitted: account?.detailsSubmitted ?? false,
    capabilitiesSyncedAt: account?.capabilitiesSyncedAt?.toISOString() ?? null,
    lastDisconnectedAt: account?.lastDisconnectedAt?.toISOString() ?? null,
    banner, disconnected, domains: standard && !disconnected ? await connectDomainStatus(db, orgId, account.id) : [],
  };
}

async function paypalSummary(db: Db, orgId: string, env: NodeJS.ProcessEnv, byok: ProviderReadiness) {
  const [row] = await db.select({ account: accounts, primary: shops.defaultPaymentAccountId }).from(accounts)
    .innerJoin(shops, eq(shops.orgId, accounts.orgId))
    .where(and(eq(accounts.orgId, orgId), eq(accounts.paymentProvider, "paypal")))
    .orderBy(desc(sql`${accounts.retiredAt} is null`), desc(sql`${accounts.id} is not distinct from ${shops.defaultPaymentAccountId}`),
      desc(sql`${accounts.id} is not distinct from ${shops.walletPaymentAccountId}`), desc(accounts.live), desc(accounts.updatedAt)).limit(1);
  const account = row?.account;
  const partner = account?.authMode === "oauth_partner";
  const enabled = (mode: boolean) => partner && !account.retiredAt && mode === account.live
    ? !!paypalPartnerConfig(mode, env) : paypalConnectEnabled(mode, env);
  const testEnabled = enabled(false);
  const liveEnabled = enabled(true);
  const live = account?.live ?? (byok.configured ? byok.live : !testEnabled);
  const disconnected = partner && !!account.retiredAt;
  const usable = partner ? !disconnected && account.accepting && account.chargesEnabled === true && (live ? liveEnabled : testEnabled) : byok.usable;
  const banner = !partner ? null : disconnected ? "PayPal is disconnected. Reconnect to accept new payments."
    : !usable ? "PayPal payments are suspended. Check your seller permissions and email confirmation." : null;
  return {
    primary: !!account && account.id === row.primary, testEnabled, liveEnabled, live, usable, disconnected, banner,
    authMode: account?.authMode ?? (byok.configured ? "byok" as const : null),
    chargesEnabled: account?.chargesEnabled ?? false, detailsSubmitted: account?.detailsSubmitted ?? false,
    capabilitiesSyncedAt: account?.capabilitiesSyncedAt?.toISOString() ?? null,
    lastDisconnectedAt: account?.lastDisconnectedAt?.toISOString() ?? null,
  };
}

export type PaymentsRouteState = {
  currency: string;
  shopCountry?: string | null;
  hasAccounts: boolean;
  primaryProvider: string | null;
  routes: readonly CheckoutCandidate[];
  rules?: readonly CheckoutRuleTarget[];
};

type ConnectSummary = Awaited<ReturnType<typeof connectSummary>>;
type PayPalSummary = Awaited<ReturnType<typeof paypalSummary>>;

export async function loadPaymentRouteState(db: Db, orgId: string, fallbackCurrency: string): Promise<PaymentsRouteState> {
  const result = await db.execute<{
    currency: string;
    shopCountry: string | null;
    primaryProvider: string | null;
    hasAccounts: boolean;
    routes: CheckoutCandidate[];
    rules: CheckoutRuleTarget[];
  }>(sql`
    select trim(s.currency) as currency,
      nullif(trim(s.country), '') as "shopCountry",
      s.default_payment_provider as "primaryProvider",
      exists (select 1 from base.cm__payment_accounts where org_id = ${orgId}) as "hasAccounts",
      ${paymentRoutesSql(sql`${orgId}`)} as routes,
      ${paymentRulesSql(sql`${orgId}`)} as rules
    from base.cm__shops s
    where s.org_id = ${orgId}
  `);
  const row = result.rows[0];
  return {
    currency: row?.currency ?? fallbackCurrency,
    shopCountry: row?.shopCountry ? row.shopCountry.toUpperCase() : null,
    hasAccounts: Boolean(row?.hasAccounts),
    primaryProvider: row?.primaryProvider ?? null,
    routes: Array.isArray(row?.routes) ? row.routes : [],
    rules: Array.isArray(row?.rules) ? row.rules : [],
  };
}

/**
 * Pure builder for GET /payments: applies checkout's shared readiness rule (checkout/payment-readiness.ts)
 * so "Accepting payments" matches what checkout accepts, and explains every gap in plain sentences without secrets.
 */
export function buildPaymentsView(input: {
  orgId: string;
  settings: ShopSettings;
  env?: NodeJS.ProcessEnv;
  routeState: PaymentsRouteState;
  connect?: ConnectSummary;
  paypalConnect?: PayPalSummary;
}) {
  const { orgId, settings, env = process.env, routeState, connect, paypalConnect } = input;
  const ready = providerReadiness(settings, env);
  const primary = paypalConnect?.primary ? "paypal" : primaryProvider(settings);
  if (paypalConnect?.authMode === "oauth_partner") {
    ready.paypal = {
      ...ready.paypal,
      configured: !paypalConnect.disconnected,
      live: paypalConnect.live,
      usable: paypalConnect.usable,
      problems: paypalConnect.banner ? [paypalConnect.banner] : [],
    };
  }
  const payments = paymentsFromSettings(settings, env, [], orgId);
  const baseDeps = checkoutDepsFor(env, settings, payments);
  const deps = {
    ...baseDeps,
    ...(primary === "paypal" ? { paypalPrimary: true } : {}),
    paymentsShop: orgId,
  };
  const normalizedShopCountry = routeState.shopCountry?.trim().toUpperCase() || null;
  const isUsUsd = normalizedShopCountry === "US" && routeState.currency.trim().toUpperCase() === "USD";
  const checkout = checkoutPaymentReadiness({
    orgId,
    deps,
    currency: routeState.currency,
    shopCountry: normalizedShopCountry,
    hasAccounts: routeState.hasAccounts,
    primaryProvider: routeState.primaryProvider,
    routes: routeState.routes,
    rules: routeState.rules,
    taxMode: settings.commerce.taxMode,
  });
  const method = settings.payments.captureMethod;
  const capture = {
    method,
    options: CAPTURE_METHODS,
    detail: {
      automatic: "Capture payment at checkout.",
      manual: "Authorize eligible payments at checkout. Capture payment from the order before shipping.",
      manual_on_fulfill: "Authorize eligible payments at checkout and capture the full amount before the first fulfillment.",
    }[method],
  };
  if (primary === "stripe") {
    const standard = connect?.authMode === "connect_standard";
    const connected = standard ? !connect.disconnected : ready.stripe.configured;
    const live = standard ? connect.live : ready.stripe.live;
    const association = settings.checkout.applePayDomainAssociation || (standard && env.STRIPE_CONNECT_APPLE_PAY_DOMAIN_ASSOCIATION);
    const livePaymentsAllowed = ready.stripe.livePaymentsAllowed;
    const usable = connected && (!live || livePaymentsAllowed) && checkout.usable;
    const problems: string[] = [];
    if (connect?.banner && !usable) problems.push(connect.banner);
    if (connected) {
      if (live && !livePaymentsAllowed) problems.push("Live payments are off for this deployment.");
      const hasPublishableKey = standard
        ? isStripePublishableKey(connectPublishableKey(live, env))
        : isStripePublishableKey(settings.stripe.publishableKey);
      if (deps.checkoutUi === "elements" && !hasPublishableKey) {
        problems.push(
          standard
            ? "A Stripe publishable key is required for embedded checkout."
            : "Save your Stripe publishable key for embedded checkout.",
        );
      }
      if (!checkout.routeOk && !connect?.banner) {
        problems.push("This store does not have an active Stripe payment account for checkout.");
      }
      if (!usable && problems.length === 0) {
        problems.push("Stripe is not ready to accept payments at checkout.");
      }
    } else if (!standard && isStripePublishableKey(settings.stripe.publishableKey)) {
      problems.push("Save your Stripe secret key.");
    }
    // A Braintree wallet beside Stripe's cards adds its two methods; without one the answer is the one this route has always given.
    const wallet = settings.payments.walletProvider === "braintree"
      ? walletMethods(ready.braintree.usable, ready.braintree.usable && isUsUsd)
      : [];
    return {
      ...(connect && { connect }), ...(paypalConnect && { paypalConnect }),
      experimentalAdaptersEnabled: areExperimentalAdaptersEnabled(env),
      shopCountry: normalizedShopCountry,
      provider: {
        name: "Stripe",
        connected,
        /** null while no key is set. A live key only works where the deployment allows live payments. */
        mode: connected ? (live ? "live" : "test") : null,
        livePaymentsAllowed,
        usable,
        /** What the merchant must fix, in plain words; never a credential or account number. */
        problems: [...new Set(problems)],
      },
      methods: [
        {
          id: "stripe",
          name: "Cards and wallets through Stripe",
          enabled: connected,
          detail: "Stripe shows the methods your Stripe account turns on.",
        },
        { id: "apple_pay", name: "Apple Pay", enabled: connected && Boolean(association), detail: standard ? "Managed automatically on verified domains through Stripe." : "Needs Apple Pay's domain file in the payment provider settings." },
        { id: "google_pay", name: "Google Pay", enabled: connected, detail: "Shown in Chrome and on Android when your Stripe account turns it on and the checkout domain is registered with Stripe." },
        { id: "link", name: "Link", enabled: connected, detail: "Stripe's saved payment details, shown above the payment form when your Stripe account turns it on." },
        {
          id: "local_methods",
          name: "Local payment methods",
          enabled: connected,
          detail: `Klarna, iDEAL, SEPA Direct Debit, Bancontact, Pix, PayPal and others, where the currency and the shopper's country allow them. Stripe shows the ones ${settings.stripe.paymentMethodConfiguration ? "your chosen Stripe payment method configuration" : "your Stripe account"} turns on.`,
        },
        ...wallet,
        GIFT_CARDS,
        MANUAL,
      ],
      capture,
    };
  }
  const r = ready[primary];
  const usable = r.usable && checkout.usable;
  const problems = [...r.problems];
  const braintreePolicy = settings.braintree.threeDSecure ?? "off";
  const braintreeWalletsEnabled = primary === "braintree" && usable && checkout.braintreeRouteUsable;
  const braintreeCardsEnabled = braintreeWalletsEnabled && !checkout.braintreeCardsBlocked;
  const braintreeGeoProblem = checkout.braintree3dsLinkageProven
    ? "Braintree requires 3D Secure 2 (sca_only or required) for stores outside US and CA. Enable 3D Secure 2 or switch to Stripe."
    : normalizedShopCountry
      ? `Braintree requires a US or CA store and shipping destination while 3DS linkage is unproven (store country is ${normalizedShopCountry}). Switch to Stripe or update your store country.`
      : "Braintree requires a US or CA store and shipping destination while 3DS linkage is unproven (store country is unset or unrecognized). Switch to Stripe or set your store country to US or CA.";
  if (r.configured && r.usable && !usable) {
    const hasBanner = primary === "paypal" && Boolean(paypalConnect?.banner);
    if (checkout.taxBlocked) {
      problems.push(`${PAYMENT_NAMES[primary]} checkout is unavailable while automatic tax is enabled. Switch to Stripe or set tax calculation to none.`);
    }
    if (checkout.braintreeGeoBlocked) {
      problems.push(braintreeGeoProblem);
    }
    if ((!checkout.routeOk || !checkout.configured) && !hasBanner) {
      problems.push(`No active ${PAYMENT_NAMES[primary]} payment account is registered for checkout.`);
    }
    if (problems.length === 0) {
      problems.push(`${PAYMENT_NAMES[primary]} is not ready to accept payments at checkout.`);
    }
  } else if (primary === "braintree" && r.configured && r.usable && usable) {
    if (!checkout.braintreeRouteUsable) {
      problems.push(
        normalizedShopCountry
          ? `Braintree cannot process checkouts for store country ${normalizedShopCountry} while 3DS linkage is unproven; active routing rules fall back to another provider.`
          : "Braintree cannot process checkouts for this store country while 3DS linkage is unproven; active routing rules fall back to another provider.",
      );
    } else if (checkout.braintreeCardsBlocked) {
      const linkageClause = checkout.braintree3dsLinkageProven
        ? "because 3D Secure 2 challenge configuration is incomplete"
        : "without proven 3DS linkage";
      problems.push(
        braintreePolicy === "required"
          ? `Braintree card payments are blocked while 3D Secure 2 is set to required ${linkageClause}. Eligible Braintree wallets remain available, or switch to Stripe for 3DS cards.`
          : `Braintree card payments are blocked for this store's currency and 3D Secure 2 configuration (${linkageClause}). Eligible Braintree wallets remain available, or switch to Stripe for SCA cards.`,
      );
    }
  }
  const origin = checkoutOrigin(settings.urls);
  const valid = primary === "braintree" && isolatedOrigin({
    challengeOrigin: env.ARCHWAY_3DS_CHALLENGE_ORIGIN, checkoutOrigin: origin, tag: environmentTag(env, origin),
  }, r.live);
  const braintreeCardDetail = checkout.braintreeGeoBlocked || (primary === "braintree" && usable && !checkout.braintreeRouteUsable)
    ? `Cards are unavailable for this store country without proven 3DS linkage. 3D Secure 2 policy is ${braintreePolicy}. ARCHWAY_3DS_CHALLENGE_ORIGIN is ${valid ? "valid" : "missing or invalid"}. Braintree 3D Secure 2 is unavailable in this release; use Stripe for non-US/CA stores and SCA cards.`
    : checkout.braintreeCardsBlocked
      ? `${braintreeWalletsEnabled ? "Cards are blocked at checkout because" : "Cards would be blocked at checkout because"} 3D Secure 2 policy is ${braintreePolicy} without proven 3DS linkage${braintreeWalletsEnabled ? " (eligible wallets remain available)" : ""}. ARCHWAY_3DS_CHALLENGE_ORIGIN is ${valid ? "valid" : "missing or invalid"}. Braintree 3D Secure 2 is unavailable in this release; use Stripe for required 3DS or SCA cards.`
      : `3D Secure 2 policy is ${braintreePolicy}. ARCHWAY_3DS_CHALLENGE_ORIGIN is ${valid ? "valid" : "missing or invalid"}. Braintree 3D Secure 2 is unavailable in this release; use Stripe for European/UK SCA cards.`;
  const fallbackMethods =
    primary === "braintree" && usable && !checkout.braintreeRouteUsable
      ? checkout.followableFallbackProviders.map((fb) =>
          fb === "stripe"
            ? {
                id: "stripe_fallback",
                name: "Cards and wallets through Stripe (routing fallback)",
                enabled: true,
                detail:
                  "Active routing rules fall back to Stripe because Braintree cannot process this store country without proven 3DS linkage.",
              }
            : {
                id: `${fb}_fallback`,
                name: `${PAYMENT_NAMES[fb]} (routing fallback)`,
                enabled: true,
                detail: `Active routing rules fall back to ${PAYMENT_NAMES[fb]} because Braintree cannot process this store country without proven 3DS linkage.`,
              },
        )
      : [];
  const methods = primary === "paypal"
    ? [{ id: "paypal", name: "PayPal, Venmo and Pay in 4", enabled: usable, detail: "PayPal shows eligible options for each buyer and order." }]
    : primary === "braintree"
    ? [{ id: "braintree", name: "Cards through Braintree", enabled: braintreeCardsEnabled, detail: braintreeCardDetail }, ...walletMethods(braintreeWalletsEnabled, braintreeWalletsEnabled && isUsUsd), ...fallbackMethods]
    : primary !== "adyen" ? [{ id: primary, name: "Cards through " + PAYMENT_NAMES[primary], enabled: usable, detail: "Cards requiring 3D Secure are unavailable." }]
    : [{ id: "adyen", name: "Cards and local methods through Adyen", enabled: usable, detail: "Adyen shows the methods your Adyen account turns on for each market." }];
  return {
    ...(connect && { connect }), ...(paypalConnect && { paypalConnect }),
    experimentalAdaptersEnabled: areExperimentalAdaptersEnabled(env),
    shopCountry: normalizedShopCountry,
    provider: {
      id: primary,
      name: PAYMENT_NAMES[primary],
      connected: r.configured,
      mode: r.configured ? (r.live ? "live" : "test") : null,
      livePaymentsAllowed: r.livePaymentsAllowed,
      usable,
      /** What the merchant must fix, in plain words; never a credential or account number. */
      problems: [...new Set(problems)],
    },
    methods: [...methods, GIFT_CARDS_STRIPE_REQUIRED, MANUAL],
    capture,
  };
}

export async function readPayments(db: Parameters<Parameters<AdminKit["read"]>[0]>[0], orgId: string, env: NodeJS.ProcessEnv = process.env) {
  const settings = await loadShopSettings(db, orgId);
  const ready = providerReadiness(settings, env);
  const [routeState, paypalConnect, connect] = await Promise.all([
    loadPaymentRouteState(db, orgId, settings.commerce.currency ?? "USD"),
    env.ARCHWAY_PAYPAL_PARTNER_ENABLED === "1" || paypalBindings(settings).some(row => row.authMode === "oauth_partner")
      ? paypalSummary(db, orgId, env, ready.paypal) : Promise.resolve(undefined),
    env.ARCHWAY_STRIPE_CONNECT_ENABLED === "1" ? connectSummary(db, orgId, env, ready.stripe.configured) : Promise.resolve(undefined),
  ]);
  return buildPaymentsView({ orgId, settings, env, routeState, connect, paypalConnect });
}

export function registerPaymentsRoutes(app: Hono, kit: AdminKit): void {
  app.get(`${kit.org}/payments`, kit.read((db, orgId) => readPayments(db, orgId, kit.connectEnv)));
}
