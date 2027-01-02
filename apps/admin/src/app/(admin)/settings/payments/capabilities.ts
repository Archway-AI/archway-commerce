// Provider checkout capability matrix and contextual configuration warnings for Settings -> Payments.
// Ground truth matches src/checkout/start.ts (fixedPrice, embeddedMarket, braintreeSCA, tax/subscription/preorder/gift-card rules)
// and src/money/currencies.ts (CHECKOUT_CURRENCIES).
import type { BadgeTone } from "../../../../components/ui.tsx";
import type { TaxModeResponse } from "../../../../lib/engine-types.ts";
import type { PaymentsView } from "../../../../lib/settings-types.ts";
import type { RoutingSettings } from "./routing.ts";

export type CapabilityCell = {
  label: string;
  tone: BadgeTone;
  detail?: string;
};

export type CapabilityRow = {
  id: string;
  feature: string;
  stripe: CapabilityCell;
  paypal: CapabilityCell;
  braintree: CapabilityCell;
};

/** Exact 12 checkout currencies accepted by src/money/currencies.ts (CHECKOUT_CURRENCIES). */
export const SUPPORTED_CHECKOUT_CURRENCIES = [
  "CAD",
  "USD",
  "EUR",
  "GBP",
  "AUD",
  "MXN",
  "BRL",
  "CHF",
  "PLN",
  "SEK",
  "NOK",
  "DKK",
] as const;

export const PROVIDER_CAPABILITY_ROWS: readonly CapabilityRow[] = [
  {
    id: "conventional_checkout",
    feature: "Conventional fixed-price checkout",
    stripe: { label: "Yes", tone: "success" },
    paypal: { label: "Yes", tone: "success", detail: "Shippable carts need a delivery address before payment." },
    braintree: { label: "Yes", tone: "success", detail: "Shippable carts need a delivery address before payment." },
  },
  {
    id: "stripe_tax",
    feature: "Stripe Tax (per-variant taxable enforcement)",
    stripe: { label: "Yes", tone: "success" },
    paypal: { label: "No", tone: "neutral" },
    braintree: { label: "No", tone: "neutral" },
  },
  {
    id: "gift_cards_store_credit",
    feature: "Gift cards & Store credit",
    stripe: { label: "Conditional", tone: "info", detail: "Gift cards cannot combine with subscriptions or preorders." },
    paypal: { label: "No", tone: "neutral" },
    braintree: { label: "No", tone: "neutral" },
  },
  {
    id: "subscriptions_preorders",
    feature: "Subscriptions & Preorder deposits",
    stripe: { label: "Conditional", tone: "info", detail: "Tax-inclusive subscriptions with Stripe Tax and calculated-tax preorders are refused." },
    paypal: { label: "No", tone: "neutral" },
    braintree: { label: "No", tone: "neutral" },
  },
  {
    id: "agent_checkout",
    feature: "Agent checkout",
    stripe: { label: "Conditional", tone: "info", detail: "Tax-inclusive agent checkouts with calculated tax are refused." },
    paypal: { label: "No", tone: "neutral" },
    braintree: { label: "No", tone: "neutral" },
  },
  {
    id: "card_auth_3ds",
    feature: "Card authentication / 3DS",
    stripe: { label: "Full", tone: "success" },
    paypal: { label: "PayPal wallet", tone: "info" },
    braintree: { label: "Restricted", tone: "warning", detail: "Requires both shop and destination in US or CA while 3DS linkage is unproven." },
  },
];

export type PaymentCapabilityNotice = {
  id:
    | "non-stripe-with-stripe-tax"
    | "non-stripe-checkout-scope"
    | "braintree-cards-blocked"
    | "stripe-combination-limits";
  tone: "warning" | "info";
  title: string;
  message: string;
};

export type PaymentCompatibilitySeverity = "block" | "warning";

export type PaymentCompatibilityIssueCode =
  | "stripe_tax_with_non_stripe_provider"
  | "braintree_3ds_restriction"
  | "non_stripe_unsupported_cart_features";

export type PaymentCompatibilityIssue = {
  code: PaymentCompatibilityIssueCode;
  severity: PaymentCompatibilitySeverity;
  providers: readonly ("paypal" | "braintree")[];
  title: string;
  message: string;
  remediation: string;
};

