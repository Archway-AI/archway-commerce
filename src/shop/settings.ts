// Request-local settings let synchronous GraphQL fields read the same shop snapshot as checkout.
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { sql } from "drizzle-orm";
import { UserError } from "../admin/input.ts";
import type { Db, Queryable } from "../db/client.ts";
import { withOrg } from "../db/org-scope.ts";
import { prepared } from "../db/prepared.ts";
import type { shopSecrets } from "../db/schema.ts";
import type { LandedCostFailMode, LandedCostProviderId, LandedCostRefundPolicy } from "../landed-cost/port.ts";
import { logger } from "../ops/log.ts";
import { areExperimentalAdaptersEnabled, isExperimentalProvider } from "../payments/experimental.ts";
import type { PaymentProviderId } from "../payments/port.ts";
import type { ShopRouteDeps } from "../server.ts";
import { parseFastlaneDomains } from "./fastlane-domains.ts";
import { isVenmoProfileId } from "./venmo-profile.ts";
import { openSecret, UnreadableSecret } from "./secrets.ts";
import { MANAGED_KEY_FIELD, shopDeksFor, webhookKeyField } from "./shop-keys.ts";

const TRACKING_PROVIDERS = ["none", "shipengine", "easypost", "archway_shipping"] as const;
/** Who quotes live carrier rates at checkout (src/fulfillment/live-rates.ts); "none" (the default) keeps the shop's own zones and rates. */
export const RATE_PROVIDERS = ["none", "shipengine", "easypost", "archway_shipping"] as const;
/** The most carrier account ids shipping.rateCarrierIds may name. */
export const MAX_RATE_CARRIERS = 20;
/** shipping.liveRateTimeoutMs: how long checkout waits for live rates before it uses the shop's own, clamped to this range; 1500 when unset. */
export const LIVE_RATE_TIMEOUT = { min: 200, max: 3000, default: 1500 } as const;
const SHIPPING_SECRETS = [
  "shipengineApiKey", "shipengineWebhookSecret", "easypostApiKey", "easypostWebhookSecret",
  "shipbobToken", "shipbobWebhookSecret",
  // ShipStation's native callback `?token=` and a signing relay's HMAC key are separate secrets: leaking one does not forge the other.
  "shipstationApiKey", "shipstationApiSecret", "shipstationWebhookToken", "shipstationWebhookSecret",
  // Archway Shipping's managed account (src/fulfillment/managed-shipping.ts). Only enabling it seals this key.
  "archwayManagedApiKey",
] as const;

