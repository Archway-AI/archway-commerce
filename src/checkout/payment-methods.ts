// The payment methods a checkout page can offer, as a payment customization function sees them (purchase.payment-customization.run).
// The checkout passes the whole catalogue; each provider's page then offers its own methods in the order, and under the names, the functions left.

export type PaymentMethodKey = "card" | "paypal" | "venmo" | "apple_pay" | "google_pay";

/** Shopify's PaymentCustomizationPaymentMethod: `id` is what a function names in its operations. */
export type CheckoutPaymentMethod = { key: PaymentMethodKey; id: string; name: string };

const method = (key: PaymentMethodKey, name: string): CheckoutPaymentMethod =>
  ({ key, id: `gid://shopify/PaymentCustomizationPaymentMethod/${key}`, name });

export const CHECKOUT_PAYMENT_METHODS: readonly CheckoutPaymentMethod[] = [
  method("card", "Credit card"),
  method("paypal", "PayPal"),
  method("venmo", "Venmo"),
  method("apple_pay", "Apple Pay"),
  method("google_pay", "Google Pay"),
];

/**
 * `offered` as the customized list leaves it: methods it hid are dropped, the rest follow its order, and methods it does not know
 * (`fastlane`) keep their place at the end. No list (no payment customization ran) leaves `offered` as it was.
 * A provider that has no other way to take payment fails open: if the hides would leave none of what it offers, they are ignored and
 * `offered` is returned in its own order. A provider with a fallback of its own (Adyen's card form) passes `failOpen: false`.
 */
export function customizedMethods<K extends string>(offered: readonly K[], customized: readonly CheckoutPaymentMethod[] | null | undefined, failOpen = true): K[] {
  if (!customized) return [...offered];
  const known = new Set<string>(CHECKOUT_PAYMENT_METHODS.map((m) => m.key));
  const rank = new Map<string, number>(customized.map((m, i) => [m.key, i]));
  const kept = offered.filter((k) => !known.has(k) || rank.has(k));
  if (failOpen && kept.length === 0) return [...offered];
  return kept
    .map((k, i) => ({ k, order: rank.get(k) ?? customized.length + i }))
    .sort((a, b) => a.order - b.order)
    .map(({ k }) => k);
}
