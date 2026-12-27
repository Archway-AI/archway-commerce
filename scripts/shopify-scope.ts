export type Surface = "admin" | "storefront" | "customer";

// Product retirements can precede GraphQL @deprecated. Match exact names so
// the modern Customer Account API and new operations stay in the review queue.
// https://shopify.dev/changelog/posts/legacy-customer-accounts-are-deprecated
// https://shopify.dev/changelog/posts/online-store-script-tags-deprecation
const legacy: Record<Surface, string[]> = {
  admin: [
    "mutation.customerGenerateAccountActivationUrl", "mutation.customerSendAccountInviteEmail",
    "query.scriptTag", "query.scriptTags", "mutation.scriptTagCreate", "mutation.scriptTagDelete", "mutation.scriptTagUpdate",
  ],
  storefront: [
    "query.customer", "mutation.customerAccessTokenCreate", "mutation.customerAccessTokenCreateWithMultipass",
    "mutation.customerAccessTokenDelete", "mutation.customerAccessTokenRenew", "mutation.customerActivate",
    "mutation.customerActivateByUrl", "mutation.customerAddressCreate", "mutation.customerAddressDelete",
    "mutation.customerAddressUpdate", "mutation.customerCreate", "mutation.customerDefaultAddressUpdate",
    "mutation.customerRecover", "mutation.customerReset", "mutation.customerResetByUrl", "mutation.customerUpdate",
  ],
  customer: [],
};

// The local engine can model these workflows. Acceptance of these particular
// operations also needs a named service, marketplace or wallet.
const provider: Record<Surface, string[]> = {
  admin: [
    "query.shopifyPaymentsAccount", "mutation.shopifyPaymentsPayoutAlternateCurrencyCreate",
    "query.dispute", "query.disputes", "query.disputeEvidence", "mutation.disputeEvidenceUpdate",
    "query.financeAppAccessPolicy", "query.financeKycInformation",
    "query.shopPayPaymentRequestReceipt", "query.shopPayPaymentRequestReceipts",
    "mutation.customerPaymentMethodPaypalBillingAgreementCreate", "mutation.customerPaymentMethodPaypalBillingAgreementUpdate",
    "mutation.flowTriggerReceive", "mutation.flowGenerateSignature",
    "mutation.eventBridgeServerPixelUpdate", "mutation.pubSubServerPixelUpdate",
    "mutation.shippingLabelPurchase", "mutation.customerPaymentMethodRemoteCreate",
    "mutation.customerPaymentMethodCreditCardCreate", "mutation.customerPaymentMethodCreditCardUpdate",
    "query.shopBillingPreferences", "mutation.appPurchaseOneTimeCreate", "mutation.appSubscriptionCancel",
    "mutation.appSubscriptionCreate", "mutation.appSubscriptionLineItemUpdate",
    "mutation.appSubscriptionTrialExtend", "mutation.appUsageRecordCreate",
  ],
  storefront: ["mutation.shopPayPaymentRequestSessionCreate", "mutation.shopPayPaymentRequestSessionSubmit"],
  customer: [
    "mutation.businessLocationCreditCardAdd", "mutation.businessLocationCreditCardUpdate",
    "mutation.creditCardAdd", "mutation.creditCardUpdate",
    "mutation.applePayCreditCardAdd", "mutation.applePayCreditCardUpdate", "mutation.applePaySessionCreate",
    "mutation.googlePayCreditCardAdd", "mutation.googlePayCreditCardUpdate",
    "mutation.paypalAccountEnable", "mutation.paypalTokenCreate", "mutation.shopPayCreditCardGetUpdateUrl",
    "mutation.stripeFinancialConnectionsSessionInitiate",
  ],
};

export function operationScope(api: Surface, operation: string) {
  if (legacy[api].includes(operation)) return "legacy";
  if (provider[api].includes(operation)) return "provider";
  return "candidate";
}
