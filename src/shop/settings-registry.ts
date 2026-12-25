// The one registry of Settings (Mike, 7 Dec: the settings split). Every Settings page is in SETTINGS_PAGES, in the order the Settings index lists it:
// Shopify's store settings first (parity: Shopify's names and order, merchant language, no provider plumbing), then "Archway Commerce" (platform:
// what Shopify does not have because Shopify hosts it). Every shop setting of src/shop/settings.ts names the one page that shows it, and so its group.
// src/shop/settings-registry.test.ts fails when a setting or a settings route is untagged, when a parity page's read shows a platform setting,
// and when any read shows a secret.
import type { ShopSettings } from "./settings.ts";
import { SECRET_FIELDS } from "./settings.ts";

export type SettingsGroup = "parity" | "platform";

/** `group.field` for every field of ShopSettings: adding a field to the type without tagging it below does not compile. */
export type SettingName = { [G in keyof ShopSettings]: `${G}.${Extract<keyof ShopSettings[G], string>}` }[keyof ShopSettings];

export type FieldInput = "text" | "url" | "secret" | readonly { value: string; label: string }[];
/** A field as a platform page shows it. A secret is write-only: the page says whether it is set and offers to replace it. */
export type FieldSpec = { name: SettingName; label: string; help?: string; input: FieldInput };
/** A card of a platform page. `when` shows it only while one of those settings has one of those values (an S3 card while storage is s3). */
export type SectionSpec = { title: string; description?: string; when?: readonly { name: SettingName; is: readonly string[] }[]; fields: readonly FieldSpec[] };

export type SettingsPage = {
  id: string;
  group: SettingsGroup;
  title: string;
  hint: string;
  /** Where the admin shows it; null while the page does not exist yet (the index says "Not available yet"). */
  href: string | null;
  /** The admin routes under /settings this page owns besides its href (its sub-pages are covered by the href itself). */
  routes?: readonly string[];
  /** The engine reads (GET, under /admin/v1/orgs/:orgId) the page makes. */
  reads: readonly string[];
  /** Only an owner sees it on the index. */
  ownerOnly?: boolean;
  /** Platform settings a parity read shows a value derived from, with the reason: the departure is written here, not hidden. */
  derives?: Readonly<Partial<Record<SettingName, string>>>;
  /** A platform page's cards. Every setting tagged with the page is in exactly one of them. */
  sections?: readonly SectionSpec[];
};

const opts = (...pairs: [string, string][]) => pairs.map(([value, label]) => ({ value, label }));
const SELF = (id: string) => `/settings-pages/${id}`;

const domainSources = {
  "urls.storefrontUrl": "The primary domain is the host of the storefront URL.",
  "urls.publicUrl": "The DNS record uses the public engine host.",
} as const;