export type ShopSettings = Readonly<{
  commerce: Readonly<{ currency?: string; taxMode?: string }>;
  onlineStore: Readonly<{ homePageTitle?: string; metaDescription?: string; socialSharingImageUrl?: string }>;
  shipping: Readonly<{
    trackingProvider?: (typeof TRACKING_PROVIDERS)[number];
    /** ShipBob's channel id (the `shipbob_channel_id` header, numeric in ShipBob today), when the token reaches more than one channel. */
    shipbobChannelId?: string;
    /** The ShipBob shipping method new orders ask for; "Standard" when unset. */
    shipbobShippingMethod?: string;
    /** sandbox | production: which ShipBob API the token belongs to (sandbox-api.shipbob.com or api.shipbob.com); production when unset. */
    shipbobEnvironment?: string;
    /** Who quotes live carrier rates at checkout, with the provider's sealed API key (shipengineApiKey, easypostApiKey or archwayManagedApiKey); "none" when unset. */
    rateProvider?: (typeof RATE_PROVIDERS)[number];
    /** The provider's carrier account ids to ask for rates, comma separated (at most 20); the provider's own accounts when unset (EasyPost). */
    rateCarrierIds?: string;
    /** Milliseconds checkout waits for live rates (a whole number, clamped to 200..3000); 1500 when unset. */
    liveRateTimeoutMs?: string;
  } & Partial<Record<(typeof SHIPPING_SECRETS)[number], string>>>;
  stripe: Readonly<{
    secretKey?: string;
    /** The key Stripe.js on the checkout page starts with. */
    publishableKey?: string;
    /** The signing secret of this shop's Stripe webhook endpoint. */
    webhookSecret?: string;
    /** The currency the shop's Stripe account settles in; it sets the smallest charge Stripe takes (STRIPE_SETTLEMENT_CURRENCY). */
    settlementCurrency?: string;
    /**
     * A Stripe payment method configuration (`pmc_...`, STRIPE_PAYMENT_METHOD_CONFIGURATION): which wallets and local methods checkout offers, as set
     * in the Stripe Dashboard. Unset: the account's default configuration (Stripe's dynamic payment methods).
     */
    paymentMethodConfiguration?: string;
  }>;
  /**
   * Archway Commerce's payment routing (ADR docs/multi-provider-payments-adr.md §2): the provider new checkouts use, and the wallet provider beside
   * it. A checkout freezes its route when it starts, so a change here never moves an open checkout or an earlier order. Unset: Stripe, no wallet.
   */
  payments: Readonly<{
    captureMethod: (typeof CAPTURE_METHODS)[number];
    primary?: PaymentProviderId;
    /** none | braintree (Braintree's PayPal and Venmo beside a Stripe or Braintree primary). */
    walletProvider?: string;
  }>;
  /** The tax engine, chosen apart from the payment provider (ADR §3): none | stripe_tax | avalara | taxjar | anrok | built_in_rates. */
  tax: Readonly<{ provider?: string }>;
  zonos: Readonly<{ apiToken?: string; accountNumber?: string; environment?: string }>;
  landedCost: Readonly<{
    provider: LandedCostProviderId;
    ddpCountries?: readonly string[];
    nonDdpPolicy: "dap_estimate" | "dap_silent" | "refuse";
    failMode: LandedCostFailMode;
    refundPolicy: LandedCostRefundPolicy;
    commitDeadlineHours: number;
    allowProviderClassification: boolean;
  }>;
  avalara: Readonly<{
    accountId?: string;
    licenseKey?: string;
    companyCode?: string;
    environment?: string;
  }>;
  anrok: Readonly<{
    apiKey?: string;
    environment?: string;
  }>;
  /**
   * Signifyd (ADR docs/payments-wave2-expansion-adr.md §3.4). One host serves sandbox and production teams, so only the key separates test from
   * live; src/ops/env-check.ts refuses a deployment key on live traffic unless it is labelled production.
   */
  signifyd: Readonly<{
    apiKey?: string;
    environment?: FraudSettingValue<"signifyd.environment">;
  }>;
  nofraud: Readonly<{
    apiKey?: string;
    webhookSecret?: string;
    environment?: FraudSettingValue<"nofraud.environment">;
  }>;
  fraud: Readonly<{
    provider?: FraudSettingValue<"fraud.provider">;
    holdUntilDecision?: FraudSettingValue<"fraud.holdUntilDecision">;
    preAuthEnabled?: FraudSettingValue<"fraud.preAuthEnabled">;
    preAuthTimeoutMs?: string;
    preAuthReview?: FraudSettingValue<"fraud.preAuthReview">;
    preAuthFailMode?: FraudSettingValue<"fraud.preAuthFailMode">;
    declineAction?: FraudSettingValue<"fraud.declineAction">;
  }>;
  braintree: Readonly<{
    threeDSecure?: "off" | "required" | "sca_only";
    merchantId?: string;
    fastlaneEnabled?: boolean;
    fastlaneDomains?: readonly string[];
    /** The processing account a checkout's currency maps to; sent as Braintree's merchantAccountId. */
    merchantAccountId?: string;
    /** Braintree's public key: an API credential, not shown to shoppers. */
    publicKey?: string;
    privateKey?: string;
    /** sandbox | production. */
    environment?: string;
    /** The Venmo business profile Venmo sales name (options.venmo.profileId). Public; needed when the merchant's profile is not implicitly bound. */
    venmoProfileId?: string;
  }>;
  nmi: Readonly<{
    securityKey?: string;
    tokenizationKey?: string;
    webhookSigningKey?: string;
    environment?: string;
  }>;
  paypal: Readonly<{ clientId?: string; clientSecret?: string; merchantId?: string; webhookId?: string; environment?: string }>;
  authorizenet: Readonly<{
    apiLoginId?: string;
    transactionKey?: string;
    clientKey?: string;
    signatureKey?: string;
    environment?: string;
  }>;
  adyen: Readonly<{
    merchantAccount?: string;
    /** The client key Adyen Web starts with; public, but tied to allowed origins. */
    clientKey?: string;
    apiKey?: string;
    /** The HMAC key that signs this account's notifications. */
    hmacKey?: string;
    /** test | live. */
    environment?: string;
    /** The live endpoint prefix Adyen assigns a live account (https://<prefix>-checkout-live.adyenpayments.com); a hostname label only. */
    livePrefix?: string;
  }>;
  email: Readonly<{
    senderName?: string;
    senderAddress?: string;
    /** resend | smtp | log; log when unset. */
    provider?: string;
    /** The From header, e.g. `Mock Shop <orders@shop.example>`. */
    from?: string;
    resendApiKey?: string;
    /** The Svix signing secret of the Resend webhook that reports bounces and complaints (whsec_...). */
    resendWebhookSecret?: string;
    /** The shared secret the SES/SNS forwarder sends in X-Archway-Email-Signature for bounce and complaint notices. */
    sesWebhookSecret?: string;
    /**
     * Who sends back-in-stock restock emails: "commerce" (default: Commerce emails waitlisted shoppers) or "external" (Commerce still captures
     * waitlist signups and emits `variants/in_stock` webhooks, while an external provider such as Archway Campaigns sends the notifications).
     */
    backInStockDelivery?: "commerce" | "external";
    smtpHost?: string;
    smtpPort?: string;
    smtpSecurity?: string;
    smtpUser?: string;
    smtpPassword?: string;
  }>;
  urls: Readonly<{
    /** Where shoppers reach this API (ARCHWAY_PUBLIC_URL). */
    publicUrl?: string;
    /** The shop's own site (ARCHWAY_STOREFRONT_URL). */
    storefrontUrl?: string;
    /** The origin the Storefront API puts in the links it returns (STOREFRONT_ORIGIN). */
    storefrontOrigin?: string;
    /** Sent as x-shopify-shop-domain on webhooks (ARCHWAY_SHOP_DOMAIN). */
    shopDomain?: string;
    /** The origin shoppers see for checkout (ARCHWAY_CHECKOUT_URL): the shop's own domain, which proxies /checkouts/* to this API. Without it checkout is on the storefront URL. */
    checkoutUrl?: string;
    /** Where the checkout page's "Return to cart" goes (ARCHWAY_CART_URL): an https address without credentials. Without it, the storefront URL's /cart. */
    cartUrl?: string;
  }>;
  checkout: Readonly<{
    tippingEnabled: boolean;
    tippingPresets: readonly number[];
    tippingCustomEnabled: boolean;
    tippingMaxBps: number;
    tippingLabel?: string;
    expressButtonsEnabled?: boolean;
    expressWallets?: readonly ExpressWallet[];
    /** "hosted" redirects to Stripe's page; anything else is Archway's own checkout page. */
    ui?: string;
    /** Comma list of countries the checkout may ship to. */
    shippingCountries?: string;
    /** The content of Apple's domain-association file. */
    applePayDomainAssociation?: string;
    /** "true": the checkout page adds Stripe's Address Element, whose autocomplete fills the page's own Delivery fields. Off when unset. */
    addressAutocomplete?: string;
  }>;
  customer: Readonly<{
    /** Signs customer sessions and order status links. */
    secret?: string;
  }>;
  webhooks: Readonly<{
    /** The storefront's webhook route, and the secret and bypass it expects. */
    storefrontUrl?: string;
    storefrontSecret?: string;
    storefrontProtectionBypass?: string;
    /** The server key the webhook subscription signing secrets derive from. */
    signingKey?: string;
    includeOrderStatusUrl?: "true" | "false";
  }>;
  abandoned: Readonly<{
    /** How long a checkout sits before one reminder is queued; raw text. */
    afterHours?: string;
  }>;
  privacy: Readonly<{
    /**
     * Settings > Customer privacy: what the checkout's tracker does while the shopper has given no consent answer. opt_in (also when unset) tracks
     * nothing until a yes; opt_out tracks until a no. Global Privacy Control still turns marketing off (src/checkout/assets/analytics.js consentFrom).
     */
    defaultConsentMode?: string;
  }>;
  agentic: Readonly<{
    /** Settings > Agentic commerce: whether shopping agents may start and complete checkouts over ACP. "false" turns it off; unset or "true" leaves it on. */
    acpEnabled?: "true" | "false";
    /** The largest order total (shop minor units, a positive whole number as text) an agent may check out; unset: no cap. */
    maxOrderMinor?: string;
  }>;
  subscriptions: Readonly<{
    /**
     * Which engine owns recurring subscription billing: "commerce" (default: built-in MIT scheduler runs) or "external" (an external engine such as
     * Archway Subscriptions owns recurring billing, so Commerce's built-in MIT scheduler skips this shop to prevent dual-scheduler double-charges).
     */
    billingAuthority?: "commerce" | "external";
    /**
     * Optional HTTPS URL of an external subscription self-service portal (such as Archway Subscriptions). When set, `/account/subscriptions`
     * links shoppers to that portal, renders existing contracts read-only, and rejects local pause/resume/skip mutations with 409.
     */
    portalUrl?: string;
    /**
     * Additional comma-separated line attribute keys excluded when copying checkout lines onto subscription contracts and renewal orders
     * (in addition to default single-use `_ephemeral_*`, `_once_*`, `*_nonce`, and `_checkout`/`_fulfillment`/`_order`/`_session` `_binding`/`_token` keys).
     */
    nonRecurringLineAttributeKeys?: string;
  }>;
  serverEvents: Readonly<{
    ga4MeasurementId?: string;
    ga4ApiSecret?: string;
    metaPixelId?: string;
    metaCapiToken?: string;
    tiktokPixelCode?: string;
    tiktokEventsToken?: string;
    segmentWriteKey?: string;
  }>;
  /**
   * Archway Commerce settings, not Shopify parity (Shopify hosts every shop's files itself): where this shop's uploads are stored and how
   * Image.url(transform:) builds a resized URL. A shop that leaves `storage` or `transform` unset uses the deployment's default
   * (src/storage/config.ts). Recipes: docs/media.md.
   */
  media: Readonly<{
    /** local | vercel_blob | s3 | cloudinary. */
    storage?: string;
    blobToken?: string;
    /** Any S3-compatible store: AWS S3, Cloudflare R2, SeaweedFS, Garage, Backblaze B2. Endpoint unset means AWS. */
    s3Endpoint?: string;
    s3Region?: string;
    s3Bucket?: string;
    /** "true" for path-style URLs (SeaweedFS, Garage, MinIO). */
    s3ForcePathStyle?: string;
    /** Where the bucket's objects are public, e.g. an R2 custom domain. Unset: the object URL. */
    s3PublicUrl?: string;
    s3AccessKeyId?: string;
    s3SecretAccessKey?: string;
    cloudinaryCloudName?: string;
    cloudinaryApiKey?: string;
    cloudinaryApiSecret?: string;
    cloudinaryFolder?: string;
    /** none | cloudflare | cloudinary | imgproxy. */
    transform?: string;
    /** The Cloudflare zone origin with image transformations on, e.g. https://shop.example.com. */
    cloudflareZoneUrl?: string;
    imgproxyUrl?: string;
    /** Hex, as imgproxy's IMGPROXY_KEY and IMGPROXY_SALT. */
    imgproxyKey?: string;
    imgproxySalt?: string;
  }>;
}>;

