import { connectConfig, connectEnabled } from "../payments/stripe-connect-config.ts";
import { StripeGatewayAdapter } from "../payments/stripe-adapter.ts";
import { paypalProviderFactory } from "../payments/gateway-wire.ts";
import { PayPalClient } from "../payments/paypal-client.ts";
import { createPayPalGateway } from "../payments/paypal-adapter.ts";
import { paypalBindings, stripeBindings } from "./settings.ts";
import { nmiGateway } from "../payments/nmi-adapter.ts";
import { authorizeNetGateway } from "../payments/authorizenet-adapter.ts";
import { braintreeGateway } from "../payments/braintree-adapter.ts";
import type { BraintreeCredentials } from "../payments/braintree-sdk.ts";
import { and, eq } from "drizzle-orm";
import { paymentAccounts as accounts, paymentMerchantAccounts as merchants } from "../db/schema.ts";
import type { Db } from "../db/client.ts";
import { areExperimentalAdaptersEnabled, isExperimentalProvider } from "../payments/experimental.ts";
import { isLivePaymentsAllowed, type Route, type PaymentGatewayPort } from "../payments/port.ts";
import { adyenGateway, type AdyenGatewayOptions } from "../payments/adyen-adapter.ts";
import { fakeStripeOrigin } from "../checkout/fake-stripe-lock.ts";
import { stripePort, stripeTrialTestPort } from "../checkout/stripe.ts";
import type { StripePort } from "../checkout/stripe.ts";
import { stripeFinance } from "../finance/port.ts";
import type { FinancePort } from "../finance/port.ts";
import { anrokTaxProvider } from "../tax/anrok-adapter.ts";
import { avalaraTaxProvider } from "../tax/avalara-adapter.ts";
import { noneTaxProvider, stripeTaxProvider, type TaxProviderId, type TaxProviderPort } from "../tax/port.ts";
import { stripeTaxRegistrations } from "../tax/registrations.ts";
import type { TaxRegistrationPort } from "../tax/registrations.ts";
import { stripeTaxStatus } from "../tax/status.ts";
import type { TaxStatusPort } from "../tax/status.ts";
import { isAuthorizeNetSignatureKey, isAdyenLivePrefix, isStripePublishableKey, settingsOwner, shopSettings, stripeSettingsFromEnv } from "./settings.ts";
import type { ShopSettings } from "./settings.ts";

/** Index pre-bound gateways by merchant child. Never infer an account from the current Stripe key. */
export function paymentGatewayRegistry(
  orgId: string, gateways: readonly PaymentGatewayPort[], env: NodeJS.ProcessEnv = process.env,
): ReadonlyMap<string, PaymentGatewayPort> {
  const registry = new Map<string, PaymentGatewayPort>();
  for (const gateway of gateways) {
    const route = gateway.route;
    if (route.orgId !== orgId) throw new Error("Gateway belongs to a different shop");
    if (route.live && !isLivePaymentsAllowed(route.paymentProvider, env)) throw new Error("Live payments disabled");
    if (registry.has(route.merchantAccountId)) throw new Error("Duplicate merchant account");
    registry.set(route.merchantAccountId, gateway);
  }
  return registry;
}

/** An Adyen account a shop's settings fully describe, in one mode. Server and signing keys never leave the server. */
export type AdyenShopConfig = Readonly<{
  merchantAccount: string; clientKey: string; apiKey: string; hmacKey: string; live: boolean; livePrefix?: string;
}>;

/**
 * The shop's Adyen account when every setting is there and consistent: a client key of the account's own environment, a live account only with a
 * valid live endpoint prefix and only where live payments are allowed. Anything partial or mixed is no account at all (undefined).
 */
export function adyenConfig(settings: ShopSettings, env: NodeJS.ProcessEnv = process.env): AdyenShopConfig | undefined {
  if (!areExperimentalAdaptersEnabled(env)) return undefined;
  const { merchantAccount, clientKey, apiKey, hmacKey, environment, livePrefix } = settings.adyen;
  if (!merchantAccount || !clientKey || !apiKey || !hmacKey || (environment !== "test" && environment !== "live")) return undefined;
  const live = environment === "live";
  if (!clientKey.startsWith(live ? "live_" : "test_")) return undefined;
  if (live && (!livePrefix || !isAdyenLivePrefix(livePrefix) || !isLivePaymentsAllowed("adyen", env))) return undefined;
  return Object.freeze({ merchantAccount, clientKey, apiKey, hmacKey, live, ...(live ? { livePrefix } : {}) });
}