export type PaymentConfigurationFeatures = {
  giftCards?: boolean;
  storeCredit?: boolean;
  subscriptions?: boolean;
  preorders?: boolean;
  agentCheckout?: boolean;
};

export type PaymentConfigurationInput = {
  primaryProvider?: string | null | undefined;
  enabledProviders?: readonly string[] | undefined;
  routingProviders?: readonly string[] | undefined;
  taxMode?: TaxModeResponse["taxMode"] | string | null | undefined;
  shopCountry?: string | null | undefined;
  shippingCountry?: string | null | undefined;
  enabledFeatures?: PaymentConfigurationFeatures | undefined;
  require3dsLinkage?: boolean | undefined;
};

export type PaymentConfigurationValidation = {
  valid: boolean;
  hasBlockingConflicts: boolean;
  requiresAcknowledgment: boolean;
  issues: PaymentCompatibilityIssue[];
};

const BRAINTREE_3DS_EXEMPT_COUNTRIES = new Set(["US", "CA"]);

function normalizeProvider(value: string | null | undefined): string {
  const normalized = (value ?? "").trim().toLowerCase();
  if (!normalized || normalized === "none") return "";
  if (normalized.includes("paypal")) return "paypal";
  if (normalized === "braintree") return "braintree";
  if (normalized === "stripe") return "stripe";
  return normalized;
}

function formatProviderList(providers: readonly ("paypal" | "braintree")[]): string {
  return providers.map((p) => (p === "paypal" ? "PayPal" : "Braintree")).join(" and ");
}

function describeFeatureList(features?: PaymentConfigurationFeatures): string[] {
  if (!features) return [];
  const active: string[] = [];
  if (features.giftCards) active.push("gift cards");
  if (features.storeCredit) active.push("store credit");
  if (features.subscriptions) active.push("subscriptions");
  if (features.preorders) active.push("preorders");
  if (features.agentCheckout) active.push("agent checkout");
  return active;
}