/** Every media setting, in the order the admin shows them. */
export const MEDIA_FIELDS = [
  "storage", "blobToken", "s3Endpoint", "s3Region", "s3Bucket", "s3ForcePathStyle", "s3PublicUrl", "s3AccessKeyId", "s3SecretAccessKey",
  "cloudinaryCloudName", "cloudinaryApiKey", "cloudinaryApiSecret", "cloudinaryFolder",
  "transform", "cloudflareZoneUrl", "imgproxyUrl", "imgproxyKey", "imgproxySalt",
] as const satisfies readonly (keyof ShopSettings["media"])[];

/** Setting groups that are Archway Commerce's own, with no Shopify equivalent. The settings API lists them so an admin can tag them. */
export const ARCHWAY_SETTING_GROUPS: readonly (keyof ShopSettings)[] = ["media", "payments", "tax", "subscriptions", "braintree", "adyen", "nmi", "authorizenet", "paypal", "avalara", "anrok", "signifyd", "nofraud", "fraud", "shipping", "zonos", "landedCost"];

const defaultTipPresets = Object.freeze([500, 1000, 1500]);
const validBps = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 5000;

export function parseTippingPresets(input: unknown): readonly number[] | null {
  const values = typeof input === "string" && /^\d{1,4}(?:,\d{1,4}){0,3}$/.test(input) ? input.split(",").map(Number) : input;
  if (!Array.isArray(values) || values.length < 1 || values.length > 4 || new Set(values).size !== values.length) return null;
  return values.every(validBps) ? Object.freeze([...values]) : null;
}

export const checkoutBoolean = (name: string) =>
  name === "checkout.expressButtonsEnabled" || name === "checkout.tippingEnabled" || name === "checkout.tippingCustomEnabled";

const EXPRESS_WALLETS = ["apple_pay", "google_pay", "link", "paypal", "venmo", "fastlane"] as const;
export type ExpressWallet = typeof EXPRESS_WALLETS[number];

export function parseExpressWallets(input: unknown): readonly ExpressWallet[] | null {
  if (typeof input === "string" && !input.trim()) return Object.freeze([]);
  const values = typeof input === "string" ? input.split(",") : input;
  if (!Array.isArray(values)) return null;
  const wallets = new Set<ExpressWallet>();
  for (const value of values) {
    if (typeof value !== "string") return null;
    const token = value.trim();
    const wallet = EXPRESS_WALLETS.find(name => name === token);
    if (!wallet) return null;
    wallets.add(wallet);
  }
  return Object.freeze([...wallets]);
}

export const CAPTURE_METHODS = ["automatic", "manual", "manual_on_fulfill"] as const;
const PAYMENT_PROVIDERS: readonly PaymentProviderId[] = ["stripe", "braintree", "adyen", "nmi", "authorizenet", "paypal"];

const FRAUD_SETTING_VALUES = {
  "signifyd.environment": ["sandbox", "production"],
  "nofraud.environment": ["sandbox", "production"],
  "fraud.provider": ["none", "signifyd", "nofraud"],
  "fraud.holdUntilDecision": ["false", "true", "0", "1"],
  "fraud.preAuthEnabled": ["false", "true", "0", "1"],
  "fraud.preAuthReview": ["allow_and_hold", "decline"],
  "fraud.preAuthFailMode": ["open", "closed"],
  "fraud.declineAction": ["hold_only"],
} as const;
type FraudSettingValue<Name extends keyof typeof FRAUD_SETTING_VALUES> = (typeof FRAUD_SETTING_VALUES)[Name][number];
const knownFraudValue = <Name extends keyof typeof FRAUD_SETTING_VALUES>(name: Name, value: string | undefined): FraudSettingValue<Name> | undefined =>
  (FRAUD_SETTING_VALUES[name] as readonly string[]).find(known => known === value) as FraudSettingValue<Name> | undefined;

export const PAYMENT_SETTING_VALUES: Readonly<Record<string, readonly string[]>> = {
  "payments.captureMethod": CAPTURE_METHODS,
  "checkout.expressButtonsEnabled": ["true", "false"],
  "checkout.tippingEnabled": ["true", "false"],
  "checkout.tippingCustomEnabled": ["true", "false"],
  "payments.primary": PAYMENT_PROVIDERS,
  "payments.walletProvider": ["none", "braintree"],
  "tax.provider": ["none", "stripe_tax", "avalara", "taxjar", "anrok", "built_in_rates"],
  "braintree.threeDSecure": ["off", "required", "sca_only"],
  "braintree.environment": ["sandbox", "production"],
  "braintree.fastlaneEnabled": ["false", "true", "0", "1"],
  "nmi.environment": ["sandbox", "production"],
  "paypal.environment": ["sandbox", "production"],
  "authorizenet.environment": ["sandbox", "production"],
  "adyen.environment": ["test", "live"],
  "avalara.environment": ["sandbox", "production"],
  "zonos.environment": ["sandbox", "production"],
  "landedCost.provider": ["none", "zonos"],
  "landedCost.nonDdpPolicy": ["dap_estimate", "dap_silent", "refuse"],
  "landedCost.failMode": ["fail_closed", "fallback_dap"],
  "landedCost.refundPolicy": ["refund_on_return", "refund_after_drawback", "non_refundable"],
  "landedCost.allowProviderClassification": ["true", "false"],
  "anrok.environment": ["sandbox", "production"],
  "shipping.shipbobEnvironment": ["sandbox", "production"],
  "email.backInStockDelivery": ["commerce", "external"],
  "subscriptions.billingAuthority": ["commerce", "external"],
  ...FRAUD_SETTING_VALUES,
};

/** Max extra comma-separated line attribute keys in `subscriptions.nonRecurringLineAttributeKeys`. */
export const MAX_NON_RECURRING_LINE_KEYS = 50;

/** Parses `subscriptions.nonRecurringLineAttributeKeys` into trimmed unique keys (empty when unset). */
export function parseNonRecurringLineAttributeKeys(value: string | undefined): string[] {
  if (!value) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of value.split(",")) {
    const key = part.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

export function isNonRecurringLineAttributeKeys(value: string): boolean {
  if (!value.trim() || value.length > 2000 || /[\u0000-\u001f\u007f]/.test(value)) return false;
  const parts = value.split(",").map((part) => part.trim());
  if (!parts.length || parts.length > MAX_NON_RECURRING_LINE_KEYS) return false;
  return parts.every((key) => key.length >= 1 && key.length <= 200);
}

/** Valid external subscription portal URL: HTTPS without credentials, fragment, surrounding whitespace or control characters. */
export function isSubscriptionPortalUrl(value: string): boolean {
  if (!value || value !== value.trim() || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) return false;
  const url = URL.parse(value);
  return Boolean(url && url.protocol === "https:" && !url.username && !url.password && !url.hash);
}
export const isFraudPreAuthTimeoutMs = (value: string) => /^[1-9][0-9]{2,3}$/.test(value) && Number(value) >= 300 && Number(value) <= 3000;
/**
 * An Adyen live endpoint prefix: one lowercase hostname label. The engine builds the live endpoint from adapter constants around it, so nothing a
 * merchant types can name another host, a port, a path or a scheme.
 */
export const isAdyenLivePrefix = (value: string) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(value);

export const isAuthorizeNetSignatureKey = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-fA-F]{128}$/.test(value);

