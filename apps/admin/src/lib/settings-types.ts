// What the engine answers for the settings pages (src/shop/details.ts, src/shop/preferences.ts, src/admin/reads.ts, src/shop/settings-pages.ts).
import type { CaptureMethod } from "./engine-types.ts";
import type { PolicyType } from "./settings-form.ts";

export type ShopAddress = Partial<Record<"address1" | "address2" | "city" | "provinceCode" | "countryCode" | "zip" | "phone" | "company", string>>;

export type ShopDetailsResponse = {
  name: string;
  email: string | null;
  contactEmail: string | null;
  /** Null until the shop sets one (a shop made before the store details page has none). */
  ianaTimezone: string | null;
  address: ShopAddress | null;
  currencyCode: string;
  countryCode: string;
  unitSystem: "IMPERIAL_SYSTEM" | "METRIC_SYSTEM";
  weightUnit: "GRAMS" | "KILOGRAMS" | "OUNCES" | "POUNDS";
  currencyFormats: { moneyFormat: string; moneyWithCurrencyFormat: string; moneyInEmailsFormat: string; moneyWithCurrencyInEmailsFormat: string };
  orderNumberFormatPrefix: string;
  orderNumberFormatSuffix: string;
  /** Older engines may return the brand text without the three image URLs that cm.brand.set stores. */
  brand?: { slogan: string | null; shortDescription: string | null; logoUrl?: string | null; squareLogoUrl?: string | null; coverUrl?: string | null };
  version: number;
};

/** GET /settings-pages: the Settings index, both groups in order (src/shop/settings-registry.ts). */
export type SettingsIndexView = {
  groups: { group: "parity" | "platform"; title: string; pages: { id: string; title: string; hint: string; href: string | null; ownerOnly: boolean }[] }[];
};

export type FieldInput = "text" | "url" | "secret" | readonly { value: string; label: string }[];
export type SettingsSection = { title: string; description?: string; when?: readonly { name: string; is: readonly string[] }[]; fields: readonly { name: string; label: string; help?: string; input: FieldInput }[] };

/** GET /settings-pages/:page: one page's own settings. A secret is only ever "set" or "not set". */
export type SettingsPageView<Status = unknown> = {
  id: string;
  group: "parity" | "platform";
  title: string;
  hint: string;
  /** Where the admin shows it; the Archway Commerce pages with cards are /settings/archway/<id>. */
  href: string | null;
  settings: Record<string, string | null>;
  secrets: Record<string, boolean>;
  /**
   * Stored names the engine does not use, and why: `invalid` (not text, or an address that does not parse), `unknown` (no setting has that name) or
   * `unreadable` (a secret that cannot be opened). The page shows "Not in use: <reason>". An older engine answers without it.
   */
  ignored?: Record<string, "invalid" | "unknown" | "unreadable">;
  /** What a bound secret is tied to (the SMTP host and user, the webhook URL); null while that is incomplete. */
  destinations: Record<string, unknown>;
  destinationFields: Record<string, readonly string[]>;
  sections: readonly SettingsSection[];
  status: Status;
};

export type PolicyListResponse = {
  policies: { kind: string; type: PolicyType | null; title: string; handle: string; bodyHtml: string; version: number }[];
};

export type BannerPosition = "bottom_bar" | "bottom_left" | "bottom_right" | "center_modal";
export type BannerTheme = "light" | "dark" | "custom";

export type PrivacySettingsResponse = {
  bannerEnabled: boolean;
  bannerRegions: string[];
  bannerPosition: BannerPosition;
  bannerTheme: BannerTheme;
  bannerBgHex: string;
  bannerTextHex: string;
  bannerButtonHex: string;
  bannerHeading: string;
  bannerBody: string;
  bannerAcceptLabel: string;
  bannerDeclineLabel: string;
  bannerPreferencesLabel: string;
  optOutEnabled: boolean;
  optOutRegions: string[];
  optOutHeading: string;
  optOutBody: string;
  optOutPageSlug: string;
  checkoutEmailMarketingEnabled: boolean;
  version: number;
};

export type CheckoutSettingsResponse = {
  shippingPhone: "DONT_INCLUDE" | "OPTIONAL" | "REQUIRED";
  contactMethod?: "EMAIL" | "PHONE_OR_EMAIL";
  fullNameRequirement?: "LAST_ONLY" | "FIRST_AND_LAST";
  companyField?: CheckoutSettingsResponse["shippingPhone"];
  addressLine2Field?: CheckoutSettingsResponse["shippingPhone"];
  emailMarketingPreselectCountries?: string[];
  emailMarketingLabel?: string;
  smsMarketingMode?: "DONT_SHOW" | "CHECKOUT_ONLY";
  smsMarketingLabel?: string;
  tippingEnabled?: boolean;
  orderActions?: { buyAgain: boolean; return: boolean; cancel: boolean };
  addToCartLimitEnabled?: boolean;
  autoFulfill: "NONE" | "GIFT_CARDS" | "ALL";
  autoArchive: boolean;
  version: number;
};