export function validatePaymentConfiguration(
  input: PaymentConfigurationInput,
): PaymentConfigurationValidation {
  const primary = normalizeProvider(input.primaryProvider);
  const activeProviders = new Set<string>();
  if (primary) activeProviders.add(primary);
  for (const p of input.enabledProviders ?? []) {
    const normalized = normalizeProvider(p);
    if (normalized) activeProviders.add(normalized);
  }
  for (const p of input.routingProviders ?? []) {
    const normalized = normalizeProvider(p);
    if (normalized) activeProviders.add(normalized);
  }

  const nonStripeProviders: ("paypal" | "braintree")[] = [
    ...(activeProviders.has("paypal") ? (["paypal"] as const) : []),
    ...(activeProviders.has("braintree") ? (["braintree"] as const) : []),
  ];
  const stripeTaxEnabled = (input.taxMode ?? "").trim().toLowerCase() === "stripe_tax";
  const issues: PaymentCompatibilityIssue[] = [];

  if (stripeTaxEnabled && nonStripeProviders.length > 0) {
    const names = formatProviderList(nonStripeProviders);
    issues.push({
      code: "stripe_tax_with_non_stripe_provider",
      severity: "block",
      providers: nonStripeProviders,
      title: `${names} cannot run with automatic Stripe Tax`,
      message: `Stripe Tax only calculates tax on Stripe checkouts. Carts routed to ${names} will be blocked while automatic Stripe Tax applies.`,
      remediation: "Switch the payment route to Stripe, or turn off automatic Stripe Tax in Settings -> Taxes and duties.",
    });
  }

  if (activeProviders.has("braintree")) {
    const shopCountry = (input.shopCountry ?? "").trim().toUpperCase();
    const shippingCountry = (input.shippingCountry ?? "").trim().toUpperCase();
    const isUsCa = (code: string) => BRAINTREE_3DS_EXEMPT_COUNTRIES.has(code);
    const nonUsCaShop = shopCountry.length > 0 && !isUsCa(shopCountry);
    const nonUsCaShipping = shippingCountry.length > 0 && !isUsCa(shippingCountry);
    if (input.require3dsLinkage || nonUsCaShop || nonUsCaShipping) {
      const reasons: string[] = [];
      if (nonUsCaShop) reasons.push(`shop country ${shopCountry} is outside US/CA`);
      if (nonUsCaShipping) reasons.push(`shipping destination ${shippingCountry} is outside US/CA`);
      if (input.require3dsLinkage) reasons.push("3DS challenge linkage is required for this store");
      issues.push({
        code: "braintree_3ds_restriction",
        severity: "block",
        providers: ["braintree"],
        title: "Braintree requires US or CA shop and shipping destination",
        message: `Without proven 3DS challenge linkage, Braintree checkouts require both shop country and shipping destination to be in US or CA (${reasons.join("; ")}). Customers routed to Braintree will be refused at checkout.`,
        remediation: "Route this region to Stripe (full 3DS support) or use Braintree only when both shop country and shipping destination are in US or CA.",
      });
    } else if (!shopCountry || !shippingCountry) {
      issues.push({
        code: "braintree_3ds_restriction",
        severity: "warning",
        providers: ["braintree"],
        title: "Braintree restricted to US and CA shop and shipping destination",
        message: "Without proven 3DS challenge linkage, Braintree checkouts require both shop country and shipping destination to be in US or CA. Unscoped Braintree routes or non-US/CA stores will refuse international buyers at checkout.",
        remediation: "Ensure the store country is US or CA and restrict Braintree routing rules to US or CA, or use Stripe for international checkouts.",
      });
    }
  }

  if (nonStripeProviders.length > 0) {
    const names = formatProviderList(nonStripeProviders);
    const activeFeatures = describeFeatureList(input.enabledFeatures);
    const featureSummary = activeFeatures.length > 0
      ? `${activeFeatures.join(", ")} ${activeFeatures.length === 1 ? "is" : "are"} active and unsupported on ${names} routes.`
      : `Gift cards, store credit, subscriptions, preorders, and agent checkout are unsupported on ${names} routes.`;
    issues.push({
      code: "non_stripe_unsupported_cart_features",
      severity: "warning",
      providers: nonStripeProviders,
      title: `${names} checkout scope limitations`,
      message: `${featureSummary} Shippable ${names} carts also require a delivery address before payment.`,
      remediation: "Keep Stripe enabled for gift cards, store credit, subscriptions, preorders, and agent checkouts.",
    });
  }

  const hasBlockingConflicts = issues.some((issue) => issue.severity === "block");
  const requiresAcknowledgment = !hasBlockingConflicts && issues.some((issue) => issue.severity === "warning");

  return {
    valid: !hasBlockingConflicts,
    hasBlockingConflicts,
    requiresAcknowledgment,
    issues,
  };
}

function primaryProviderId(provider: PaymentsView["provider"]): string {
  if (provider.id) return provider.id.toLowerCase();
  const normalized = provider.name.trim().toLowerCase();
  if (normalized === "stripe") return "stripe";
  if (normalized === "braintree") return "braintree";
  if (normalized.includes("paypal")) return "paypal";
  return normalized;
}

type PaymentCapabilityInput = {
  payments: PaymentsView;
  routingTargets?: readonly RoutingSettings["targets"][number][];
  taxMode?: TaxModeResponse["taxMode"] | null;
  shopCountry?: string | null | undefined;
  shippingCountry?: string | null | undefined;
  enabledFeatures?: PaymentConfigurationFeatures;
  require3dsLinkage?: boolean;
};

export function validatePaymentsViewConfiguration({
  payments,
  routingTargets = [],
  taxMode = null,
  shopCountry,
  shippingCountry,
  enabledFeatures,
  require3dsLinkage,
}: PaymentCapabilityInput): PaymentConfigurationValidation {
  const primary = primaryProviderId(payments.provider);
  const enabledProviders: string[] = [];
  if (payments.connect?.authMode === "connect_standard" && !payments.connect.disconnected) {
    enabledProviders.push("stripe");
  }
  if (payments.paypalConnect !== undefined && payments.paypalConnect.authMode !== null && !payments.paypalConnect.disconnected) {
    enabledProviders.push("paypal");
  }
  for (const m of payments.methods) {
    if (m.enabled && (m.id === "stripe" || m.id === "paypal" || m.id === "braintree")) {
      enabledProviders.push(m.id);
    }
  }
  const effectiveTaxMode =
    taxMode === "stripe_tax" || (payments.provider.problems ?? []).some((problem) => /automatic tax is enabled/i.test(problem))
      ? "stripe_tax"
      : taxMode;
  const resolvedShopCountry = shopCountry !== undefined ? shopCountry : (payments.shopCountry ?? null);

  return validatePaymentConfiguration({
    primaryProvider: payments.provider.connected ? primary : null,
    enabledProviders,
    routingProviders: routingTargets.map((t) => t.paymentProvider),
    taxMode: effectiveTaxMode,
    shopCountry: resolvedShopCountry,
    ...(shippingCountry !== undefined ? { shippingCountry } : {}),
    ...(enabledFeatures ? { enabledFeatures } : {}),
    ...(require3dsLinkage !== undefined ? { require3dsLinkage } : {}),
  });
}