function accountMode(provider: "nmi" | "authorizenet", settings: ShopSettings, env: NodeJS.ProcessEnv) {
  if (!areExperimentalAdaptersEnabled(env)) return;
  const { environment } = settings[provider];
  if (environment !== "sandbox" && environment !== "production") return;
  const live = environment === "production";
  if (live && !isLivePaymentsAllowed(provider, env)) return;
  return { environment, live, currency: settings.commerce.currency ?? "USD" } as const;
}

export function nmiConfig(settings: ShopSettings, env: NodeJS.ProcessEnv = process.env) {
  const { securityKey, tokenizationKey, webhookSigningKey } = settings.nmi;
  const mode = accountMode("nmi", settings, env);
  if (!mode || !securityKey?.trim() || !tokenizationKey?.trim() || !webhookSigningKey?.trim()) return;
  return Object.freeze({ ...mode, securityKey, tokenizationKey, webhookSigningKey });
}

export function authorizeNetConfig(settings: ShopSettings, env: NodeJS.ProcessEnv = process.env) {
  const { apiLoginId, transactionKey, clientKey, signatureKey } = settings.authorizenet;
  const mode = accountMode("authorizenet", settings, env);
  if (!mode || !apiLoginId?.trim() || !transactionKey?.trim() || !clientKey?.trim() || !isAuthorizeNetSignatureKey(signatureKey)) return;
  return Object.freeze({ ...mode, apiLoginId, transactionKey, clientKey, signatureKey });
}

export type Payments = Readonly<{
  registry(orgId: string, binding?: { db: Db; route: Route; currency?: string }): ReadonlyMap<string, PaymentGatewayPort>;
  hasPayPalAccounts?: boolean;
  paypal?: { accountId: string; clientId: string; live: boolean; merchantId?: string };
  braintreeLive?: boolean;
  nmi?: ReturnType<typeof nmiConfig>;
  authorizenet?: ReturnType<typeof authorizeNetConfig>;
  scheduledRegistry?(db: Db, orgId: string): Promise<ReadonlyMap<string, PaymentGatewayPort>>;
  /** The shop's Adyen account, when its settings describe one (adyenConfig). */
  adyen?: AdyenShopConfig;
  /** An Adyen gateway for a route the caller resolved from cm__payment_accounts; its mode must be the account's. Undefined without an account. */
  adyenGateway?: (db: Db, route: Route, opts?: AdyenGatewayOptions) => PaymentGatewayPort;
  /** The client for this shop's Stripe account; undefined when the shop has no key (checkout and refunds then answer 503). */
  stripe?: StripePort;
  /** Reads Stripe Tax's settings; undefined when there is no key. */
  taxStatus?: TaxStatusPort;
  tax?: TaxProviderPort;
  /** Historical sales keep their own tax engine even when new quotes switch providers. */
  taxFor?(id: TaxProviderId): TaxProviderPort | undefined;
  /** Reads the account's balance, payouts and balance transactions for the Finance pages; undefined when there is no key. */
  finance?: FinancePort;
  /** Manages Stripe Tax registrations and head-office origin address; undefined when there is no key. */
  taxRegistrations?: TaxRegistrationPort;
  /** The key Stripe.js starts with. Safe to put in a page. */
  publishableKey?: string;
  stripeAccount?: string;
  /** The signing secret of this shop's Stripe webhook endpoint. */
  webhookSecret?: string;
  /** True when the key is a live secret or restricted key. No key, or a test key, is test mode. */
  livemode: boolean;
  /** Where Stripe's dashboard shows this shop's objects. */
  dashboardBase: string;
}>;

export const isLiveStripeKey = (key?: string) => /^[sr]k_live_/.test(key ?? "");

export function assertStripeKeyAllowed(key: string | undefined, env: NodeJS.ProcessEnv): void {
  if (isLiveStripeKey(key) && !isLivePaymentsAllowed("stripe", env)) {
    throw new Error("This shop has a live Stripe key. Use a test key or explicitly enable live payments with ARCHWAY_ALLOW_LIVE_PAYMENTS=1 (legacy ARCHWAY_ALLOW_LIVE_STRIPE=1 only applies when unset).");
  }
}