/** GET /checkout-theme: the shop's theme, the default it starts from, and the version a save sends back. */
export type LegacyCheckoutTheme = {
  accentColor: string;
  accentHoverColor: string;
  backgroundColor: string;
  summaryPanelColor: string;
  headerBackgroundColor: string;
  headerTextColor: string;
  logoUrl: string | null;
  logoMaxHeightPx: number;
  borderRadiusPx: number;
  fontFamily: "system" | "inter" | "plus-jakarta" | "serif" | "mono";
  emailHeaderNote: string | null;
  emailFooterNote: string | null;
};
export type CheckoutTheme = LegacyCheckoutTheme & {
  colorScheme: "light" | "dark";
  textColor: string;
  mutedTextColor: string;
  errorColor: string;
  inputTransparent: boolean;
  inputBackgroundColor: string;
  inputBorderColor: string;
  secondaryButtonColor: string;
  secondaryButtonBorderColor: string;
  linkColor: string;
  headerLayout: "bar" | "inline";
  logoAlignment: "left" | "center";
  logoWidthPx?: number;
  cartLinkStyle: "text" | "icon" | "hidden";
  compactPolicyLinks: boolean;
};
export type CheckoutThemeResponse = {
  theme: LegacyCheckoutTheme | CheckoutTheme;
  defaultTheme: LegacyCheckoutTheme | CheckoutTheme;
  darkTheme?: CheckoutTheme;
  version: number;
};

export type CustomerAccountSettingsResponse = {
  customerAccounts: "DISABLED" | "OPTIONAL" | "REQUIRED";
  customerAccountsVersion: "NEW_CUSTOMER_ACCOUNTS";
  signInMethods: string[];
  loginRequiredAtCheckout: boolean;
  version: number;
};

export type CustomerAccountClientsResponse = {
  clients: { clientId: string; redirectUris: string[]; scopes: string[]; public: boolean; createdAt: string }[];
};

// Read-only settings responses (src/shop/payments-admin.ts, domains-admin.ts, src/collect/pixels-admin.ts).
export type PayPalConnectSummary = {
  authMode: "byok" | "oauth_partner" | null;
  testEnabled: boolean;
  liveEnabled: boolean;
  live: boolean;
  usable: boolean;
  disconnected: boolean;
  banner: string | null;
  chargesEnabled: boolean;
  detailsSubmitted: boolean;
  capabilitiesSyncedAt: string | null;
  lastDisconnectedAt: string | null;
};

/** GET /shipping/managed (src/fulfillment/managed-shipping.ts). `mode` is the one a new account would open in; the account keeps its own. */
export type ManagedShippingView = {
  available: boolean;
  mode: "test" | "live";
  account: {
    mode: "test" | "live";
    billingMode: "merchant_wallet" | "platform_consolidated";
    status: "active" | "suspended" | "disconnected";
    createdAt: string;
    disconnectedAt: string | null;
    /** When a tokenized payment method was last attached to the account's EasyPost wallet. The references themselves are never kept. */
    walletFundedAt: string | null;
    walletMethodPriority: "primary" | "secondary" | null;
  } | null;
  rates: boolean;
  tracking: boolean;
};

export type PaymentsView = {
  paypalConnect?: PayPalConnectSummary;
  connect?: import("./engine-types.ts").StripeConnectSummary;
  experimentalAdaptersEnabled?: boolean;
  shopCountry?: string | null;
  provider: { id?: string; name: string; connected: boolean; mode: "test" | "live" | null; livePaymentsAllowed: boolean; usable: boolean; problems?: string[] };
  methods: { id: string; name: string; enabled: boolean; detail: string }[];
  capture: { method: CaptureMethod; options: CaptureMethod[]; detail: string };
};

export type DomainAddresses = { shopDomain: string | null; primary: string | null };

export type DomainsView = DomainAddresses & {
  apiHost: string | null;
  domains: {
    host: string; primary: boolean; status: "connected" | "awaiting_verification"; verified: boolean; records: { type: "CNAME" | "ALIAS"; name: string; value: string | null }[];
    /** The TXT record an owner-connected, unverified domain must publish. Null for a domain the platform bound, and once verified. */
    challenge: { type: "TXT"; name: string; value: string } | null;
    /** False for the shop's permanent domain and its storefront's host. */
    removable: boolean; checkedAt: string | null; verifiedAt: string | null;
  }[];
  verification: string;
};

/** GET /custom-pixels: the shop's custom pixels and its Google Tag Manager pixel. Only an owner changes them; the engine checks every field. */
export type CustomPixelPrivacy = { permission: "required" | "not_required"; analytics: boolean; marketing: boolean; preferences: boolean; saleOfData: boolean };
export type CustomPixel = {
  id: string; name: string; kind: "custom" | "gtm"; status: "connected" | "disconnected";
  code: string | null; gtm: { containerId: string; serverUrl: string | null; emitGa4Events: boolean } | null;
  privacy: CustomPixelPrivacy; allowedDomains: string[]; cookieNames: string[]; version: number; createdAt: string; updatedAt: string;
};
export type CustomPixelsResponse = { pixels: CustomPixel[]; limit: number };

export type CustomerEventsView = {
  pixels: {
    id: string; name: string; type: "browser"; status: "connected" | "not_connected"; publicId: string | null;
    privacy: { analytics: boolean; marketing: boolean; note: string };
    events7d?: number; lastEventAt?: string | null;
  }[];
  customPixels: { supported: boolean; note: string };
  assumeConsent: boolean;
  events: { name: string; count: number }[];
};
