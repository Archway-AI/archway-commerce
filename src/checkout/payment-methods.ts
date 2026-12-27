import type { PaymentProviderId } from "../payments/port.ts";

// The payment methods a checkout page can offer, as a payment customization function sees them (cart.payment-methods.transform.run).
// Merchant modules still receive the original catalog. App registrations receive the routed provider’s methods.

export type PaymentMethodKey = "card" | "paypal" | "venmo" | "apple_pay" | "google_pay" | "link";

export type PaymentPlacement = "ACCELERATED_CHECKOUT" | "PAYMENT_METHOD";

/** Shopify's PaymentCustomizationPaymentMethod: `id` is what a function names in its operations. */
export type CheckoutPaymentMethod = { key: PaymentMethodKey; id: string; name: string; placements?: readonly PaymentPlacement[] };

/** A merchant module sees a provider-independent catalog. Its absent keys cannot disable
 * provider-only options such as Stripe Link. Preserve that distinction across a redirect. */
export type CheckoutPaymentSelection = {
  paymentCatalog: "merchant" | "provider";
  paymentMethods: CheckoutPaymentMethod[];
};

const method = (key: PaymentMethodKey, name: string, ...placements: PaymentPlacement[]): CheckoutPaymentMethod =>
  ({ key, id: `gid://shopify/PaymentCustomizationPaymentMethod/${key}`, name, placements });

export const CHECKOUT_PAYMENT_METHODS: readonly CheckoutPaymentMethod[] = [
  method("card", "Credit card", "PAYMENT_METHOD"),
  method("paypal", "PayPal", "PAYMENT_METHOD", "ACCELERATED_CHECKOUT"),
  method("venmo", "Venmo", "PAYMENT_METHOD", "ACCELERATED_CHECKOUT"),
  method("apple_pay", "Apple Pay", "ACCELERATED_CHECKOUT"),
  method("google_pay", "Google Pay", "ACCELERATED_CHECKOUT"),
];

// These are route capabilities. SDK eligibility and issuer checks can narrow them further.
export function providerMethods(provider: PaymentProviderId, currency: string, country: string, capture: string, wallets?: readonly string[], expressWallets?: readonly string[]) {
  const [card, paypal, venmo, apple, google] = CHECKOUT_PAYMENT_METHODS;
  const express = (method: CheckoutPaymentMethod): CheckoutPaymentMethod => ({ ...method, placements: ["ACCELERATED_CHECKOUT"] });
  switch (provider) {
    case "nmi":
    case "authorizenet":
      return [card];
    case "braintree": {
      // A direct express request can carry native wallets that the embedded page cannot mount.
      const direct = [apple, google].filter(wallet => expressWallets?.includes(wallet.key));
      const embedded = currency === "USD" && country === "US" ? [card, express(paypal), express(venmo)] : [card, express(paypal)];
      return [...embedded, ...direct];
    }
    case "paypal":
      return (currency === "USD" ? [paypal, venmo] : [paypal])
        .filter(method => !wallets?.length || wallets.includes(method.key)).map(express);
    case "adyen":
      if (capture !== "automatic") return [card];
      return [card, ...[apple, google, paypal].map((wallet): CheckoutPaymentMethod => ({
        ...wallet, placements: ["PAYMENT_METHOD", "ACCELERATED_CHECKOUT"],
      }))];
    case "stripe":
      return capture === "automatic" ? [card, apple, google, method("link", "Link", "ACCELERATED_CHECKOUT")] : [card, apple, google];
  }
}

/**
 * `offered` as the customized list leaves it: methods it hid are dropped, the rest follow its order, and methods it does not know
 * (`fastlane`) keep their place at the end. No list (no payment customization ran) leaves `offered` as it was.
 * A provider that has no other way to take payment fails open: if the hides would leave none of what it offers, they are ignored and
 * `offered` is returned in its own order. A provider with a fallback of its own (Adyen's card form) passes `failOpen: false`.
 */
export function customizedMethods<K extends string>(offered: readonly K[], customized: readonly CheckoutPaymentMethod[] | null | undefined, failOpen = true, placement?: PaymentPlacement | ((key: PaymentMethodKey) => PaymentPlacement)): K[] {
  if (!customized) return [...offered];
  const known = new Set<string>(CHECKOUT_PAYMENT_METHODS.map((m) => m.key));
  const visible = placement ? customized.filter(m => {
    const usage = typeof placement === "function" ? placement(m.key) : placement;
    return (m.placements ?? ["PAYMENT_METHOD"]).includes(usage);
  }) : customized;
  const rank = new Map<string, number>(visible.map((m, i) => [m.key, i]));
  const kept = offered.filter((k) => !known.has(k) || rank.has(k));
  if (failOpen && kept.length === 0) return [...offered];
  return kept
    .map((k, i) => ({ k, order: rank.get(k) ?? customized.length + i }))
    .sort((a, b) => a.order - b.order)
    .map(({ k }) => k);
}

// The adapter mounts card fields in the payment section and wallet buttons in express checkout.
// Rendering, grants and instrument verification must agree on country, card policy and fallback.
export function braintreeMethods(currency: string, country: string | null, blocked: boolean, methods?: readonly CheckoutPaymentMethod[] | null) {
  const offered: ("card" | "paypal" | "venmo")[] = blocked ? ["paypal"] : ["card", "paypal"];
  if (currency === "USD" && country === "US") offered.push("venmo");
  return customizedMethods(offered, methods, true, key => key === "card" ? "PAYMENT_METHOD" : "ACCELERATED_CHECKOUT");
}