// Bound the client pool so rotated credentials can leave memory.
type Clients = { stripe: StripePort; taxStatus: TaxStatusPort; taxRegistrations: TaxRegistrationPort; finance: FinancePort };
const clients = new Map<string, Clients>();

export function braintreeCredentials(settings: ShopSettings): BraintreeCredentials | undefined {
  const { merchantId, merchantAccountId, publicKey, privateKey, environment, venmoProfileId } = settings.braintree;
  return merchantId && merchantAccountId && publicKey && privateKey &&
    (environment === "sandbox" || environment === "production")
    ? { merchantId, merchantAccountId, publicKey, privateKey, environment, ...(venmoProfileId && { venmoProfileId }) } : undefined;
}

/** The payments a set of settings describes. `paymentsFor` is this applied to a shop's settings; deps built at startup use it directly. */
export function paymentsFromSettings(settings: ShopSettings, env: NodeJS.ProcessEnv = process.env, gateways: readonly PaymentGatewayPort[] = [], orgId?: string, byokOnly = false): Payments {
  const owner = settingsOwner(settings);
  if (owner && orgId && owner !== orgId) throw new Error("Payment settings belong to a different shop");
  const configured = braintreeCredentials(settings);
  const credentials = configured?.environment === "production" && !isLivePaymentsAllowed("braintree", env) ? undefined : configured;
  const sellers = paypalBindings(settings);
  const providerFactory = paypalProviderFactory(settings.paypal, sellers, env, byokOnly);
  const sdk = providerFactory.sdk;
  const routes = stripeBindings(settings);
  const binding = !byokOnly && routes.find(row => row.selected);
  const connect = binding && binding.authMode === "connect_standard" ? binding : undefined;
  const stripeAccount = connect?.merchantRef;
  const origin = connect ? undefined : fakeStripeOrigin(env, settings.stripe);
  const byok = origin ? stripeSettingsFromEnv(env) : settings.stripe;
  const config = connect && connectEnabled(connect.live, env) && /^acct_[A-Za-z0-9]+$/.test(connect.merchantRef)
    ? connectConfig(connect.live, env) : undefined;
  const { secretKey, publishableKey } = connect ? config ?? {} : byok;
  const webhookSecret = connect ? undefined : byok.webhookSecret;
  let client: Clients | undefined;
  const livemode = connect?.live ?? isLiveStripeKey(secretKey);
  const allowed = !livemode || isLivePaymentsAllowed("stripe", env);
  if (allowed && secretKey) {
    const cacheKey = JSON.stringify([origin, secretKey, stripeAccount]);
    client = clients.get(cacheKey);
    if (!client) {
      const url = origin && new URL(origin);
      const overrides = url ? {
        host: url.hostname.replace(/^\[|\]$/g, ""),
        protocol: url.protocol === "https:" ? "https" as const : "http" as const,
        port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
      } : { stripeAccount };
      client = {
        stripe: stripePort(secretKey, overrides),
        taxStatus: stripeTaxStatus(secretKey, overrides),
        taxRegistrations: stripeTaxRegistrations(secretKey, overrides),
        finance: stripeFinance(secretKey, overrides),
      };
      clients.set(cacheKey, client);
      if (clients.size > 128) clients.delete(clients.keys().next().value!);
    }
  }
  function forRoute(route: Route) {
    const row = routes.find(r => r.accountId === route.accountId && r.merchantAccountId === route.merchantAccountId && r.live === route.live);
    if (!row || route.orgId !== owner || route.paymentProvider !== "stripe") throw new Error("Invalid Stripe binding");
    if (row === binding && client) return client.stripe;
    if (row.authMode === "connect_standard") return connectStripePort(row.live, row.merchantRef, env);
    if (!byok.secretKey || row.live !== isLiveStripeKey(byok.secretKey)) throw new Error("Historical Stripe key unavailable");
    assertStripeKeyAllowed(byok.secretKey, env);
    const historical = paymentsFromSettings(settings, env, [], owner, true).stripe;
    if (!historical) throw new Error("Historical Stripe key unavailable");
    return historical;
  }
  const scoped = client && routes.some(row => row.authMode === "connect_standard") && !byokOnly
    ? { ...client.stripe, forRoute } : client?.stripe;
  const experimental = areExperimentalAdaptersEnabled(env);
  const adyen = adyenConfig(settings, env);
  const nmi = nmiConfig(settings, env);
  const authorizenet = authorizeNetConfig(settings, env);
  const stripeTax = client && stripeTaxProvider(client.stripe, client.taxStatus, client.taxRegistrations);
  const adapter = (id: string): TaxProviderPort | undefined => {
    if (id === "none") return noneTaxProvider;
    if (id === "stripe_tax") return stripeTax;
    if (id !== "avalara" && id !== "anrok") return undefined;
    if (!experimental) return undefined;
    const { environment } = settings[id];
    if (environment !== "sandbox" && environment !== "production") return undefined;
    if (environment === "production" && env.ARCHWAY_ALLOW_LIVE_PAYMENTS !== "1") return undefined;
    if (id === "avalara") {
      const { accountId, companyCode, licenseKey } = settings.avalara;
      return accountId?.trim() && companyCode?.trim() && licenseKey?.trim()
        ? avalaraTaxProvider({ accountId, companyCode, licenseKey, environment }, { env }) : undefined;
    }
    const { apiKey } = settings.anrok;
    return apiKey?.trim() ? anrokTaxProvider({ apiKey, environment }, { env }) : undefined;
  };
  const taxFor = (id: string): TaxProviderPort | undefined => {
    const port = adapter(id);
    return port && { ...port, orgId: owner ?? orgId ?? null };
  };
  const selected = settings.tax.provider ?? "stripe_tax";
  const tax = taxFor(selected);
  const makeAdyenGateway = adyen && ((db: Db, route: Route, opts?: AdyenGatewayOptions) => {
    if (route.live !== adyen.live) throw new Error("Adyen route is in the other mode");
    const origin = [settings.urls.checkoutUrl, settings.urls.storefrontUrl, settings.urls.publicUrl]
      .map((u) => { const p = u?.trim() ? URL.parse(u.trim()) : null; return p && (p.protocol === "https:" || (!adyen.live && p.protocol === "http:")) ? p.origin : null; })
      .find((o): o is string => Boolean(o));
    return adyenGateway(db, route, { apiKey: adyen.apiKey, merchantAccount: adyen.merchantAccount, environment: adyen.live ? "live" : "test",
      livePrefix: adyen.livePrefix }, { env, ...(origin ? { mitReturnUrl: `${origin}/checkout/adyen/return` } : {}), ...opts });
  });
  return {
    hasPayPalAccounts: sellers.length > 0,
    paypal: sdk,
    braintreeLive: credentials && credentials.environment === "production",
    nmi, authorizenet,
    async scheduledRegistry(db, orgId) {
      const bound = new Map(this.registry(orgId));
      for (const paymentProvider of ["braintree", "nmi", "authorizenet"] as const) {
        const config = paymentProvider === "braintree" ? credentials : paymentProvider === "nmi" ? nmi : authorizenet;
        if (!config) continue;
        const live = config.environment === "production";
        const rows = await db.select({ accountId: accounts.id, merchantAccountId: merchants.id, currency: merchants.currency }).from(accounts)
          .innerJoin(merchants, and(eq(merchants.orgId, accounts.orgId), eq(merchants.providerAccountId, accounts.id)))
          .where(and(eq(accounts.orgId, orgId), eq(accounts.live, live), eq(accounts.paymentProvider, paymentProvider),
            "merchantId" in config ? eq(accounts.merchantRef, config.merchantId) : undefined,
            "merchantAccountId" in config ? eq(merchants.externalRef, config.merchantAccountId) : undefined));
        if (new Set(rows.map(row => row.accountId)).size !== 1) continue;
        for (const { accountId, merchantAccountId, currency } of rows) {
          const route = { accountId, merchantAccountId, orgId, live, paymentProvider };
          const gateway = this.registry(orgId, { db, route, currency: currency ?? undefined }).get(merchantAccountId);
          if (gateway) bound.set(merchantAccountId, gateway);
        }
      }
      for (const { accountId, merchantAccountId, live } of sellers) {
        const route: Route = { accountId, merchantAccountId, live, orgId, paymentProvider: "paypal" };
        const gateway = this.registry(orgId, { db, route }).get(merchantAccountId);
        if (gateway) bound.set(merchantAccountId, gateway);
      }
      return bound;
    },
    registry(requestedOrgId, binding) {
      if ((owner && owner !== requestedOrgId) || (orgId && orgId !== requestedOrgId)) throw new Error("Gateway registry belongs to a different shop");
      if (!binding || gateways.some(gateway => gateway.route.merchantAccountId === binding.route.merchantAccountId)) {
        return paymentGatewayRegistry(requestedOrgId, gateways, env);
      }
      const { db, route, currency } = binding;
      if (requestedOrgId !== route.orgId) throw new Error("Gateway belongs to a different shop");
      const bound = [...gateways];
      if (!isExperimentalProvider(route.paymentProvider) || experimental) switch (route.paymentProvider) {
        case "paypal": {
          const keys = providerFactory.forRoute(route);
          if (keys) bound.push(createPayPalGateway({ ...route, paymentProvider: "paypal" }, new PayPalClient(keys), { db }));
          break;
        }
        case "stripe":
          if (routes.some(r => r.authMode === "connect_standard")) bound.push(new StripeGatewayAdapter(route, forRoute(route), env));
          break;
        case "braintree":
          if (credentials) bound.push(braintreeGateway(db, route, credentials, { env }));
          break;
        case "adyen":
          if (makeAdyenGateway && adyen && route.live === adyen.live) bound.push(makeAdyenGateway(db, route));
          break;
        case "nmi":
          if (nmi && route.live === nmi.live) bound.push(nmiGateway(db, route, { securityKey: nmi.securityKey,
            environment: nmi.environment, currency: currency ?? nmi.currency }, { env }));
          break;
        case "authorizenet":
          if (authorizenet && route.live === authorizenet.live) bound.push(authorizeNetGateway(db, route, {
            apiLoginId: authorizenet.apiLoginId, transactionKey: authorizenet.transactionKey,
            environment: authorizenet.environment, currency: currency ?? authorizenet.currency }, { env }));
          break;
      }
      return paymentGatewayRegistry(requestedOrgId, bound, env);
    },
    adyen,
    adyenGateway: makeAdyenGateway,
    stripe: scoped,
    stripeAccount,
    taxStatus: selected === "stripe_tax" ? client?.taxStatus : undefined,
    tax: tax && { ...tax, taxFor: id => id === "stripe_tax" ? client?.stripe : taxFor(id) },
    taxFor,
    finance: client?.finance,
    taxRegistrations: selected === "stripe_tax" ? client?.taxRegistrations : undefined,
    publishableKey: allowed && isStripePublishableKey(publishableKey) ? publishableKey : undefined,
    webhookSecret: allowed ? webhookSecret || undefined : undefined,
    livemode,
    dashboardBase: livemode ? "https://dashboard.stripe.com" : "https://dashboard.stripe.com/test",
  };
}

/** Standalone subscription verification only. Never enabled on the shop's normal payments object. */
export const trialTestPayments = (settings: ShopSettings) => stripeTrialTestPort(settings.stripe.secretKey);
export type TrialTestPayments = NonNullable<ReturnType<typeof trialTestPayments>>;

/** The payments of the shop `orgId`. */
export const paymentsFor = (orgId: string, env: NodeJS.ProcessEnv = process.env, gateways: readonly PaymentGatewayPort[] = []): Payments => {
  const payments = paymentsFromSettings(shopSettings(orgId), env, gateways, orgId);
  return {
    ...payments,
    registry(requestedOrgId, binding) {
      if (requestedOrgId !== orgId) throw new Error("Gateway registry belongs to a different shop");
      return payments.registry(orgId, binding);
    },
  };
};

export function connectStripePort(live: boolean, stripeAccount: string, env: NodeJS.ProcessEnv = process.env) {
  return stripePort(connectConfig(live, env).secretKey, { stripeAccount });
}

export function byokPaymentsFor(orgId: string, env: NodeJS.ProcessEnv = process.env) {
  return paymentsFromSettings(shopSettings(orgId), env, [], orgId, true);
}