export const stripeSettingsFromEnv = (env: NodeJS.ProcessEnv): ShopSettings["stripe"] => ({
  secretKey: env.STRIPE_SECRET_KEY, publishableKey: env.STRIPE_PUBLISHABLE_KEY,
  webhookSecret: env.STRIPE_WEBHOOK_SECRET, settlementCurrency: env.STRIPE_SETTLEMENT_CURRENCY,
  paymentMethodConfiguration: env.STRIPE_PAYMENT_METHOD_CONFIGURATION,
});

const providerEnvironment = (provider: "braintree" | "adyen" | "nmi" | "authorizenet" | "avalara" | "anrok" | "zonos", value: string | undefined) =>
  knownValue(`${provider}.environment`, value);
const knownValue = (name: string, value: string | undefined) => value !== undefined && PAYMENT_SETTING_VALUES[name].includes(value) ? value : undefined;
/** A Stripe payment method configuration id, as the Stripe API names one. */
export const isPaymentMethodConfiguration = (value: unknown): value is string => typeof value === "string" && /^pmc_[A-Za-z0-9]+$/.test(value);

const fastlaneEnabled = (value?: string) => value === "1" || value === "true";

export const fraudEnvironmentLabels = (env: NodeJS.ProcessEnv): Readonly<Record<"SIGNIFYD_ENVIRONMENT" | "NOFRAUD_ENVIRONMENT", string | undefined>> => ({
  SIGNIFYD_ENVIRONMENT: env.SIGNIFYD_ENVIRONMENT, NOFRAUD_ENVIRONMENT: env.NOFRAUD_ENVIRONMENT,
});

/** What the process environment says today: one set of values, for the one shop. */
export function settingsFromEnv(env: NodeJS.ProcessEnv): ShopSettings {
  const experimental = areExperimentalAdaptersEnabled(env);
  const domains = env.BRAINTREE_FASTLANE_DOMAINS;
  const roots = domains === undefined ? undefined : parseFastlaneDomains(domains);
  if (domains !== undefined && !roots) throw new Error("BRAINTREE_FASTLANE_DOMAINS must contain comma-separated lowercase registrable root domains");
  const venmoProfileId = env.BRAINTREE_VENMO_PROFILE_ID?.trim() || undefined;
  if (venmoProfileId !== undefined && !isVenmoProfileId(venmoProfileId)) {
    throw new Error("BRAINTREE_VENMO_PROFILE_ID must be up to 64 letters, digits, underscores or hyphens");
  }
  const primary = PAYMENT_PROVIDERS.find(provider => provider === env.PAYMENTS_PRIMARY_PROVIDER);
  const taxProvider = env.TAX_PROVIDER;
  const fraudProvider = knownFraudValue("fraud.provider", env.FRAUD_PROVIDER);
  return {
    commerce: {},
    onlineStore: {},
    shipping: {},
    stripe: stripeSettingsFromEnv(env),
    email: {
      provider: env.EMAIL_PROVIDER, from: env.EMAIL_FROM, resendApiKey: env.RESEND_API_KEY, resendWebhookSecret: env.RESEND_WEBHOOK_SECRET, sesWebhookSecret: env.SES_WEBHOOK_SECRET,
      backInStockDelivery: knownValue("email.backInStockDelivery", env.EMAIL_BACK_IN_STOCK_DELIVERY) as "commerce" | "external" | undefined,
      smtpHost: env.SMTP_HOST, smtpPort: env.SMTP_PORT, smtpSecurity: env.SMTP_SECURITY, smtpUser: env.SMTP_USER, smtpPassword: env.SMTP_PASSWORD,
    },
    urls: { publicUrl: env.ARCHWAY_PUBLIC_URL, storefrontUrl: env.ARCHWAY_STOREFRONT_URL, storefrontOrigin: env.STOREFRONT_ORIGIN, shopDomain: env.ARCHWAY_SHOP_DOMAIN, checkoutUrl: env.ARCHWAY_CHECKOUT_URL, cartUrl: env.ARCHWAY_CART_URL },
    checkout: {
      tippingEnabled: false, tippingPresets: defaultTipPresets, tippingCustomEnabled: true, tippingMaxBps: 5000, tippingLabel: undefined,
      expressButtonsEnabled: true, expressWallets: undefined, ui: env.CHECKOUT_UI, shippingCountries: env.CHECKOUT_SHIPPING_COUNTRIES, applePayDomainAssociation: env.APPLE_PAY_DOMAIN_ASSOCIATION, addressAutocomplete: env.CHECKOUT_ADDRESS_AUTOCOMPLETE },
    customer: { secret: env.ARCHWAY_CUSTOMER_SECRET },
    webhooks: {
      storefrontUrl: env.ARCHWAY_STOREFRONT_WEBHOOK_URL, storefrontSecret: env.SHOPIFY_WEBHOOK_SECRET,
      storefrontProtectionBypass: env.ARCHWAY_STOREFRONT_PROTECTION_BYPASS, signingKey: env.ARCHWAY_WEBHOOK_KEY,
      includeOrderStatusUrl: undefined,
    },
    abandoned: { afterHours: env.ABANDONED_CHECKOUT_AFTER_HOURS },
    privacy: { defaultConsentMode: undefined },
    agentic: { acpEnabled: undefined, maxOrderMinor: undefined },
    subscriptions: {
      billingAuthority: knownValue("subscriptions.billingAuthority", env.SUBSCRIPTIONS_BILLING_AUTHORITY) as "commerce" | "external" | undefined,
      portalUrl: env.SUBSCRIPTIONS_PORTAL_URL !== undefined && isSubscriptionPortalUrl(env.SUBSCRIPTIONS_PORTAL_URL) ? env.SUBSCRIPTIONS_PORTAL_URL : undefined,
      nonRecurringLineAttributeKeys: env.SUBSCRIPTIONS_NON_RECURRING_LINE_ATTRIBUTES !== undefined && isNonRecurringLineAttributeKeys(env.SUBSCRIPTIONS_NON_RECURRING_LINE_ATTRIBUTES)
        ? parseNonRecurringLineAttributeKeys(env.SUBSCRIPTIONS_NON_RECURRING_LINE_ATTRIBUTES).join(",")
        : undefined,
    },
    serverEvents: {
      ga4MeasurementId: env.GA4_MEASUREMENT_ID, ga4ApiSecret: env.GA4_API_SECRET, metaPixelId: env.META_PIXEL_ID, metaCapiToken: env.META_CAPI_TOKEN,
      tiktokPixelCode: env.TIKTOK_PIXEL_CODE, tiktokEventsToken: env.TIKTOK_EVENTS_TOKEN, segmentWriteKey: env.SEGMENT_WRITE_KEY,
    },
    media: {},
    payments: {
      captureMethod: CAPTURE_METHODS.find(method => method === env.PAYMENTS_CAPTURE_METHOD) ?? "automatic",
      primary: primary && (!isExperimentalProvider(primary) || experimental) ? primary : undefined,
      walletProvider: env.PAYMENTS_WALLET_PROVIDER,
    },
    tax: { provider: taxProvider && (!isExperimentalProvider(taxProvider) || experimental) ? taxProvider : undefined },
    zonos: {
      apiToken: experimental ? env.ZONOS_API_TOKEN : undefined,
      accountNumber: experimental ? env.ZONOS_ACCOUNT_NUMBER : undefined,
      environment: experimental ? providerEnvironment("zonos", env.ZONOS_ENVIRONMENT) : undefined,
    },
    landedCost: {
      provider: "none", ddpCountries: undefined, nonDdpPolicy: "dap_silent", failMode: "fail_closed",
      refundPolicy: "refund_on_return", commitDeadlineHours: 24, allowProviderClassification: false,
    },
    avalara: {
      accountId: experimental ? env.AVALARA_ACCOUNT_ID : undefined,
      licenseKey: experimental ? env.AVALARA_LICENSE_KEY : undefined,
      companyCode: experimental ? env.AVALARA_COMPANY_CODE : undefined,
      environment: experimental ? providerEnvironment("avalara", env.AVALARA_ENVIRONMENT) : undefined,
    },
    anrok: {
      apiKey: experimental ? env.ANROK_API_KEY : undefined,
      environment: experimental ? providerEnvironment("anrok", env.ANROK_ENVIRONMENT) : undefined,
    },
    signifyd: {
      apiKey: experimental ? env.SIGNIFYD_API_KEY : undefined,
      environment: experimental ? knownFraudValue("signifyd.environment", env.SIGNIFYD_ENVIRONMENT) : undefined,
    },
    nofraud: {
      apiKey: experimental ? env.NOFRAUD_API_KEY : undefined,
      webhookSecret: experimental ? env.NOFRAUD_WEBHOOK_SECRET : undefined,
      environment: experimental ? knownFraudValue("nofraud.environment", env.NOFRAUD_ENVIRONMENT) : undefined,
    },
    fraud: {
      provider: fraudProvider && (!isExperimentalProvider(fraudProvider) || experimental) ? fraudProvider : undefined,
      holdUntilDecision: knownFraudValue("fraud.holdUntilDecision", env.FRAUD_HOLD_UNTIL_DECISION),
      preAuthEnabled: knownFraudValue("fraud.preAuthEnabled", env.FRAUD_PRE_AUTH_ENABLED),
      preAuthTimeoutMs: env.FRAUD_PRE_AUTH_TIMEOUT_MS !== undefined && isFraudPreAuthTimeoutMs(env.FRAUD_PRE_AUTH_TIMEOUT_MS) ? env.FRAUD_PRE_AUTH_TIMEOUT_MS : undefined,
      preAuthReview: knownFraudValue("fraud.preAuthReview", env.FRAUD_PRE_AUTH_REVIEW),
      preAuthFailMode: knownFraudValue("fraud.preAuthFailMode", env.FRAUD_PRE_AUTH_FAIL_MODE),
      declineAction: knownFraudValue("fraud.declineAction", env.FRAUD_DECLINE_ACTION),
    },
    braintree: {
      threeDSecure: env.BRAINTREE_THREE_D_SECURE === "required" || env.BRAINTREE_THREE_D_SECURE === "sca_only" ? env.BRAINTREE_THREE_D_SECURE : "off",
      fastlaneEnabled: fastlaneEnabled(env.BRAINTREE_FASTLANE_ENABLED), fastlaneDomains: roots,
      merchantId: env.BRAINTREE_MERCHANT_ID, merchantAccountId: env.BRAINTREE_MERCHANT_ACCOUNT_ID, publicKey: env.BRAINTREE_PUBLIC_KEY,
      privateKey: env.BRAINTREE_PRIVATE_KEY, environment: providerEnvironment("braintree", env.BRAINTREE_ENVIRONMENT), venmoProfileId,
    },
    nmi: {
      securityKey: experimental ? env.NMI_SECURITY_KEY : undefined,
      tokenizationKey: experimental ? env.NMI_TOKENIZATION_KEY : undefined,
      webhookSigningKey: experimental ? env.NMI_WEBHOOK_SIGNING_KEY : undefined,
      environment: experimental ? providerEnvironment("nmi", env.NMI_ENVIRONMENT) : undefined,
    },
    paypal: { clientId: undefined, clientSecret: undefined, merchantId: undefined, webhookId: undefined, environment: undefined },
    authorizenet: {
      apiLoginId: experimental ? env.AUTHORIZENET_API_LOGIN_ID : undefined,
      transactionKey: experimental ? env.AUTHORIZENET_TRANSACTION_KEY : undefined,
      clientKey: experimental ? env.AUTHORIZENET_CLIENT_KEY : undefined,
      signatureKey: experimental && isAuthorizeNetSignatureKey(env.AUTHORIZENET_SIGNATURE_KEY) ? env.AUTHORIZENET_SIGNATURE_KEY : undefined,
      environment: experimental ? providerEnvironment("authorizenet", env.AUTHORIZENET_ENVIRONMENT) : undefined,
    },
    adyen: {
      merchantAccount: experimental ? env.ADYEN_MERCHANT_ACCOUNT : undefined,
      clientKey: experimental ? env.ADYEN_CLIENT_KEY : undefined,
      apiKey: experimental ? env.ADYEN_API_KEY : undefined,
      hmacKey: experimental ? env.ADYEN_HMAC_KEY : undefined,
      environment: experimental ? providerEnvironment("adyen", env.ADYEN_ENVIRONMENT) : undefined,
      livePrefix: experimental ? env.ADYEN_LIVE_PREFIX : undefined,
    },
  };
}

