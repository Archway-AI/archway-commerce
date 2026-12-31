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

/** Variables that decide how one shop behaves. Read only by this folder; everything else asks `shopSettings(orgId)`. */
export const SHOP_ENV: readonly string[] = [
  "STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_SETTLEMENT_CURRENCY", "STRIPE_PAYMENT_METHOD_CONFIGURATION",
  "EMAIL_PROVIDER", "EMAIL_FROM", "RESEND_API_KEY", "RESEND_WEBHOOK_SECRET", "SES_WEBHOOK_SECRET", "EMAIL_BACK_IN_STOCK_DELIVERY", "SMTP_HOST", "SMTP_PORT", "SMTP_SECURITY", "SMTP_USER", "SMTP_PASSWORD",
  "ARCHWAY_PUBLIC_URL", "ARCHWAY_STOREFRONT_URL", "STOREFRONT_ORIGIN", "ARCHWAY_SHOP_DOMAIN", "ARCHWAY_CHECKOUT_URL", "ARCHWAY_CART_URL",
  "CHECKOUT_UI", "CHECKOUT_SHIPPING_COUNTRIES", "APPLE_PAY_DOMAIN_ASSOCIATION", "CHECKOUT_ADDRESS_AUTOCOMPLETE",
  "ARCHWAY_CUSTOMER_SECRET",
  "ARCHWAY_STOREFRONT_WEBHOOK_URL", "SHOPIFY_WEBHOOK_SECRET", "ARCHWAY_STOREFRONT_PROTECTION_BYPASS", "ARCHWAY_WEBHOOK_KEY",
  "ABANDONED_CHECKOUT_AFTER_HOURS",
  "GA4_MEASUREMENT_ID", "GA4_API_SECRET", "META_PIXEL_ID", "META_CAPI_TOKEN", "TIKTOK_PIXEL_CODE", "TIKTOK_EVENTS_TOKEN", "SEGMENT_WRITE_KEY",
  "PAYMENTS_PRIMARY_PROVIDER", "PAYMENTS_CAPTURE_METHOD", "PAYMENTS_WALLET_PROVIDER", "TAX_PROVIDER",
  "SUBSCRIPTIONS_BILLING_AUTHORITY", "SUBSCRIPTIONS_PORTAL_URL", "SUBSCRIPTIONS_NON_RECURRING_LINE_ATTRIBUTES",
  "AVALARA_ACCOUNT_ID", "AVALARA_LICENSE_KEY", "AVALARA_COMPANY_CODE", "AVALARA_ENVIRONMENT",
  "ZONOS_API_TOKEN", "ZONOS_ACCOUNT_NUMBER", "ZONOS_ENVIRONMENT",
  "ANROK_API_KEY", "ANROK_ENVIRONMENT",
  "SIGNIFYD_API_KEY", "SIGNIFYD_ENVIRONMENT", "NOFRAUD_API_KEY", "NOFRAUD_WEBHOOK_SECRET", "NOFRAUD_ENVIRONMENT",
  "FRAUD_PROVIDER", "FRAUD_HOLD_UNTIL_DECISION", "FRAUD_PRE_AUTH_ENABLED", "FRAUD_PRE_AUTH_TIMEOUT_MS", "FRAUD_PRE_AUTH_REVIEW",
  "FRAUD_PRE_AUTH_FAIL_MODE", "FRAUD_DECLINE_ACTION",
  "BRAINTREE_THREE_D_SECURE", "BRAINTREE_FASTLANE_ENABLED", "BRAINTREE_FASTLANE_DOMAINS", "BRAINTREE_VENMO_PROFILE_ID",
  "BRAINTREE_MERCHANT_ID", "BRAINTREE_MERCHANT_ACCOUNT_ID", "BRAINTREE_PUBLIC_KEY", "BRAINTREE_PRIVATE_KEY", "BRAINTREE_ENVIRONMENT",
  "NMI_SECURITY_KEY", "NMI_TOKENIZATION_KEY", "NMI_WEBHOOK_SIGNING_KEY", "NMI_ENVIRONMENT",
  "AUTHORIZENET_API_LOGIN_ID", "AUTHORIZENET_TRANSACTION_KEY", "AUTHORIZENET_CLIENT_KEY", "AUTHORIZENET_SIGNATURE_KEY", "AUTHORIZENET_ENVIRONMENT",
  "ADYEN_MERCHANT_ACCOUNT", "ADYEN_CLIENT_KEY", "ADYEN_API_KEY", "ADYEN_HMAC_KEY", "ADYEN_ENVIRONMENT", "ADYEN_LIVE_PREFIX",
];

