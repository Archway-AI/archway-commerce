// Shopify's SubscriptionBillingAttemptErrorCode for a failed or challenged renewal, from the Stripe error Archway stored with the attempt. One table,
// read by the Admin GraphQL API and by the subscription_billing_attempts/* webhooks, so both say the same thing.

/** Stripe's error codes and decline codes, by the Shopify enum value each one is. The decline code is the more precise and wins when both are known. */
const SHOPIFY_CODE: Readonly<Record<string, string>> = {
  card_declined: "CARD_DECLINED", generic_decline: "CARD_DECLINED",
  insufficient_funds: "INSUFFICIENT_FUNDS",
  expired_card: "EXPIRED_CARD",
  incorrect_cvc: "INCORRECT_CVC", invalid_cvc: "INVALID_CVC",
  incorrect_number: "INCORRECT_NUMBER", invalid_number: "INVALID_NUMBER",
  incorrect_zip: "INCORRECT_ZIP", incorrect_pin: "INCORRECT_PIN",
  invalid_expiry_month: "INVALID_EXPIRY_DATE", invalid_expiry_year: "INVALID_EXPIRY_DATE",
  processing_error: "PROCESSING_ERROR",
  authentication_required: "AUTHENTICATION_REQUIRED",
  do_not_honor: "DO_NOT_HONOR",
  call_issuer: "CALL_ISSUER",
  fraudulent: "FRAUD_SUSPECTED", stolen_card: "FRAUD_SUSPECTED", lost_card: "FRAUD_SUSPECTED", pickup_card: "FRAUD_SUSPECTED",
  try_again_later: "TRANSIENT_ERROR",
  transaction_not_allowed: "PAYMENT_METHOD_UNSUPPORTED",
  currency_not_supported: "INVALID_CURRENCY",
  amount_too_small: "AMOUNT_TOO_SMALL", amount_too_large: "AMOUNT_TOO_LARGE",
  card_velocity_exceeded: "TRANSACTION_LIMIT_EXCEEDED", withdrawal_count_limit_exceeded: "TRANSACTION_LIMIT_EXCEEDED",
  merchant_blacklist: "MERCHANT_RULE",
  payment_method_unactivated: "INVALID_PAYMENT_METHOD",
};

/** The Shopify error code of a failed attempt. A code Archway does not name is a declined payment method, Shopify's general payment failure. */
function billingAttemptErrorCode(code: string | null | undefined, declineCode?: string | null): string {
  return (declineCode ? SHOPIFY_CODE[declineCode] : undefined) ?? (code ? SHOPIFY_CODE[code] : undefined) ?? "PAYMENT_METHOD_DECLINED";
}

type Attempt = { status: "success" | "failure" | "challenged" | "dispatching"; errorCode: string | null; declineCode: string | null };

/** An attempt's Shopify error code: none on a success; a challenged attempt waits for the customer to authenticate. */
export function attemptErrorCode(a: Attempt): string | null {
  if (a.status === "success" || a.status === "dispatching") return null;
  if (a.status === "challenged") return "AUTHENTICATION_REQUIRED";
  return billingAttemptErrorCode(a.errorCode, a.declineCode);
}