// A database snapshot carries its owner privately. Plain environment settings
// have no owner and cannot authorize a cross-shop tax sweep.
const owner = Symbol("shop settings owner");
export const settingsOwner = (settings: ShopSettings): string | undefined =>
  (settings as ShopSettings & { [owner]?: string })[owner];

export type SettingsSource = (orgId: string) => ShopSettings;
const scoped = new AsyncLocalStorage<{ orgId: string; settings: ShopSettings; deps?: ShopRouteDeps }>();
const defaultSource: SettingsSource = () => settingsFromEnv({});
let source: SettingsSource = defaultSource;

export function withShopSettings<T>(orgId: string, settings: ShopSettings, run: () => T, deps?: ShopRouteDeps): T {
  return scoped.run({ orgId, settings, deps }, run);
}

export const shopRouteDeps = () => scoped.getStore()?.deps;
export const withoutShopSettings = <T>(run: () => T): T => scoped.exit(run);

export function shopSettings(orgId: string): ShopSettings {
  const scope = scoped.getStore();
  if (!scope) return source(orgId);
  if (scope.orgId !== orgId) throw new Error("Shop settings scope mismatch");
  return scope.settings;
}

/**
 * The shop's settings wherever the caller runs: the request's own when it is bound to this shop, else the test adapter's when one is in use, else read
 * from the database. A governed request approved later (run outside the request that asked for it) still gets its own shop's sealed credentials
 * this way, never the deployment's defaults.
 */
export async function currentShopSettings(db: Queryable, orgId: string, purpose?: "shipping"): Promise<ShopSettings> {
  const scope = scoped.getStore();
  if (scope) return shopSettings(orgId);
  if (source !== defaultSource) return source(orgId);
  if (purpose === "shipping") {
    const rows = await withOrg(orgId, () => shippingSettingsRead(db, orgId));
    return shopSettingsFrom(db, orgId, rows, await shopDeksFor(db, orgId, sealedOf(rows)));
  }
  return loadShopSettings(db, orgId);
}

/** An explicit in-process adapter for tests. Production loads settings after resolving the shop. */
export function useSettingsSource(next: SettingsSource): () => void {
  const previous = source;
  source = next;
  return () => { source = previous; };
}

/** Reads a single plain shop setting without opening sealed shop secrets or DEKs. Safe inside transactions and background workers. */
async function readPlainShopSetting(db: Queryable, orgId: string, name: string): Promise<string | undefined> {
  const scope = scoped.getStore();
  if (scope) {
    const [group, field] = name.split(".") as [keyof ShopSettings, string];
    const value = (shopSettings(orgId)[group] as Record<string, unknown>)[field];
    return typeof value === "string" ? value : undefined;
  }
  if (source !== defaultSource) {
    const [group, field] = name.split(".") as [keyof ShopSettings, string];
    const value = (source(orgId)[group] as Record<string, unknown>)[field];
    return typeof value === "string" ? value : undefined;
  }
  const { rows } = await withOrg(orgId, () => db.execute<{ value: unknown }>(
    sql`select settings -> ${name} as value from base.cm__shop_settings where org_id = ${orgId}`,
  ));
  const value = rows[0]?.value;
  return typeof value === "string" && ignoredReason(name, value) === null ? value : undefined;
}

