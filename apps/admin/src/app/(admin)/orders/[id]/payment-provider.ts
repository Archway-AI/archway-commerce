const PROVIDER_LABELS: Record<string, string> = {
  stripe: "Stripe",
  paypal: "PayPal",
  braintree: "Braintree",
  adyen: "Adyen",
  nmi: "NMI",
  authorizenet: "Authorize.Net",
  store_credit: "Store credit",
  gift_card: "Gift card",
};

/** The name a payment transaction's provider goes by on the order timeline, or null for one the admin does not know. */
export function paymentProviderLabel(provider: string | undefined): string | null {
  return provider ? PROVIDER_LABELS[provider] ?? null : null;
}