/**
 * The deployment's own webhook key, from its environment (ARCHWAY_WEBHOOK_KEY), never a shop's stored `webhooks.signingKey`. Platform apps (GR-19)
 * derive their one shared client secret from it, so every shop signs for a platform app with the same secret and no merchant's key can produce it.
 */
export const deploymentWebhookKey = (env: Record<string, string | undefined> = process.env): string | undefined => env.ARCHWAY_WEBHOOK_KEY || undefined;

/** Variables that are the same for every shop on a deployment, with the reason. These may be read anywhere. */
export const DEPLOYMENT_ENV: Readonly<Record<string, string>> = {
  ARCHWAY_3DS_CHALLENGE_ORIGIN: "dedicated cross-origin 3DS2 challenge host shared by all shops",
  ARCHWAY_3DS_GRANT_SECRET: "3DS2 grant signing secret shared by checkout and challenge workers across the deployment",
  ARCHWAY_ADMIN_SESSION_SECRET: "deployment signing secret for engine Admin sessions",
  ARCHWAY_REQUIRE_TENANT_RLS: "startup requirement for the database role and forced tenant policies",
  ARCHWAY_SECRETS_KEY: "deployment encryption key or keyring for per-shop secrets",
  ARCHWAY_SHOP_DEK_ENABLED: "seal every shop's new secrets under its own data encryption key only when true (db/0850); off by default",
  ARCHWAY_CONSOLE_OIDC_ENABLED: "enable Console token exchange only when true",
  ARCHWAY_CONSOLE_OIDC_ISSUER: "trusted issuer origin for Console access tokens",
  ARCHWAY_CONSOLE_OIDC_AUDIENCE: "registered resource for Console access tokens",
  ARCHWAY_CONSOLE_OIDC_JWKS_URL: "optional key set URL on the Console issuer origin",
  ARCHWAY_CONSOLE_OIDC_STORE_BINDINGS_JSON: "Console organization and store pairs bound to shop org IDs",
  ARCHWAY_PLATFORM_ADMIN_KEY: "separate credential for the platform shop lifecycle",
  ARCHWAY_RESERVED_DOMAIN_SUFFIXES: "DNS suffixes reserved by the deployment and unavailable to custom domains",
  ARCHWAY_TLS_ASK_TOKEN: "the deployment credential for the TLS proxy's hostname check",
  ARCHWAY_CANONICAL_SHOP_DOMAIN_SUFFIX: "the DNS zone the platform mints every new shop's permanent domain under (<handle>.<suffix>, GR-21); default myshopify.com",
  DATABASE_URL: "the one database every shop lives in",
  PGBOUNCER_PORT: "loopback listener port for the transaction pooling verification script",
  PGBOUNCER_BIN: "PgBouncer executable for the transaction pooling verification script",
  ARCHWAY_PG_PREPARED: "the deployment's database connections opt into named PostgreSQL statements together",
  ARCHWAY_PG_PGBOUNCER_TRANSACTION: "the shared database pool's transaction mode disables statement names for every shop",
  MOCKSHOP_SNAPSHOT: "seed script and test fixtures only: a recorded catalog file that replaces the network fetch; no shop reads it",
  CLOUDINARY_MAP_PATH: "optional path to a demo catalog image mapping file for local seed and conformance scripts; no shop reads it",
  PGHOST: "migration tooling only (scripts/lib/database-url.ts): the host the PostgreSQL driver falls back to when a database URL names none, read so the pooled-host refusal sees the host the driver will use; no shop reads it",
  PG_CONTAINER: "schema snapshot and test tooling only (scripts/db-schema-snapshot.ts, src/db/schema.test.ts): optional Docker Postgres 18 container name to run pg_dump inside; no shop reads it",
  ARCHWAY_DB_APP_USER: "least-privilege bootstrap tooling only (scripts/db-bootstrap-runtime.ts): non-superuser NOBYPASSRLS PostgreSQL runtime login provisioned for the app; no shop reads it",
  ARCHWAY_DB_APP_PASSWORD: "least-privilege bootstrap tooling only (scripts/db-bootstrap-runtime.ts): password set on the non-superuser NOBYPASSRLS runtime login; no shop reads it",
  TEST_CONCURRENCY: "test runner only (scripts/test.ts): how many test files run at once; no shop reads it",
  TEST_TIMING_OUT: "test runner only (scripts/test.ts, scripts/lib/test-timing-reporter.mjs): output path for per-file test duration JSON; no shop reads it",
  TEST_APP_ROLE: "test runs only (src/db/test-app-role.ts, set by scripts/test-restricted-role.ts): run app code in tests as a NOSUPERUSER NOBYPASSRLS role; no shop reads it",
  TEST_DB_UTF8: "test templates only (scripts/lib/test-templates.ts): build the test database template as UTF8 with an ICU locale; no shop reads it",
  TEST_MIGRATION_OVERRIDE: "test templates only (scripts/lib/test-templates.ts, set by scripts/money-mutate.ts): a migration file to apply instead of the tracked one while a mutation is tested; no shop reads it",
  DEBUG: "process-wide debug namespaces, refused during Stripe verification to keep credentials and hosted URLs private",
  PWDEBUG: "Playwright inspection mode, refused during Stripe verification to avoid recording checkout details",
  NODE_DEBUG: "Node diagnostic logging, refused during Stripe verification to keep request details private",
  NODE_TLS_REJECT_UNAUTHORIZED: "process-wide TLS verification, which the Stripe rehearsal requires",
  CHROMIUM_PATH: "verification CLI only (scripts/verify): the browser the ui suite drives; no shop reads it",
  ENGINE_PORT: "verification CLI only (scripts/verify/ui-family.ts): the port of a local e2e engine; no shop reads it",
  ADMIN_PORT: "verification CLI only (scripts/verify/ui-family.ts): the port of a local admin dev server; no shop reads it",
  E2E_WORK_DIR: "verification CLI only (scripts/verify/ui-family.ts): where one e2e family run keeps its files; no shop reads it",
  E2E_FIXTURE_FILE: "verification CLI only (scripts/verify/ui-family.ts): the file a local e2e engine writes its fixture to; no shop reads it",
  CHAOS_STRIPE_TARGET: "verification CLI only (scripts/verify/chaos): the loopback Toxiproxy listener a chaos engine's Stripe TLS connections are redirected to; no shop reads it",
  CHAOS_STRIPE_CA: "verification CLI only (scripts/verify/chaos): the certificate of the local Stripe stand-in a chaos engine trusts; no shop reads it",
  CHAOS_ANSWER_MS: "verification CLI only (scripts/verify/chaos): how long a chaos scenario waits for the engine's answer; no shop reads it",
  DATABASE_URL_UNPOOLED: "migrations connect straight to that database",
  DATABASE_POOL_MAX: "connection pool of this process",
  DATABASE_STATEMENT_TIMEOUT_MS: "database timeout of this process (read by name in src/db/client.ts)",
  DATABASE_IDLE_IN_TRANSACTION_TIMEOUT_MS: "database timeout of this process",
  DATABASE_LOCK_TIMEOUT_MS: "database timeout of this process",
  ERASURE_LOCK_WAIT_MS: "how long an erasure waits for the erasure ahead of it (the lock is one per shop, the wait is a property of this process)",
  PORT: "where this process listens",
  ARCHWAY_TENANT_RATE_LIMIT_RPM: "the per-shop request refill rate in each worker",
  ARCHWAY_TENANT_RATE_LIMIT_BURST: "the request burst each worker allows per shop",
  ARCHWAY_STOREFRONT_CACHE_DOMAINS: "set to 0 to use one version per shop for cached Storefront responses",
  ARCHWAY_STOREFRONT_CACHE: "each worker can reuse public catalog responses for all shops, keyed by tenant and catalog version",
  ARCHWAY_STRIPE_REPLAY_INTERVAL_MS: "standalone Stripe replay interval in milliseconds (0 disables the timer)",
  ARCHWAY_WORKERS: "how many processes serve `node src/server.ts` (src/ops/workers.ts); the processes serve every shop alike",
  ARCHWAY_WORKER_POOL_MAX: "the pool size a worker process is started with, set by its primary (src/ops/workers.ts), not by an operator",
  ARCHWAY_DB_CONNECTIONS_MAX: "the most database connections all worker processes may hold together (src/ops/workers.ts)",
  ARCHWAY_SHUTDOWN_TIMEOUT_MS: "how long a worker process may take to finish its requests on SIGTERM (src/ops/workers.ts)",
  CRON_SECRET: "authenticates the scheduler that calls every shop's jobs; no shop owns it",
  COMMERCE_API_URL: "self-hosted scheduler only (scripts/docker-cron.ts): the engine whose job routes it calls for every shop; no shop reads it",
  CRON_TIMEOUT_MS: "self-hosted scheduler only (scripts/docker-cron.ts): how long it waits for one job route; no shop reads it",
  ARCHWAY_ADMIN_TOKEN: "one shared secret for scripts and CI, bound to the one shop ARCHWAY_ADMIN_TOKEN_ORG names; it stands for no person. Shop staff use per-org keys",
  ARCHWAY_ADMIN_TOKEN_ORG: "which one shop the deployment's shared admin token works in",
  ARCHWAY_ADMIN_TOKEN_WRITES: "whether the deployment's shared admin token may write (as staff) in its one shop",
  ARCHWAY_SERVER_TIMING: "opts loadtest, staging and test deployments into checkout and order timing",
  ARCHWAY_ENV: "names the deployment (production, preview, local), not a shop",
  VERCEL: "the host runtime",
  VERCEL_ENV: "the host runtime's environment name",
  ARCHWAY_ALLOW_ENVIRONMENT_MIGRATION: "an operator's switch while moving the deployment between hosts or environments; it accepts provider events tagged for the old one",
  ARCHWAY_DEV_ASSUME_CONSENT: "a development switch for the deployment (no consent banner yet); refused on a live deployment (src/ops/deployment.ts)",
  NODE_ENV: "the runtime mode of this process (production or not), set by the hosting",
  TRUST_PROXY: "whether this process sits behind a proxy whose forwarded address can be trusted; a fact of the hosting, not of a shop",
  TRUST_PROXY_HOPS: "number of trusted reverse-proxy hops appending to x-forwarded-for (1..16, default 1); a fact of the hosting, not of a shop",
  SERVER_EVENTS_LIVE: "the deployment's switch from dry-run to sending server-side events (src/serverevents/port.ts); a shop turns a platform on with its credentials",
  SERVER_EVENTS_DRY_RUN: "forces the server-side events dry-run for the whole deployment, whatever SERVER_EVENTS_LIVE says (src/serverevents/port.ts)",
  UPSTASH_REDIS_REST_URL: "the shared store the rate limiters count in, for every shop's callers",
  UPSTASH_REDIS_REST_TOKEN: "the credential of that shared store",
  ARCHWAY_LOADTEST_FAKE_STRIPE: "isolates the entire load-test deployment from Stripe",
  ARCHWAY_FAKE_STRIPE_URL: "the simulator origin shared by the load-test deployment",
  ARCHWAY_PAYPAL_PARTNER_ENABLED: "deployment rollout of PayPal Partner Referrals",
  PAYPAL_PARTNER_REDIRECT_URI: "registered redirect URL for the platform's PayPal partner app",
  PAYPAL_PARTNER_BN_CODE: "PayPal attribution for the platform's partner app",
  ARCHWAY_STRIPE_CONNECT_ENABLED: "deployment rollout of Stripe Connect Standard",
  ARCHWAY_ADMIN_ORIGIN: "trusted origin of the deployed Admin",
  STRIPE_CONNECT_REDIRECT_URI: "registered OAuth callback for the platform",
  STRIPE_CONNECT_APPLE_PAY_DOMAIN_ASSOCIATION: "platform association file shared by verified Connect domains",
  STRIPE_CONNECT_WEBHOOK_SECRET: "platform signing key for the combined Connect endpoint",
  STRIPE_CONNECT_TEST_WEBHOOK_SECRET: "platform signing key for the test Connect endpoint",
  STRIPE_CONNECT_LIVE_WEBHOOK_SECRET: "platform signing key for the live Connect endpoint",
  STRIPE_CONNECT_TEST_CLIENT_ID: "test Connect platform OAuth application",
  STRIPE_CONNECT_LIVE_CLIENT_ID: "live Connect platform OAuth application",
  STRIPE_PLATFORM_TEST_SECRET_KEY: "test platform API key for Connect",
  STRIPE_PLATFORM_LIVE_SECRET_KEY: "live platform API key for Connect",
  STRIPE_PLATFORM_TEST_PUBLISHABLE_KEY: "test platform Stripe.js key for Connect",
  STRIPE_PLATFORM_LIVE_PUBLISHABLE_KEY: "live platform Stripe.js key for Connect",
  ARCHWAY_SHIPPING_ENABLED: "deployment rollout of Archway Shipping's managed label accounts, enabled only by 1; off stops new accounts, not shops already using one",
  ARCHWAY_SHIPPING_PROVIDER: "who the platform's managed label accounts are with (easypost, the default)",
  ARCHWAY_SHIPPING_PLATFORM_KEY: "the platform's own label provider key, which opens a shop's managed account; a shop's labels use the key sealed for that shop",
  ARCHWAY_SHIPPING_WEBHOOK_SECRET: "platform signing key for the managed shipping webhook",
  ARCHWAY_SHIPPING_CARRIER_IDS: "the platform's negotiated carrier accounts, comma separated, for a shop on managed shipping that names none of its own",
  ARCHWAY_SHIPPING_MARKUP_BPS: "the platform's label markup in basis points, copied to a managed account when it is opened; charged only where the platform pays for the postage",
  FULFILLMENT_FORCE_STUB: "deployment-wide shadow-soak fence forcing StubFulfillmentProvider and disabling live 3PL, rate, label and carrier tracking adapters when 1 or true",
  WEBHOOKS_SHADOW_SINK_URL: "deployment-wide shadow-soak sink base URL that intercepts and rewrites all outbound subscriber webhook and storefront outbox deliveries",
  ARCHWAY_ALLOW_LIVE_PAYMENTS: "deployment-wide live payment permission, enabled only by 1",
  ARCHWAY_ALLOW_LIVE_STRIPE: "legacy Stripe-only permission when ARCHWAY_ALLOW_LIVE_PAYMENTS is unset",
  ARCHWAY_ENABLE_PLAYGROUND: "enables the built-in GET /playground GraphQL explorer in production when set to 1",
  ARCHWAY_ENABLE_EXPERIMENTAL_ADAPTERS: "deployment-wide opt-in for experimental BYOK preview adapters (Adyen, NMI, Authorize.Net, Avalara, Anrok, Zonos, Signifyd, NoFraud); off by default",
  ARCHWAY_ACP_TEST_VAULT: "a deployment-level test switch: it turns on the stand-in card vault for ACP delegated payment in a test-mode deployment; off by default and never on with a live Stripe key, whichever shop",
  EMAIL_ALLOWED_RECIPIENTS: "a deployment-level safety rail outside production: a test deployment never mails real shoppers, whichever shop",
  ARCHWAY_WEBHOOKS_ALLOW_HTTP: "a deployment-level test switch that lets webhook subscriptions name a private host",
  ARCHWAY_GOVERNANCE: "wires this deployment to the system that decides governed writes; the same for every shop",
  BASE_API_URL: "that system's address, for the deployment",
  BASE_AGENT_KEY: "that system's credential, for the deployment",
  PRESSURE_PORT: "port of the pressure test",
  ARCHWAY_MEDIA_STORAGE: "the deployment's default media storage, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  BLOB_READ_WRITE_TOKEN: "the deployment's default media storage, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_MEDIA_S3_ENDPOINT: "the deployment's default media storage, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_MEDIA_S3_REGION: "the deployment's default media storage, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_MEDIA_S3_BUCKET: "the deployment's default media storage, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_MEDIA_S3_PRIVATE_BUCKET: "optional separate S3 bucket for private objects (digital downloads, bulk operations, backups) when using deployment S3 media storage (src/storage/config.ts)",
  ARCHWAY_MEDIA_S3_FORCE_PATH_STYLE: "the deployment's default media storage, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_MEDIA_S3_PUBLIC_URL: "the deployment's default media storage, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_MEDIA_S3_PROXY: "serve deployment S3 public media through GET /media/:orgId/:filename so the backing bucket can stay private (src/storage/config.ts)",
  ARCHWAY_MEDIA_S3_ACCESS_KEY_ID: "the deployment's default media storage, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_MEDIA_S3_SECRET_ACCESS_KEY: "the deployment's default media storage, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_MEDIA_CLOUDINARY_CLOUD_NAME: "the deployment's default media storage, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_MEDIA_CLOUDINARY_API_KEY: "the deployment's default media storage, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_MEDIA_CLOUDINARY_API_SECRET: "the deployment's default media storage, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_MEDIA_CLOUDINARY_FOLDER: "the deployment's default media storage, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_IMAGE_TRANSFORM: "the deployment's default image transform, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_IMAGE_CLOUDFLARE_ZONE_URL: "the deployment's default image transform, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_IMGPROXY_URL: "the deployment's default image transform, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_IMGPROXY_KEY: "the deployment's default image transform, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_IMGPROXY_SALT: "the deployment's default image transform, for a shop that has not chosen its own in media settings (src/storage/config.ts)",
  ARCHWAY_IMAGE_AUTO_FORMAT: "the deployment's image delivery policy: every shop's transformed URLs let the CDN negotiate AVIF/WebP (src/storage/config.ts)",
  ARCHWAY_IMAGE_SNAP_WIDTHS: "the deployment's image delivery policy: every shop's transformed widths snap up to shared CDN cache buckets (src/storage/config.ts)",
  ARCHWAY_MEDIA_DIR: "the local disk directory of the local storage adapter on this machine (src/storage/config.ts)",
  ARCHWAY_MEDIA_ORIGINS: "optional: comma-separated https origins that serve the deployment's media files, so the printable packing slip may load images from them and from nowhere else (src/storage/config.ts, apps/admin/src/lib/csp.ts); the same for every shop",
  PROD_API_URL: "external uptime monitor only (scripts/prod-health-check.ts): production engine origin whose /health and sealed /internal/ops/health are checked",
  PROD_ADMIN_URL: "external uptime monitor only (scripts/prod-health-check.ts): optional production admin origin whose /api/health is checked",
  PROD_EXTRA_HEALTH_URLS: "external uptime monitor only (scripts/prod-health-check.ts): optional comma-separated extra health endpoints checked alongside production commerce",
  ARCHWAY_OPS_ALERT_WEBHOOK_URL: "optional deployment-wide public HTTPS incoming webhook URL receiving rate-limited zero-PII 5xx and health-poller alerts (src/ops/alerts.ts)",
  ARCHWAY_OPS_SLACK_BOT_TOKEN: "optional deployment-wide Slack bot token (chat:write) used with ARCHWAY_OPS_SLACK_CHANNEL for zero-PII 5xx and health-poller alerts (src/ops/alerts.ts)",
  ARCHWAY_OPS_SLACK_CHANNEL: "optional deployment-wide Slack channel id or name paired with ARCHWAY_OPS_SLACK_BOT_TOKEN for ops alerts (src/ops/alerts.ts)",
};