/** Whether Commerce emails waitlisted shoppers on restock ("commerce", default) or an external app owns delivery ("external"). */
export async function backInStockDeliveryMode(db: Queryable, orgId: string): Promise<"commerce" | "external"> {
  return (await readPlainShopSetting(db, orgId, "email.backInStockDelivery")) === "external" ? "external" : "commerce";
}

/** Configured external subscription self-service portal URL (HTTPS), or null when Commerce hosts /account/subscriptions itself. */
export async function subscriptionPortalUrl(db: Queryable, orgId: string): Promise<string | null> {
  return (await readPlainShopSetting(db, orgId, "subscriptions.portalUrl")) ?? null;
}

type SealedSetting = Pick<typeof shopSecrets.$inferSelect, "name" | "keyId" | "ciphertext">;
type SettingsInputs = {
  settings: unknown;
  currency: string;
  taxMode: string;
  secrets: SealedSetting[];
};

const caches = new WeakMap<Queryable, Map<string, { inputs: SettingsInputs; keyring?: string; settings: ShopSettings }>>();
export function invalidateShopSettings(db: Db, orgId: string) {
  caches.get(db)?.delete(orgId);
}

export const isStripePublishableKey = (value: unknown): value is string => typeof value === "string" && value.startsWith("pk_");

/** The stored settings row as a plain object. The column is an object by its check; a value that is not one reads as empty rather than being spread. */
export const storedSettings = (settings: unknown): Record<string, unknown> =>
  settings !== null && typeof settings === "object" && !Array.isArray(settings) ? settings as Record<string, unknown> : {};

/** The settings whose value is an address the engine builds links from. */
const URL_SETTINGS: ReadonlySet<string> = new Set(["urls.publicUrl", "urls.storefrontUrl", "urls.storefrontOrigin", "urls.checkoutUrl", "urls.cartUrl"]);

/**
 * Why a stored value is not used, or null when it is. THE one rule: expandSettings drops what this names, the storefront path (src/shop/resolve.ts)
 * drops what this names, and the settings reads mark what this names as "not in use". A stored value is text (a number, a boolean, null, an object or
 * an array is not), the key is one a setting has, and an address parses as http or https. A secret's name in the plain row is not a setting: the sealed
 * value is the only source of a secret.
 */
export function ignoredReason(name: string, value: unknown): "invalid" | "unknown" | null {
  if (!SETTING_FIELDS.has(name) && !SECRET_FIELDS.has(name)) return "unknown";
  if (name === "checkout.tippingPresets") return parseTippingPresets(value) ? null : "invalid";
  if (name === "checkout.tippingMaxBps") return validBps(typeof value === "string" && /^\d{1,4}$/.test(value) ? Number(value) : value) ? null : "invalid";
  if (name === "checkout.tippingLabel") return typeof value === "string" && value.trim() && value.length <= 80 && !/[\r\n\0]/.test(value) ? null : "invalid";
  if (name === "checkout.expressWallets") return parseExpressWallets(value) ? null : "invalid";
  if (checkoutBoolean(name) && typeof value === "boolean") return null;
  if (typeof value !== "string") return "invalid";
  if (name === "landedCost.commitDeadlineHours" && !/^[1-9][0-9]{0,5}$/.test(value)) return "invalid";
  if (name === "landedCost.ddpCountries" && !/^[A-Z]{2}(?:, *[A-Z]{2})*$/.test(value)) return "invalid";
  if (name === "shipping.trackingProvider" && !TRACKING_PROVIDERS.some(provider => provider === value)) return "invalid";
  // Sent as the shipbob_channel_id header: a token, never anything that could split a header.
  if (name === "shipping.shipbobChannelId" && !/^[A-Za-z0-9_-]{1,64}$/.test(value)) return "invalid";
  if (name === "shipping.shipbobShippingMethod" && (!value.trim() || value.length > 100)) return "invalid";
  if (name === "shipping.rateProvider" && !RATE_PROVIDERS.some(provider => provider === value)) return "invalid";
  // Sent to the provider as a list of ids: letters, digits, underscores and hyphens, comma separated, at most 20 of them.
  if (name === "shipping.rateCarrierIds" && !(/^[A-Za-z0-9_,-]{1,500}$/.test(value) && rateCarrierIds(value).length > 0 && rateCarrierIds(value).length <= MAX_RATE_CARRIERS)) return "invalid";
  if (name === "shipping.liveRateTimeoutMs" && !/^[1-9][0-9]{0,6}$/.test(value)) return "invalid";
  if (name === "webhooks.includeOrderStatusUrl" && value !== "true" && value !== "false") return "invalid";
  if (name === "privacy.defaultConsentMode" && value !== "opt_in" && value !== "opt_out") return "invalid";
  if (name === "agentic.acpEnabled" && value !== "true" && value !== "false") return "invalid";
  if (name === "agentic.maxOrderMinor" && !/^[1-9][0-9]{0,17}$/.test(value)) return "invalid";
  if (name === "subscriptions.portalUrl" && !isSubscriptionPortalUrl(value)) return "invalid";
  if (name === "subscriptions.nonRecurringLineAttributeKeys" && !isNonRecurringLineAttributeKeys(value)) return "invalid";
  if (Object.hasOwn(PAYMENT_SETTING_VALUES, name) && !PAYMENT_SETTING_VALUES[name].includes(value)) return "invalid";
  if (name === "braintree.fastlaneDomains" && !parseFastlaneDomains(value)) return "invalid";
  if (name === "authorizenet.signatureKey" && !isAuthorizeNetSignatureKey(value)) return "invalid";
  if (name === "braintree.venmoProfileId" && !isVenmoProfileId(value)) return "invalid";
  if (name === "adyen.livePrefix" && !isAdyenLivePrefix(value)) return "invalid";
  if (name === "fraud.preAuthTimeoutMs" && !isFraudPreAuthTimeoutMs(value)) return "invalid";
  // Stripe refuses a session that names an id of another shape, so such a value would stop every checkout of the shop.
  if (name === "stripe.paymentMethodConfiguration" && !isPaymentMethodConfiguration(value)) return "invalid";
  if (URL_SETTINGS.has(name)) {
    const url = value && URL.parse(value);
    if (!(url && (name === "urls.cartUrl" ? isCartUrl(value) : ["http:", "https:"].includes(url.protocol)))) return "invalid";
  }
  return null;
}

/** shipping.rateCarrierIds as a list: the comma-separated ids, empty pieces left out. */
export const rateCarrierIds = (value: string | undefined): string[] => (value ?? "").split(",").map((id) => id.trim()).filter(Boolean);

/** shipping.liveRateTimeoutMs as milliseconds: a stored whole number clamped to 200..3000, else 1500. */
export function liveRateTimeoutMs(value: string | undefined): number {
  const n = value && /^[1-9][0-9]{0,6}$/.test(value) ? Number(value) : LIVE_RATE_TIMEOUT.default;
  return Math.min(LIVE_RATE_TIMEOUT.max, Math.max(LIVE_RATE_TIMEOUT.min, n));
}

/** urls.cartUrl's rule: https, and no user name or password in it. */
export function isCartUrl(value: string): boolean {
  const url = URL.parse(value);
  return Boolean(url && url.protocol === "https:" && !url.username && !url.password);
}

/**
 * The cart address the checkout page links to: urls.cartUrl as a browser reads it, when it keeps isCartUrl's rule and is on the storefront's own
 * origin; else null. Origins are compared after parsing, never as text: `https:\\else.example\bag` is else.example.
 */