/** Every Settings page, in the index's order. Parity pages follow Shopify's Settings list. */
export const SETTINGS_PAGES = [
  // ---- Store settings (Shopify parity) --------------------------------------------------------------------------------------------------------
  { id: "general", group: "parity", title: "General", hint: "Store details, address, units and order numbers", href: "/settings/general", routes: ["/settings/organization"], reads: ["/shop", SELF("general")] },
  { id: "users", group: "parity", title: "Users and permissions", hint: "Staff and their access", href: "/keys", reads: [], ownerOnly: true },
  { id: "plan", group: "parity", title: "Plan", hint: "Store subscription plan", href: "/settings/plan", reads: ["/billing"], ownerOnly: true },
  { id: "billing", group: "parity", title: "Billing", hint: "Store bills and billing profile", href: "/settings/billing", reads: ["/billing"], ownerOnly: true },
  { id: "payments", group: "parity", title: "Payments", hint: "Payment methods, capture and provider status", href: "/settings/payments", reads: ["/payments"] },
  { id: "payouts", group: "parity", title: "Payouts", hint: "Partner earnings and payout method", href: "/settings/payouts", reads: ["/finance/summary", "/finance/payouts?limit=5", "/payments"], ownerOnly: true },
  { id: "partner-billing", group: "parity", title: "Partner billing", hint: "Partner invoices and billing details", href: "/settings/partner-billing", reads: ["/billing"], ownerOnly: true },
  { id: "checkout", group: "parity", title: "Checkout", hint: "Contact and delivery fields, marketing choices, order actions and the checkout theme", href: "/settings/checkout", reads: ["/checkout-settings", "/checkout-theme", "/checkout-blocks", SELF("checkout")] },
  { id: "customer-accounts", group: "parity", title: "Customer accounts", hint: "Whether customers sign in", href: "/settings/customer-accounts", reads: ["/customer-account/settings"] },
  { id: "shipping", group: "parity", title: "Shipping and delivery", hint: "Shipping zones and rates", href: "/settings#shipping", routes: ["/settings/shipping", "/settings/local-delivery", "/settings/packing-slips"], reads: ["/shipping", SELF("shipping")] },
  { id: "taxes", group: "parity", title: "Taxes and duties", hint: "How tax is calculated at checkout", href: "/settings#tax", routes: ["/settings/taxes"], reads: ["/tax", SELF("taxes")], derives: { "tax.provider": "Identify an external tax engine so merchants can manage its credentials on the platform page." } },
  { id: "locations", group: "parity", title: "Locations", hint: "Where you stock and fulfill orders", href: "/settings/locations", reads: ["/locations?first=20"] },
  { id: "markets", group: "parity", title: "Markets", hint: "Countries, currencies and prices", href: "/markets", reads: [] },
  { id: "apps", group: "parity", title: "Apps and sales channels", hint: "Apps made for this store, their access and installs", href: "/settings/apps", reads: ["/apps"] },
  { id: "bulk-operations", group: "parity", title: "Bulk operations", hint: "Bulk queries and mutations apps and keys ran, and their results", href: "/settings/bulk-operations", reads: ["/bulk-operations?limit=50"] },
  { id: "sales-channels", group: "parity", title: "Sales channels", hint: "Online store and sales channels", href: "/settings/sales-channels", reads: ["/domains?view=summary", SELF("sales-channels")], derives: domainSources },
  {
    id: "domains", group: "parity", title: "Domains", hint: "Your store's addresses", href: "/settings/domains", reads: ["/domains", SELF("domains")],
    derives: domainSources,
  },
  { id: "customer-events", group: "parity", title: "Customer events", hint: "Pixels that see what shoppers do", href: "/settings/customer-events", reads: ["/customer-events", "/custom-pixels"] },
  { id: "brand", group: "parity", title: "Brand", hint: "Brand slogan and description", href: "/settings#brand", reads: ["/shop"] },
  { id: "notifications", group: "parity", title: "Notifications", hint: "Sender email, customer and staff notifications, webhooks", href: "/settings/notifications", reads: [SELF("general"), "/shop/details", "/webhooks"] },
  { id: "custom-data", group: "parity", title: "Custom data", hint: "Metafield and metaobject definitions", href: "/settings/custom-data", reads: ["/metafield-definitions", "/metaobject-definitions"] },
  { id: "languages", group: "parity", title: "Languages", hint: "Storefront languages by market", href: "/settings/languages", reads: ["/markets?first=20"] },
  { id: "customer-privacy", group: "parity", title: "Customer privacy", hint: "Privacy settings and customer data requests", href: "/settings/customer-privacy", reads: ["/policies"] },
  { id: "return-policy", group: "parity", title: "Return rules", hint: "The return window, who pays shipping and the restocking fee", href: "/settings/return-policy", reads: ["/return-policy"] },
  { id: "policies", group: "parity", title: "Policies", hint: "Refund, privacy, shipping and other legal pages", href: "/settings/policies", reads: ["/policies"] },

  // ---- Archway Commerce (platform) -------------------------------------------------------------------------------------------------------------
  {
    id: "media", group: "platform", title: "Media", hint: "Where uploads are stored and how images are resized", href: "/settings/archway/media", reads: [SELF("media")],
    sections: [
      { title: "Storage", description: "Where product images and files are kept. Unset uses this deployment's default.", fields: [
        { name: "media.storage", label: "Storage", input: opts(["local", "Local disk (this machine only)"], ["vercel_blob", "Vercel Blob"], ["s3", "S3-compatible (AWS S3, Cloudflare R2, SeaweedFS)"], ["cloudinary", "Cloudinary"]) },
      ] },
      { title: "Vercel Blob", when: [{ name: "media.storage", is: ["vercel_blob"] }], fields: [
        { name: "media.blobToken", label: "Read-write token", input: "secret" },
      ] },
      { title: "S3-compatible storage", when: [{ name: "media.storage", is: ["s3"] }], fields: [
        { name: "media.s3Endpoint", label: "Endpoint", help: "Leave empty for AWS S3.", input: "url" },
        { name: "media.s3Region", label: "Region", input: "text" },
        { name: "media.s3Bucket", label: "Bucket", input: "text" },
        { name: "media.s3ForcePathStyle", label: "Path-style URLs", help: "Needed by SeaweedFS, Garage and MinIO.", input: opts(["false", "No"], ["true", "Yes"]) },
        { name: "media.s3PublicUrl", label: "Public URL", help: "Where the bucket's objects are public, such as an R2 custom domain.", input: "url" },
        { name: "media.s3AccessKeyId", label: "Access key ID", input: "text" },
        { name: "media.s3SecretAccessKey", label: "Secret access key", input: "secret" },
      ] },
      { title: "Cloudinary", when: [{ name: "media.storage", is: ["cloudinary"] }, { name: "media.transform", is: ["cloudinary"] }], fields: [
        { name: "media.cloudinaryCloudName", label: "Cloud name", input: "text" },
        { name: "media.cloudinaryApiKey", label: "API key", input: "text" },
        { name: "media.cloudinaryApiSecret", label: "API secret", input: "secret" },
        { name: "media.cloudinaryFolder", label: "Folder", input: "text" },
      ] },
      { title: "Image delivery", description: "How resized images are made for the storefront.", fields: [
        { name: "media.transform", label: "Image delivery", input: opts(["none", "None (original images)"], ["cloudflare", "Cloudflare Images"], ["cloudinary", "Cloudinary"], ["imgproxy", "imgproxy"]) },
      ] },
      { title: "Cloudflare", when: [{ name: "media.transform", is: ["cloudflare"] }], fields: [
        { name: "media.cloudflareZoneUrl", label: "Zone URL", help: "The origin with image transformations on, such as https://shop.example.com.", input: "url" },
      ] },
      { title: "imgproxy", when: [{ name: "media.transform", is: ["imgproxy"] }], fields: [
        { name: "media.imgproxyUrl", label: "imgproxy URL", input: "url" },
        { name: "media.imgproxyKey", label: "Signing key", help: "Hex, as IMGPROXY_KEY.", input: "secret" },
        { name: "media.imgproxySalt", label: "Signing salt", help: "Hex, as IMGPROXY_SALT.", input: "secret" },
      ] },
    ],
  },
  {
    id: "shipping-providers", group: "platform", title: "Shipping providers", hint: "Shipment tracking, live carrier rates and fulfilment provider credentials", href: "/settings/archway/shipping-providers", reads: [SELF("shipping-providers")],
    sections: [
      { title: "Shipment tracking", fields: [
        { name: "shipping.trackingProvider", label: "Tracking provider", input: opts(["none", "None"], ["archway_shipping", "Archway Shipping"], ["shipengine", "ShipEngine"], ["easypost", "EasyPost"]) },
      ] },
      { title: "Live carrier rates", description: "Checkout asks the provider for rates with its API key below, and uses your own shipping zones and rates when the provider is slow, down or has no rate for the parcel.", fields: [
        { name: "shipping.rateProvider", label: "Rate provider", input: opts(["none", "None"], ["archway_shipping", "Archway Shipping"], ["shipengine", "ShipEngine"], ["easypost", "EasyPost"]) },
        { name: "shipping.rateCarrierIds", label: "Carrier account ids", help: "Comma separated, at most 20. ShipEngine needs at least one; EasyPost uses every account on the key when empty.", input: "text" },
        { name: "shipping.liveRateTimeoutMs", label: "Wait for rates (ms)", help: "200 to 3000; 1500 when empty.", input: "text" },
      ] },
      { title: "ShipEngine", description: "Polling uses your API key. Direct RSA-SHA256 verification is not yet supported. Use a relay to verify ShipEngine’s signature, sign the raw body with your webhook secret, and send the HMAC-SHA256 in x-archway-shipping-signature.", when: [{ name: "shipping.trackingProvider", is: ["shipengine"] }, { name: "shipping.rateProvider", is: ["shipengine"] }], fields: [
        { name: "shipping.shipengineApiKey", label: "API key", input: "secret" },
        { name: "shipping.shipengineWebhookSecret", label: "Webhook signing secret", input: "secret" },
      ] },
      { title: "EasyPost", description: "Polling looks up existing trackers in your EasyPost account.", when: [{ name: "shipping.trackingProvider", is: ["easypost"] }, { name: "shipping.rateProvider", is: ["easypost"] }], fields: [
        { name: "shipping.easypostApiKey", label: "API key", input: "secret" },
        { name: "shipping.easypostWebhookSecret", label: "Webhook signing secret", input: "secret" },
      ] },
      { title: "Archway Shipping", description: "Pre-negotiated carrier rates on an account Archway opens for the shop. Enable or disable it in Settings > Shipping and delivery.", when: [{ name: "shipping.trackingProvider", is: ["archway_shipping"] }, { name: "shipping.rateProvider", is: ["archway_shipping"] }], fields: [
        { name: "shipping.archwayManagedApiKey", label: "Managed account key", help: "Sealed when Archway Shipping is enabled. It cannot be entered here.", input: "secret" },
      ] },
      { title: "ShipBob", description: "Fulfilments with the provider shipbob go to ShipBob with your API token. Point ShipBob's webhooks at /webhooks/shipping/shipbob/<shop id>; each delivery is checked against your webhook signing secret.", fields: [
        { name: "shipping.shipbobToken", label: "API token", input: "secret" },
        { name: "shipping.shipbobChannelId", label: "Channel id", help: "Only when your token reaches more than one channel.", input: "text" },
        { name: "shipping.shipbobShippingMethod", label: "Shipping method", help: "Standard when empty.", input: "text" },
        { name: "shipping.shipbobEnvironment", label: "Environment", help: "Production when empty.", input: opts(["sandbox", "Sandbox"], ["production", "Production"]) },
        { name: "shipping.shipbobWebhookSecret", label: "Webhook signing secret", input: "secret" },
      ] },
      { title: "ShipStation", description: "Fulfilments with the provider shipstation go to ShipStation with your API key and secret. Point ShipStation's SHIP_NOTIFY webhook at /webhooks/shipping/shipstation/<shop id>?token=<callback token>, or send it through a relay that signs the raw body with the relay secret in x-archway-shipping-signature.", fields: [
        { name: "shipping.shipstationApiKey", label: "API key", input: "secret" },
        { name: "shipping.shipstationApiSecret", label: "API secret", input: "secret" },
        { name: "shipping.shipstationWebhookToken", label: "Callback token", help: "The ?token= on ShipStation's webhook URL.", input: "secret" },
        { name: "shipping.shipstationWebhookSecret", label: "Relay signing secret", help: "Only when a signing relay sits in front.", input: "secret" },
      ] },
    ],
  },
  {
    id: "email", group: "platform", title: "Email delivery", hint: "The service that sends your store's emails", href: "/settings/archway/email", reads: [SELF("email")],
    sections: [
      { title: "Email service", description: "The sender name and address are set in Notifications.", fields: [
        { name: "email.provider", label: "Service", input: opts(["log", "Don't send (write to the log only)"], ["resend", "Resend"], ["smtp", "SMTP (Amazon SES, Postmark, Mailgun or your own server)"]) },
        { name: "email.from", label: "From header", help: "Used only when Notifications has no sender email.", input: "text" },
        { name: "email.backInStockDelivery", label: "Back-in-stock notifications", help: "Empty: Commerce emails waitlisted shoppers on restock. Set to External when a paired app such as Archway Campaigns handles variants/in_stock notifications.", input: opts(["commerce", "Commerce (built-in email)"], ["external", "External provider (variants/in_stock webhook only)"]) },
      ] },
      { title: "Resend", when: [{ name: "email.provider", is: ["resend"] }], fields: [
        { name: "email.resendApiKey", label: "API key", input: "secret" },
        { name: "email.resendWebhookSecret", label: "Webhook signing secret", help: "Starts with whsec_. Verifies the bounce and complaint webhook at /webhooks/email/resend/<shop>.", input: "secret" },
      ] },
      { title: "SMTP", when: [{ name: "email.provider", is: ["smtp"] }], fields: [
        { name: "email.smtpHost", label: "Host", help: "For Amazon SES, the SMTP endpoint of your region.", input: "text" },
        { name: "email.smtpPort", label: "Port", input: "text" },
        { name: "email.smtpSecurity", label: "Security", input: opts(["starttls", "STARTTLS"], ["tls", "TLS"]) },
        { name: "email.smtpUser", label: "User name", input: "text" },
        { name: "email.smtpPassword", label: "Password", help: "Changing the SMTP destination clears its password unless you save a replacement with it.", input: "secret" },
        { name: "email.sesWebhookSecret", label: "Bounce webhook secret", help: "Sent as X-Archway-Email-Signature by your SNS forwarder to /webhooks/email/ses/<shop>.", input: "secret" },
      ] },
    ],
  },
  {
    id: "payment-provider", group: "platform", title: "Payment provider credentials", hint: "Payment, tax and fraud routing and provider credentials", href: "/settings/archway/payment-provider", reads: [SELF("payment-provider")],
    sections: [
      // Routing is provider plumbing, so it lives here and never on Settings > Payments or Taxes (parity pages show merchant terms only).
      { title: "Active payment routing", description: "Which provider takes new checkouts. A checkout keeps the provider it started with, and refunds follow the order's own provider.", fields: [
        { name: "payments.primary", label: "Primary payment provider", help: "Empty: Stripe.", input: opts(["stripe", "Stripe"], ["braintree", "Braintree"], ["adyen", "Adyen"], ["nmi", "NMI"], ["authorizenet", "Authorize.Net"], ["paypal", "Direct PayPal"]) },
        { name: "payments.walletProvider", label: "Wallet provider", help: "PayPal and Venmo through Braintree beside the primary provider's cards.", input: opts(["none", "None"], ["braintree", "Braintree (PayPal and Venmo)"]) },
        { name: "tax.provider", label: "Tax engine", help: "Chosen apart from the payment provider. Empty: the store's tax setting.", input: opts(["none", "No tax engine"], ["stripe_tax", "Stripe Tax"], ["built_in_rates", "Built-in rates"], ["avalara", "Avalara"], ["taxjar", "TaxJar"], ["anrok", "Anrok"]) },
      ] },
      { title: "Subscriptions billing authority", description: "Choose whether Commerce runs its scheduled Archway MIT renewal scanner/dispatcher or delegates recurring billing to an external engine such as Archway Subscriptions. Stripe Billing webhooks and explicit billing attempts are unaffected.", fields: [
        { name: "subscriptions.billingAuthority", label: "Billing authority", help: "Empty: Commerce runs scheduled MIT renewals. Set to External to skip Commerce's scheduled MIT cron while keeping expired-lease reconciliation active.", input: opts(["commerce", "Commerce (built-in scheduler)"], ["external", "External billing engine"]) },
        { name: "subscriptions.portalUrl", label: "External customer portal URL", help: "Optional HTTPS URL of an external subscription portal (such as Archway Subscriptions). When set, /account/subscriptions links shoppers there and disables local pause/resume/skip mutations.", input: "url" },
        { name: "subscriptions.nonRecurringLineAttributeKeys", label: "Non-recurring line attribute keys", help: "Comma-separated checkout line attribute keys stripped from subscription contracts and renewal orders (single-use _ephemeral_*, _once_*, *_nonce and _checkout/_fulfillment/_order/_session _binding/_token keys are always stripped).", input: "text" },
      ] },
      { title: "Stripe keys", description: "Keys are stored encrypted and never shown again. The mode follows the secret key: sk_test_ is test, sk_live_ is live.", fields: [
        { name: "stripe.publishableKey", label: "Publishable key", help: "Starts with pk_. It is safe to show shoppers.", input: "text" },
        { name: "stripe.secretKey", label: "Secret key", help: "Starts with sk_ or rk_.", input: "secret" },
        { name: "stripe.webhookSecret", label: "Webhook signing secret", help: "Starts with whsec_.", input: "secret" },
      ] },
      { title: "Payouts", fields: [
        { name: "stripe.settlementCurrency", label: "Settlement currency", help: "The currency your Stripe account pays out in. Empty: the store currency.", input: "text" },
      ] },
      { title: "Payment methods", description: "Stripe shows the wallets and local payment methods your Stripe account turns on, where the currency and the shopper's country allow them.", fields: [
        { name: "stripe.paymentMethodConfiguration", label: "Payment method configuration", help: "Starts with pmc_. A configuration from the Stripe Dashboard chooses which methods checkout offers. Empty: the account's default.", input: "text" },
      ] },
      { title: "Storefront express checkout", description: "These settings control the storefront express APIs for product pages and the cart, and Adyen express buttons on /checkout.", fields: [
        { name: "checkout.expressButtonsEnabled", label: "Express buttons", help: "On by default.", input: opts(["true", "On"], ["false", "Off"]) },
        { name: "checkout.expressWallets", label: "Allowed wallets", help: "Separate apple_pay, google_pay, link, paypal, venmo and fastlane with commas. Leave empty for all supported wallets.", input: "text" },
      ] },
      { title: "Checkout page", fields: [
        { name: "checkout.ui", label: "Payment page", input: opts(["elements", "The store's checkout page with Stripe's payment form"], ["hosted", "Stripe's own hosted page"]) },
        { name: "checkout.applePayDomainAssociation", label: "Apple Pay domain file", help: "The content of Apple's domain association file. Apple Pay needs it.", input: "text" },
        { name: "checkout.addressAutocomplete", label: "Address autocomplete", help: "Stripe's address search above the delivery fields, on the store's checkout page only. It loads Google Maps.", input: opts(["false", "Off"], ["true", "On"]) },
      ] },
      { title: "Taxes and duties", description: "Collect duties and import tax at checkout for eligible destinations.", fields: [
        { name: "landedCost.provider", label: "Landed cost provider", input: opts(["none", "None"], ["zonos", "Zonos"]) },
        { name: "landedCost.ddpCountries", label: "Countries with duties paid at checkout", help: "Separate two-letter country codes with commas, for example GB, CA.", input: "text" },
        { name: "landedCost.nonDdpPolicy", label: "Other international destinations", input: opts(["dap_silent", "Pay on delivery"], ["dap_estimate", "Estimate duties payable on delivery"], ["refuse", "Decline checkout"]) },
        { name: "landedCost.failMode", label: "When a quote is unavailable", input: opts(["fail_closed", "Decline checkout"], ["fallback_dap", "Offer payment on delivery"]) },
        { name: "landedCost.refundPolicy", label: "Duty and import tax refunds", input: opts(["refund_on_return", "Refund on return"], ["refund_after_drawback", "Refund after drawback"], ["non_refundable", "No refund on return"]) },
        { name: "landedCost.commitDeadlineHours", label: "Hours to confirm duties", help: "Defaults to 24 hours or quote expiry, whichever comes first.", input: "text" },
        { name: "landedCost.allowProviderClassification", label: "Let Zonos classify products with missing customs data", input: opts(["false", "No"], ["true", "Yes"]) },
        { name: "zonos.environment", label: "Zonos environment", input: opts(["sandbox", "Sandbox"], ["production", "Production"]) },
        { name: "zonos.accountNumber", label: "Zonos account number", input: "text" },
        { name: "zonos.apiToken", label: "Zonos API token", input: "secret" },
      ] },
      { title: "Avalara AvaTax", description: "Use credentials from the selected environment. The license key is encrypted and never shown again.",
        when: [{ name: "tax.provider", is: ["avalara"] }], fields: [
          { name: "avalara.environment", label: "Environment", input: opts(["sandbox", "Sandbox"], ["production", "Production"]) },
          { name: "avalara.accountId", label: "Account ID", input: "text" },
          { name: "avalara.companyCode", label: "Company code", input: "text" },
          { name: "avalara.licenseKey", label: "License key", input: "secret" },
        ] },
      { title: "Anrok", description: "Use credentials from the selected environment. The API key is encrypted and never shown again.",
        when: [{ name: "tax.provider", is: ["anrok"] }], fields: [
          { name: "anrok.environment", label: "Environment", input: opts(["sandbox", "Sandbox"], ["production", "Production"]) },
          { name: "anrok.apiKey", label: "API key", input: "secret" },
        ] },
      { title: "Fraud protection", description: "A fraud provider reviews each new order and can guarantee approved orders against chargebacks. A declined order is held for a person to decide; Commerce never cancels or refunds it automatically.", fields: [
        { name: "fraud.provider", label: "Fraud provider", help: "Empty: none.", input: opts(["none", "None"], ["signifyd", "Signifyd"], ["nofraud", "NoFraud"]) },
        { name: "fraud.holdUntilDecision", label: "Hold fulfillment until decision", help: "Snapshotted when each evaluation is created; later changes don't affect orders already being evaluated. A decline always holds the order.", input: opts(["true", "On"], ["false", "Off"]) },
        { name: "fraud.preAuthEnabled", label: "Check before payment", help: "Ask the provider before the payment is confirmed. A decline refuses the payment without telling the shopper why.", input: opts(["false", "Off"], ["true", "On"]) },
        { name: "fraud.preAuthTimeoutMs", label: "Pre-payment check timeout (ms)", help: "A whole number from 300 to 3000. Empty: 1500.", input: "text" },
        { name: "fraud.preAuthReview", label: "When the pre-payment check asks for review", input: opts(["allow_and_hold", "Take the payment and hold the order"], ["decline", "Refuse the payment"]) },
        { name: "fraud.preAuthFailMode", label: "When the pre-payment check fails or times out", help: "Open takes the payment and reviews the order afterwards.", input: opts(["open", "Take the payment (open)"], ["closed", "Refuse the payment (closed)"]) },
        { name: "fraud.declineAction", label: "When the provider declines", help: "Hold only. Wave 2 never cancels or refunds automatically; a person decides what happens to the order.", input: opts(["hold_only", "Hold only"]) },
      ] },
      { title: "Signifyd", description: "The API key is encrypted and never shown again. Signifyd serves sandbox and production teams from one host, so only the key decides which team is used: label a production key Production.",
        when: [{ name: "fraud.provider", is: ["signifyd"] }], fields: [
          { name: "signifyd.environment", label: "Environment", input: opts(["sandbox", "Sandbox"], ["production", "Production"]) },
          { name: "signifyd.apiKey", label: "API key", help: "The team key. It also verifies Signifyd's webhooks.", input: "secret" },
        ] },
      { title: "NoFraud", description: "Use credentials from the selected environment. The API key and webhook secret are encrypted and never shown again.",
        when: [{ name: "fraud.provider", is: ["nofraud"] }], fields: [
          { name: "nofraud.environment", label: "Environment", input: opts(["sandbox", "Sandbox"], ["production", "Production"]) },
          { name: "nofraud.apiKey", label: "API key", input: "secret" },
          { name: "nofraud.webhookSecret", label: "Webhook secret", help: "Verifies the signature NoFraud sends with each webhook.", input: "secret" },
        ] },
      { title: "Braintree", description: "Keys are stored encrypted and never shown again. Sandbox and production keys are never mixed in one checkout.",
        when: [{ name: "payments.primary", is: ["braintree"] }, { name: "payments.walletProvider", is: ["braintree"] }], fields: [
          { name: "braintree.threeDSecure", label: "3D Secure 2", input: opts(["off", "Off"], ["required", "All cards"], ["sca_only", "EEA, UK and unknown locations"]) },
          { name: "braintree.environment", label: "Environment", input: opts(["sandbox", "Sandbox"], ["production", "Production"]) },
          { name: "braintree.merchantId", label: "Merchant ID", input: "text" },
          { name: "braintree.merchantAccountId", label: "Merchant account ID", help: "The processing account for the store currency.", input: "text" },
          { name: "braintree.publicKey", label: "Public key", input: "text" },
          { name: "braintree.fastlaneEnabled", label: "PayPal Fastlane", help: "Accelerated guest checkout for Braintree cards.", input: opts(["false", "Off"], ["true", "On"]) },
          { name: "braintree.fastlaneDomains", label: "Fastlane root domains", help: "Separate lowercase root domains with commas. Leave empty to use verified store domains.", input: "text" },
          { name: "braintree.venmoProfileId", label: "Venmo profile ID", help: "The Venmo business profile from the Braintree Control Panel. Leave empty to use the account's default profile.", input: "text" },
          { name: "braintree.privateKey", label: "Private key", input: "secret" },
        ] },
      { title: "NMI", description: "Secret keys are encrypted and never shown again.",
        when: [{ name: "payments.primary", is: ["nmi"] }], fields: [
          { name: "nmi.environment", label: "Environment", input: opts(["sandbox", "Sandbox"], ["production", "Production"]) },
          { name: "nmi.securityKey", label: "Security key", input: "secret" },
          { name: "nmi.tokenizationKey", label: "Tokenization key", input: "text" },
          { name: "nmi.webhookSigningKey", label: "Webhook signing key", input: "secret" },
        ] },
      { title: "Direct PayPal", description: "For your own PayPal app, enter the credentials and webhook ID for the same environment.",
        when: [{ name: "payments.primary", is: ["paypal"] }], fields: [
          { name: "paypal.environment", label: "Environment", input: opts(["sandbox", "Sandbox"], ["production", "Production"]) },
          { name: "paypal.merchantId", label: "Seller merchant ID", input: "text" },
          { name: "paypal.clientId", label: "Client ID", input: "text" },
          { name: "paypal.clientSecret", label: "Client secret", input: "secret" },
          { name: "paypal.webhookId", label: "Webhook ID", input: "text" },
        ] },
      { title: "Authorize.Net", description: "Secret keys are encrypted and never shown again.",
        when: [{ name: "payments.primary", is: ["authorizenet"] }], fields: [
          { name: "authorizenet.environment", label: "Environment", input: opts(["sandbox", "Sandbox"], ["production", "Production"]) },
          { name: "authorizenet.apiLoginId", label: "API login ID", input: "text" },
          { name: "authorizenet.transactionKey", label: "Transaction key", input: "secret" },
          { name: "authorizenet.clientKey", label: "Public client key", input: "text" },
          { name: "authorizenet.signatureKey", label: "Signature key", help: "Enter all 128 hexadecimal characters.", input: "secret" },
        ] },
      { title: "Adyen", description: "Keys are stored encrypted and never shown again. Test and live credentials are never mixed in one checkout.",
        when: [{ name: "payments.primary", is: ["adyen"] }], fields: [
          { name: "adyen.environment", label: "Environment", input: opts(["test", "Test"], ["live", "Live"]) },
          { name: "adyen.merchantAccount", label: "Merchant account", input: "text" },
          { name: "adyen.clientKey", label: "Client key", help: "Starts with test_ or live_, matching the environment.", input: "text" },
          { name: "adyen.apiKey", label: "API key", input: "secret" },
          { name: "adyen.hmacKey", label: "HMAC key", help: "Signs this account's notifications. Hex.", input: "secret" },
          { name: "adyen.livePrefix", label: "Live endpoint prefix", help: "From Customer Area > Developers > API URLs, for live only: the part before -checkout-live. Saved in lowercase.", input: "text" },
        ] },
    ],
  },
  {
    id: "hosting", group: "platform", title: "Hosting and URLs", hint: "Where the engine, storefront and checkout run", href: "/settings/archway/hosting", reads: [SELF("hosting")],
    sections: [
      { title: "Addresses", fields: [
        { name: "urls.publicUrl", label: "Engine public URL", help: "Where shoppers and apps reach this engine.", input: "url" },
        { name: "urls.storefrontUrl", label: "Storefront URL", help: "Your storefront's address. Its host is the primary domain.", input: "url" },
        { name: "urls.storefrontOrigin", label: "Storefront origin", help: "The origin the Storefront API puts in the links it returns.", input: "url" },
        { name: "urls.checkoutUrl", label: "Checkout URL", help: "The origin shoppers see at checkout: your domain, which forwards /checkouts/* here. Empty: the storefront URL.", input: "url" },
        { name: "urls.cartUrl", label: "Cart URL", help: "Where the checkout page's Return to cart goes: an https address. Empty: the storefront URL's /cart.", input: "url" },
      ] },
      { title: "Headless storefront revalidation", description: "The webhook the engine calls when content changes, so a headless storefront rebuilds its pages.", fields: [
        { name: "webhooks.storefrontUrl", label: "Revalidation webhook URL", input: "url" },
        { name: "webhooks.storefrontSecret", label: "Webhook secret", input: "secret" },
        { name: "webhooks.storefrontProtectionBypass", label: "Deployment protection bypass", help: "Changing the webhook URL clears its bypass unless you save a replacement with it.", input: "secret" },
      ] },
    ],
  },
  {
    id: "server-events", group: "platform", title: "Server-side events", hint: "Orders and refunds sent to GA4, Meta, TikTok and Segment", href: "/settings/archway/server-events", reads: [SELF("server-events")],
    sections: [
      { title: "Google Analytics 4", fields: [
        { name: "serverEvents.ga4MeasurementId", label: "Measurement ID", input: "text" },
        { name: "serverEvents.ga4ApiSecret", label: "Measurement Protocol API secret", input: "secret" },
      ] },
      { title: "Meta Conversions API", fields: [
        { name: "serverEvents.metaPixelId", label: "Pixel ID", input: "text" },
        { name: "serverEvents.metaCapiToken", label: "Access token", input: "secret" },
      ] },
      { title: "TikTok Events API", fields: [
        { name: "serverEvents.tiktokPixelCode", label: "Pixel code", input: "text" },
        { name: "serverEvents.tiktokEventsToken", label: "Access token", input: "secret" },
      ] },
      { title: "Segment", fields: [
        { name: "serverEvents.segmentWriteKey", label: "Write key", input: "secret" },
      ] },
    ],
  },
  { id: "agentic", group: "platform", title: "Agentic commerce", hint: "How shopping agents find and buy from your store", href: "/settings/archway/agentic", reads: [SELF("agentic"), "/ucp/platforms"],
    sections: [
      { title: "Agent checkout", description: "Whether shopping agents may start and complete checkouts over the Agentic Commerce Protocol or Universal Commerce Protocol.", fields: [
        { name: "agentic.acpEnabled", label: "Agent checkout", help: "Off: ACP and UCP checkout calls get a 403 and discovery documents stay public.", input: opts(["true", "On"], ["false", "Off"]) },
      ] },
      { title: "Agent allowances", description: "The largest order an agent may complete without a person.", fields: [
        { name: "agentic.maxOrderMinor", label: "Maximum order total", help: "In the shop's minor units (50000 is 500.00 in a two-decimal currency). Empty: no cap.", input: "text" },
      ] },
    ] },
  {
    id: "api-access", group: "platform", title: "API and MCP access", hint: "API keys, MCP servers and signing keys", href: "/settings/archway/api-access", reads: [SELF("api-access")],
    sections: [
      { title: "Signing keys", description: "Server keys that sign what this store sends. Replacing one invalidates what the old one signed.", fields: [
        { name: "webhooks.signingKey", label: "Webhook signing key", help: "Webhook subscription secrets derive from it.", input: "secret" },
        { name: "customer.secret", label: "Customer session key", help: "Signs customer sessions and order status links. Replacing it signs every customer out.", input: "secret" },
      ] },
      { title: "Webhooks", fields: [
        { name: "webhooks.includeOrderStatusUrl", label: "Include order status links", help: "A link lets its holder view one order's status page and start a return if eligible.", input: opts(["false", "No"], ["true", "Yes"]) },
      ] },
    ],
  },
  { id: "data", group: "platform", title: "Data", hint: "Import from Shopify, exports and backups", href: "/settings/archway/data", routes: ["/settings/migrate-from-shopify"], reads: [SELF("data"), "/import-jobs"], sections: [] },
  // Archway's own, with no place in Shopify's Settings: governance, and the facets Shopify keeps in its Search & Discovery app.
  { id: "approvals", group: "platform", title: "Approvals", hint: "Requests waiting for a second person", href: "/approvals", reads: [] },
  { id: "filters", group: "platform", title: "Storefront filters", hint: "Facets on collection and search pages", href: "/settings#filters", reads: ["/filters/settings"] },
  { id: "search", group: "platform", title: "Search and discovery", hint: "Synonyms and pinned products for storefront search", href: "/settings/search", reads: ["/search/synonyms", "/search/boosts"] },
] as const satisfies readonly SettingsPage[];

