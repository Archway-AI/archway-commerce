// Provider checkout capability matrix and contextual configuration warnings for Settings -> Payments.
// Ground truth matches src/checkout/start.ts (fixedPrice, embeddedMarket, braintreeSCA, tax/subscription/preorder/gift-card rules)
// and src/money/currencies.ts (CHECKOUT_CURRENCIES).
import type { BadgeTone } from "../../../../components/ui.tsx";
import type { TaxModeResponse } from "../../../../lib/engine-types.ts";
import type { PaymentsView } from "../../../../lib/settings-types.ts";
import type { RoutingSettings } from "./routing.ts";

export type CapabilityProviderId = "stripe" | "paypal" | "braintree";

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
    braintree: { label: "Restricted", tone: "warning", detail: "Restricted outside US/CA when 3DS linkage is unproven." },
  },
];

export type PaymentCapabilityNotice = {
  id: "non-stripe-with-stripe-tax" | "non-stripe-checkout-scope" | "stripe-combination-limits";
  tone: "warning" | "info";
  title: string;
  message: string;
};

function primaryProviderId(provider: PaymentsView["provider"]): string {
  if (provider.id) return provider.id.toLowerCase();
  const normalized = provider.name.trim().toLowerCase();
  if (normalized === "stripe") return "stripe";
  if (normalized === "braintree") return "braintree";
  if (normalized.includes("paypal")) return "paypal";
  return normalized;
}

export type PaymentCapabilityInput = {
  payments: PaymentsView;
  routingTargets?: readonly RoutingSettings["targets"][number][];
  taxMode?: TaxModeResponse["taxMode"] | null;
};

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