export function cartUrlOn(value: string, storefrontUrl: string): string | null {
  const url = URL.parse(value, storefrontUrl);
  if (!url || !isCartUrl(value) || url.origin !== URL.parse(storefrontUrl)?.origin) return null;
  return url.href;
}

/** What GET /settings and GET /settings-pages/:page answer with besides the settings themselves: the stored names the engine does not use, and why. */
export type Ignored = Record<string, "invalid" | "unknown" | "unreadable">;

/** The names in the plain row that are not in use. Those the shop's own columns decide (commerce.*) are not marked: the row's copy never acts. */
export function ignoredInRow(settings: unknown): Ignored {
  const ignored: Ignored = {};
  for (const [name, value] of Object.entries(storedSettings(settings))) {
    if (name.startsWith("commerce.")) continue;
    // A secret's name in the plain row is "unknown" here: it is not a plain setting, and publicSettingsFields never reads it.
    const reason = SECRET_FIELDS.has(name) ? "unknown" : ignoredReason(name, value);
    if (reason) ignored[name] = reason;
  }
  return ignored;
}

/** A key kept for one provider account beside the one in use: read by name where it is needed, never as a setting. */
const archivedKey = (name: string) => [...Object.values(webhookKeyField), MANAGED_KEY_FIELD].some(field => name.startsWith(field + ":"));

/** The names of the shop's sealed secrets that are not in use: the name is no secret, or the value cannot be opened. */
export function ignoredSecrets(orgId: string, rows: readonly { name: string; keyId: string; ciphertext: string }[], deks?: ReadonlyMap<string, Buffer>): Ignored {
  const ignored: Ignored = {};
  for (const row of rows) {
    if (archivedKey(row.name)) continue;
    if (!SECRET_FIELDS.has(row.name)) { ignored[row.name] = "unknown"; continue; }
    try {
      const reason = ignoredReason(row.name, openSecret(orgId, row, deks));
      if (reason) ignored[row.name] = reason;
    } catch { ignored[row.name] = "unreadable"; }
  }
  return ignored;
}

/**
 * The text values of the stored row that are plain settings, for the settings reads: a value that is not text is not shown (the page edits text), a
 * name that is no setting or is a secret is not shown (never a secret's value), and the shop's own columns decide the currency and the tax mode.
 * An address that does not parse is still shown, so the merchant can correct it; `ignoredInRow` marks it.
 */
export function publicSettingsFields(row: { settings: unknown; currency: string; taxMode: string; captureMethod?: string }): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const [name, value] of Object.entries(storedSettings(row.settings))) {
    if (SETTING_FIELDS.has(name) && typeof value === "string") fields[name] = value;
    else if (checkoutBoolean(name) && typeof value === "boolean") fields[name] = String(value);
    else if (name === "checkout.tippingPresets" && Array.isArray(value)) {
      const presets = parseTippingPresets(value);
      if (presets) fields[name] = presets.join(",");
    } else if (name === "checkout.tippingMaxBps" && validBps(value)) fields[name] = String(value);
    else if (name === "checkout.expressWallets" && Array.isArray(value)) {
      const wallets = parseExpressWallets(value);
      if (wallets) fields[name] = wallets.join(",");
    }
  }
  if (row.captureMethod) fields["payments.captureMethod"] = row.captureMethod;
  fields["commerce.currency"] = row.currency;
  fields["commerce.taxMode"] = row.taxMode;
  // Older settings accepted private keys in the publishable field.
  if (!isStripePublishableKey(fields["stripe.publishableKey"])) delete fields["stripe.publishableKey"];
  return fields;
}

/** Read current inputs in one snapshot. Reuse the decoded settings when that snapshot matches. */
export async function loadShopSettings(db: Queryable, orgId: string): Promise<ShopSettings> {
  const rows = await readShopSettings(db, orgId);
  return shopSettingsFrom(db, orgId, rows, await shopDeksFor(db, orgId, sealedOf(rows)));
}

/** The sealed secrets among loadShopSettings' rows. */
export const sealedOf = (rows: readonly ShopSettingsRow[]) => rows.flatMap(({ secret }) => secret ? [secret] : []);

/**
 * The active shop and its settings, read through the pool or an existing tenant transaction. Bound to the shop: under row-level security an
 * unbound read would join no settings and no secrets, and cache that empty snapshot.
 */
export function readShopSettings(db: Queryable, orgId: string): Promise<ShopSettingsRow[]> {
  return withOrg(orgId, () => settingsRead(db, orgId));
}

// Read on every request that is not GraphQL, so it is a named statement: no query builder and, with ARCHWAY_PG_PREPARED=1, no planning per request.
const stripeAccounts = sql`(select json_agg(json_build_object('accountId', p.id, 'merchantAccountId', m.id, 'merchantRef', p.merchant_ref,
        'live', p.live, 'authMode', p.auth_mode, 'provider', p.payment_provider,
        'primary', s.default_payment_provider = 'paypal' and s.default_payment_account_id = p.id,
        'selected', m.active and case when p.payment_provider = 'stripe' then s.stripe_account_id = p.merchant_ref
          else p.retired_at is null and p.accepting and (p.auth_mode = 'byok' or p.charges_enabled) end)
        order by (s.default_payment_account_id = p.id) desc nulls last, (p.retired_at is null) desc, p.live desc, p.id)
      from base.cm__payment_accounts p join base.cm__payment_merchant_accounts m
        on m.org_id = p.org_id and m.provider_account_id = p.id and m.external_ref = p.merchant_ref
      where p.org_id = s.org_id and p.payment_provider in ('stripe', 'paypal')) as "stripeBindings",`;
const settingsQuery = (includeAccounts: boolean) => sql`
  select ss.settings, s.currency, s.capture_method as "captureMethod", s.tax_mode as "taxMode",
    ${includeAccounts ? stripeAccounts : sql``}
    case when k.org_id is not null then json_build_object('name', k.name, 'keyId', k.key_id, 'ciphertext', k.ciphertext) end as secret
  from base.cm__shops s
  left join base.cm__shop_settings ss on ss.org_id = s.org_id
  left join base.cm__shop_secrets k on k.org_id = s.org_id
  where s.org_id = $1 and s.disabled_at is null
  order by k.name`;
const settingsRead = prepared<[orgId: string], ShopSettingsRow>("shop_load_settings", settingsQuery(true));
const shippingSettingsRead = prepared<[orgId: string], ShopSettingsRow>("shop_shipping_settings", settingsQuery(false));

type StripeBinding = Readonly<{
  accountId: string; merchantAccountId: string; merchantRef: string; live: boolean;
  authMode: "byok" | "connect_standard"; selected: boolean;
}>;
type PayPalBinding = Omit<StripeBinding, "authMode"> & { provider: "paypal"; primary: boolean; authMode: "byok" | "oauth_partner" };
const paypalAccounts = new WeakMap<ShopSettings, readonly PayPalBinding[]>();
export const paypalBindings = (settings: ShopSettings) => paypalAccounts.get(settings) ?? [];
const bindings = new WeakMap<ShopSettings, readonly StripeBinding[]>();
export const stripeBindings = (settings: ShopSettings) => bindings.get(settings) ?? [];

/** One row of loadShopSettings' read: the shop's stored settings and columns, beside one of its secrets (null when it has none). */
export type ShopSettingsRow = {
  captureMethod?: string;
  stripeBindings?: ((StripeBinding & { provider?: "stripe" }) | PayPalBinding)[] | null;
  settings: Record<string, string> | null; currency: string; taxMode: "none" | "stripe_tax"; secret: { name: string; keyId: string; ciphertext: string } | null;
};