export type PageId = (typeof SETTINGS_PAGES)[number]["id"];

/** Every shop setting and the page that shows it; its group is that page's. */
export const SETTING_PAGE: Readonly<Record<SettingName, PageId>> = {
  "onlineStore.homePageTitle": "sales-channels",
  "onlineStore.metaDescription": "sales-channels",
  "onlineStore.socialSharingImageUrl": "sales-channels",
  "commerce.currency": "general",
  "commerce.taxMode": "taxes",
  "stripe.secretKey": "payment-provider",
  "stripe.publishableKey": "payment-provider",
  "stripe.webhookSecret": "payment-provider",
  "stripe.settlementCurrency": "payment-provider",
  "payments.captureMethod": "payments",
  "payments.primary": "payment-provider",
  "payments.walletProvider": "payment-provider",
  "tax.provider": "payment-provider",
  "subscriptions.billingAuthority": "payment-provider",
  "subscriptions.portalUrl": "payment-provider",
  "subscriptions.nonRecurringLineAttributeKeys": "payment-provider",
  "landedCost.provider": "payment-provider",
  "landedCost.ddpCountries": "payment-provider",
  "landedCost.nonDdpPolicy": "payment-provider",
  "landedCost.failMode": "payment-provider",
  "landedCost.refundPolicy": "payment-provider",
  "landedCost.commitDeadlineHours": "payment-provider",
  "landedCost.allowProviderClassification": "payment-provider",
  "zonos.environment": "payment-provider",
  "zonos.accountNumber": "payment-provider",
  "zonos.apiToken": "payment-provider",
  "avalara.environment": "payment-provider",
  "avalara.accountId": "payment-provider",
  "avalara.companyCode": "payment-provider",
  "avalara.licenseKey": "payment-provider",
  "anrok.environment": "payment-provider",
  "anrok.apiKey": "payment-provider",
  "signifyd.environment": "payment-provider",
  "signifyd.apiKey": "payment-provider",
  "nofraud.environment": "payment-provider",
  "nofraud.apiKey": "payment-provider",
  "nofraud.webhookSecret": "payment-provider",
  "fraud.provider": "payment-provider",
  "fraud.holdUntilDecision": "payment-provider",
  "fraud.preAuthEnabled": "payment-provider",
  "fraud.preAuthTimeoutMs": "payment-provider",
  "fraud.preAuthReview": "payment-provider",
  "fraud.preAuthFailMode": "payment-provider",
  "fraud.declineAction": "payment-provider",
  "braintree.merchantId": "payment-provider",
  "braintree.merchantAccountId": "payment-provider",
  "braintree.publicKey": "payment-provider",
  "braintree.privateKey": "payment-provider",
  "braintree.threeDSecure": "payment-provider",
  "braintree.environment": "payment-provider",
  "braintree.fastlaneEnabled": "payment-provider",
  "braintree.fastlaneDomains": "payment-provider",
  "nmi.securityKey": "payment-provider",
  "nmi.tokenizationKey": "payment-provider",
  "nmi.webhookSigningKey": "payment-provider",
  "nmi.environment": "payment-provider",
  "paypal.environment": "payment-provider",
  "paypal.merchantId": "payment-provider",
  "paypal.clientId": "payment-provider",
  "paypal.clientSecret": "payment-provider",
  "paypal.webhookId": "payment-provider",
  "authorizenet.apiLoginId": "payment-provider",
  "authorizenet.transactionKey": "payment-provider",
  "authorizenet.clientKey": "payment-provider",
  "authorizenet.signatureKey": "payment-provider",
  "authorizenet.environment": "payment-provider",
  "braintree.venmoProfileId": "payment-provider",
  "adyen.merchantAccount": "payment-provider",
  "adyen.clientKey": "payment-provider",
  "adyen.apiKey": "payment-provider",
  "adyen.hmacKey": "payment-provider",
  "adyen.environment": "payment-provider",
  "adyen.livePrefix": "payment-provider",
  "stripe.paymentMethodConfiguration": "payment-provider",
  "email.senderName": "general",
  "email.senderAddress": "general",
  "email.provider": "email",
  "email.from": "email",
  "email.resendApiKey": "email",
  "email.resendWebhookSecret": "email",
  "email.sesWebhookSecret": "email",
  "email.backInStockDelivery": "email",
  "email.smtpHost": "email",
  "email.smtpPort": "email",
  "email.smtpSecurity": "email",
  "email.smtpUser": "email",
  "email.smtpPassword": "email",
  "urls.publicUrl": "hosting",
  "urls.storefrontUrl": "hosting",
  "urls.storefrontOrigin": "hosting",
  "urls.shopDomain": "domains",
  "urls.checkoutUrl": "hosting",
  "urls.cartUrl": "hosting",
  "checkout.tippingEnabled": "checkout",
  "checkout.tippingPresets": "checkout",
  "checkout.tippingCustomEnabled": "checkout",
  "checkout.tippingMaxBps": "checkout",
  "checkout.tippingLabel": "checkout",
  "checkout.expressButtonsEnabled": "payment-provider",
  "checkout.expressWallets": "payment-provider",
  "checkout.ui": "payment-provider",
  "checkout.shippingCountries": "shipping",
  "checkout.applePayDomainAssociation": "payment-provider",
  "checkout.addressAutocomplete": "payment-provider",
  "customer.secret": "api-access",
  "webhooks.storefrontUrl": "hosting",
  "webhooks.storefrontSecret": "hosting",
  "webhooks.storefrontProtectionBypass": "hosting",
  "webhooks.signingKey": "api-access",
  "webhooks.includeOrderStatusUrl": "api-access",
  "abandoned.afterHours": "checkout",
  "privacy.defaultConsentMode": "customer-privacy",
  "agentic.acpEnabled": "agentic",
  "agentic.maxOrderMinor": "agentic",
  "serverEvents.ga4MeasurementId": "server-events",
  "serverEvents.ga4ApiSecret": "server-events",
  "serverEvents.metaPixelId": "server-events",
  "serverEvents.metaCapiToken": "server-events",
  "serverEvents.tiktokPixelCode": "server-events",
  "serverEvents.tiktokEventsToken": "server-events",
  "serverEvents.segmentWriteKey": "server-events",
  "shipping.trackingProvider": "shipping-providers",
  "shipping.shipengineApiKey": "shipping-providers",
  "shipping.shipengineWebhookSecret": "shipping-providers",
  "shipping.easypostApiKey": "shipping-providers",
  "shipping.easypostWebhookSecret": "shipping-providers",
  "shipping.archwayManagedApiKey": "shipping-providers",
  "shipping.rateProvider": "shipping-providers",
  "shipping.rateCarrierIds": "shipping-providers",
  "shipping.liveRateTimeoutMs": "shipping-providers",
  "shipping.shipbobChannelId": "shipping-providers",
  "shipping.shipbobShippingMethod": "shipping-providers",
  "shipping.shipbobEnvironment": "shipping-providers",
  "shipping.shipbobToken": "shipping-providers",
  "shipping.shipbobWebhookSecret": "shipping-providers",
  "shipping.shipstationApiKey": "shipping-providers",
  "shipping.shipstationApiSecret": "shipping-providers",
  "shipping.shipstationWebhookToken": "shipping-providers",
  "shipping.shipstationWebhookSecret": "shipping-providers",
  "media.storage": "media",
  "media.blobToken": "media",
  "media.s3Endpoint": "media",
  "media.s3Region": "media",
  "media.s3Bucket": "media",
  "media.s3ForcePathStyle": "media",
  "media.s3PublicUrl": "media",
  "media.s3AccessKeyId": "media",
  "media.s3SecretAccessKey": "media",
  "media.cloudinaryCloudName": "media",
  "media.cloudinaryApiKey": "media",
  "media.cloudinaryApiSecret": "media",
  "media.cloudinaryFolder": "media",
  "media.transform": "media",
  "media.cloudflareZoneUrl": "media",
  "media.imgproxyUrl": "media",
  "media.imgproxyKey": "media",
  "media.imgproxySalt": "media",
};

export const pageOf = (id: string): SettingsPage | undefined => (SETTINGS_PAGES as readonly SettingsPage[]).find((p) => p.id === id);
export const groupOf = (name: SettingName): SettingsGroup => pageOf(SETTING_PAGE[name])!.group;
export const settingsOfPage = (id: string): SettingName[] => (Object.keys(SETTING_PAGE) as SettingName[]).filter((n) => SETTING_PAGE[n] === id);
/** What a parity coverage count counts: only the store settings Shopify has. */
export const PARITY_SETTINGS: readonly SettingName[] = (Object.keys(SETTING_PAGE) as SettingName[]).filter((n) => groupOf(n) === "parity");
export const isSecret = (name: SettingName): boolean => SECRET_FIELDS.has(name);