/** Derives contextual combination notices from the store's active providers, routing targets, and tax mode. */
export function paymentCapabilityNotices({
  payments,
  routingTargets = [],
  taxMode = null,
}: PaymentCapabilityInput): PaymentCapabilityNotice[] {
  const primary = primaryProviderId(payments.provider);
  const targetProviders = new Set(routingTargets.map((t) => t.paymentProvider.toLowerCase()));

  const stripeConfigured =
    (primary === "stripe" && payments.provider.connected) ||
    (payments.connect?.authMode === "connect_standard" && !payments.connect.disconnected) ||
    targetProviders.has("stripe");

  const paypalConfigured =
    (primary === "paypal" && payments.provider.connected) ||
    (payments.paypalConnect !== undefined && payments.paypalConnect.authMode !== null && !payments.paypalConnect.disconnected) ||
    payments.methods.some((m) => m.id === "paypal" && m.enabled) ||
    targetProviders.has("paypal");

  const braintreeConfigured =
    (primary === "braintree" && payments.provider.connected) ||
    payments.methods.some((m) => m.id === "braintree" && m.enabled) ||
    targetProviders.has("braintree");

  const stripeTaxEnabled =
    taxMode === "stripe_tax" ||
    (payments.provider.problems ?? []).some((problem) => /automatic tax is enabled/i.test(problem));

  const notices: PaymentCapabilityNotice[] = [];

  if (paypalConfigured || braintreeConfigured) {
    const activeNames = [
      ...(paypalConfigured ? ["PayPal"] : []),
      ...(braintreeConfigured ? ["Braintree"] : []),
    ].join(" and ");

    if (stripeTaxEnabled) {
      notices.push({
        id: "non-stripe-with-stripe-tax",
        tone: "warning",
        title: `${activeNames} with Stripe Tax`,
        message:
          "Stripe Tax runs on Stripe checkouts only, not PayPal or Braintree. Shippable PayPal and Braintree orders also require a delivery address on the cart before payment.",
      });
    } else {
      notices.push({
        id: "non-stripe-checkout-scope",
        tone: "info",
        title: `${activeNames} checkout requirements`,
        message:
          "PayPal and Braintree process conventional fixed-price checkouts only (no Stripe Tax, gift cards, store credit, subscriptions, preorders, or agent checkout), and shippable orders require a delivery address on the cart before payment.",
      });
    }
  }

  const braintreeCardMethod = payments.methods.find((m) => m.id === "braintree");
  const hasEnabledBraintreeWallet = payments.methods.some(
    (m) => (m.id === "paypal" || m.id === "venmo") && m.enabled,
  );
  if (
    primary === "braintree" &&
    payments.provider.connected &&
    payments.provider.usable &&
    braintreeCardMethod &&
    !braintreeCardMethod.enabled &&
    hasEnabledBraintreeWallet
  ) {
    notices.push({
      id: "braintree-cards-blocked",
      tone: "warning",
      title: "Braintree card payments blocked",
      message:
        "Cards through Braintree are disabled under the current 3D Secure 2 policy without proven 3DS linkage. Eligible Braintree wallets remain available at checkout; use Stripe for 3DS card payments.",
    });
  }

  if (stripeConfigured) {
    notices.push({
      id: "stripe-combination-limits",
      tone: "info",
      title: "Stripe checkout combination limits",
      message:
        "Gift cards cannot combine with subscriptions or preorders. Tax-inclusive subscriptions with Stripe Tax and calculated-tax preorders are refused.",
    });
  }

  return notices;
}