/**
 * loadShopSettings from its read made elsewhere in the same snapshot (the checkout pages' read, src/checkout/page-data.ts): the same rows, in secret
 * name order, of an enabled shop (none: it throws, as loadShopSettings does), decoded and cached as loadShopSettings decodes and caches them.
 */
export function shopSettingsFrom(db: Queryable, orgId: string, rows: ShopSettingsRow[], deks?: ReadonlyMap<string, Buffer>): ShopSettings {
  if (!rows.length) throw new UserError(404, "Shop not found");
  let cache = caches.get(db);
  if (!cache) caches.set(db, cache = new Map());
  const { settings: stored, currency, taxMode } = rows[0];
  const secrets = sealedOf(rows);
  // The shop's DEKs (shopDeksFor) are inputs too: once they are destroyed, a secret they sealed must not be served from this cache.
  const inputs = { captureMethod: rows[0].captureMethod, stripeBindings: rows[0].stripeBindings, settings: stored, currency, taxMode, secrets, deks: deks && [...deks.keys()].sort() };
  const keyring = secrets.length ? process.env.ARCHWAY_SECRETS_KEY : undefined;
  const cached = cache.get(orgId);
  if (cached && cached.keyring === keyring && isDeepStrictEqual(cached.inputs, inputs)) {
    cache.delete(orgId);
    cache.set(orgId, cached);
    return cached.settings;
  }
  const values: Record<string, unknown> = publicSettingsFields(inputs);
  if (stored?.["checkout.expressWallets"] != null) values["checkout.expressWallets"] = stored["checkout.expressWallets"];
  for (const secret of secrets) {
    if (archivedKey(secret.name)) continue;
    // A secret that cannot be opened (bad ciphertext, a key id the keyring no longer has) reads as unset, like a value that is not text: it must not
    // take down every route of the shop, including the ones that replace it. A key that is missing from the deployment is another fault: it throws.
    try { values[secret.name] = openSecret(orgId, secret, deks); } catch (error) {
      if (!(error instanceof UnreadableSecret)) throw error;
      logger.warn("shop.secret_unreadable", { orgId, name: secret.name });
    }
  }
  if (inputs.stripeBindings?.some(row => row.provider === "paypal" && row.primary)) values["payments.primary"] = "paypal";
  const settings = expandSettings(values);
  if (inputs.stripeBindings) {
    const rows = inputs.stripeBindings.map(row => Object.freeze(row));
    bindings.set(settings, Object.freeze(rows.filter(row => row.provider !== "paypal")));
    paypalAccounts.set(settings, Object.freeze(rows.filter(row => row.provider === "paypal")));
  }
  Object.defineProperty(settings, owner, { value: orgId });
  for (const group of Object.values(settings)) Object.freeze(group);
  Object.freeze(settings);
  cache.delete(orgId);
  cache.set(orgId, { inputs, keyring, settings });
  if (cache.size > 256) cache.delete(cache.keys().next().value!);
  return settings;
}

export const SECRET_FIELDS: ReadonlySet<string> = new Set([
  ...SHIPPING_SECRETS.map(field => "shipping." + field),
  "stripe.secretKey", "stripe.webhookSecret", "email.resendApiKey", "email.resendWebhookSecret", "email.sesWebhookSecret", "email.smtpPassword", "customer.secret",
  "webhooks.storefrontSecret", "webhooks.storefrontProtectionBypass", "webhooks.signingKey",
  "serverEvents.ga4ApiSecret", "serverEvents.metaCapiToken", "serverEvents.tiktokEventsToken", "serverEvents.segmentWriteKey",
  "media.blobToken", "media.s3SecretAccessKey", "media.cloudinaryApiSecret", "media.imgproxyKey", "media.imgproxySalt",
  "paypal.clientSecret", "nmi.securityKey", "nmi.webhookSigningKey", "authorizenet.transactionKey", "authorizenet.signatureKey",
  "braintree.privateKey", "adyen.apiKey", "adyen.hmacKey", "avalara.licenseKey", "anrok.apiKey", "zonos.apiToken",
  "signifyd.apiKey", "nofraud.apiKey", "nofraud.webhookSecret",
]);

export const SETTING_FIELDS: ReadonlySet<string> = new Set([
  ...Object.entries(settingsFromEnv({})).flatMap(([group, fields]) => Object.keys(fields).map(key => group + "." + key)),
  "onlineStore.homePageTitle", "onlineStore.metaDescription", "onlineStore.socialSharingImageUrl",
  "shipping.trackingProvider", "shipping.shipbobChannelId", "shipping.shipbobShippingMethod", "shipping.shipbobEnvironment",
  "shipping.rateProvider", "shipping.rateCarrierIds", "shipping.liveRateTimeoutMs",
  "email.senderName", "email.senderAddress", "commerce.currency", "commerce.taxMode", ...MEDIA_FIELDS.map(field => "media." + field),
].filter(name => !SECRET_FIELDS.has(name)));

/**
 * The settings a set of stored values describe. It never throws: a value that `ignoredReason` names (not text, unknown key, an address that does not
 * parse) reads as unset, so a value that got into the row some other way cannot stop the shop's routes from being built, and the settings page still shows
 * the stored text so the merchant can correct it.
 */
export function expandSettings(values: Record<string, unknown>): ShopSettings {
  const settings = settingsFromEnv({});
  for (const [name, value] of Object.entries(values)) {
    if (ignoredReason(name, value) !== null) continue;
    const [group, field] = name.split(".");
    const fields = settings[group as keyof ShopSettings] as Record<string, unknown>;
    if (name === "braintree.fastlaneEnabled") fields[field] = fastlaneEnabled(value as string);
    else if (checkoutBoolean(name)) fields[field] = value === true || value === "true";
    else if (name === "checkout.tippingPresets") fields[field] = parseTippingPresets(value);
    else if (name === "checkout.tippingMaxBps") fields[field] = Number(value);
    else if (name === "checkout.expressWallets") fields[field] = parseExpressWallets(value);
    else if (name === "landedCost.allowProviderClassification") fields[field] = value === "true";
    else if (name === "landedCost.commitDeadlineHours") fields[field] = Number(value);
    else if (name === "landedCost.ddpCountries") fields[field] = Object.freeze((value as string).split(/, */));
    else if (name === "braintree.fastlaneDomains") fields[field] = Object.freeze(parseFastlaneDomains(value as string)!);
    else if (name === "subscriptions.nonRecurringLineAttributeKeys") fields[field] = parseNonRecurringLineAttributeKeys(value as string).join(",");
    else fields[field] = value;
  }
  if (values["checkout.expressWallets"] != null && !settings.checkout.expressWallets) {
    (settings.checkout as { expressButtonsEnabled: boolean }).expressButtonsEnabled = false;
  }
  if (Object.hasOwn(values, "braintree.fastlaneDomains") && !settings.braintree.fastlaneDomains) {
    // Corrupt stored configuration must not silently switch to a broader set of verified domains.
    (settings.braintree as { fastlaneEnabled: boolean }).fastlaneEnabled = false;
  }
  if (settings.email.senderAddress) {
    const { senderName, senderAddress } = settings.email;
    (settings.email as { from?: string }).from = senderName ? `${senderName} <${senderAddress}>` : senderAddress;
  }
  return settings;
}

/**
 * The deployment's own webhook key, from its environment (ARCHWAY_WEBHOOK_KEY), never a shop's stored `webhooks.signingKey`. Platform apps (GR-19)
 * derive their one shared client secret from it, so every shop signs for a platform app with the same secret and no merchant's key can produce it.
 */
export const deploymentWebhookKey = (env: Record<string, string | undefined> = process.env): string | undefined => env.ARCHWAY_WEBHOOK_KEY || undefined;

export { DEPLOYMENT_ENV, SHOP_ENV } from "./env-vars.ts";
