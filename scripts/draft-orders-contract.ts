/** Fields the same pricing snapshot can serve before and after the merchant saves a draft. */
const totals = [
  "customer", "shippingLine", "currencyCode", "presentmentCurrencyCode", "taxesIncluded", "appliedDiscount", "lineItems",
  "totalQuantityOfLineItems", "lineItemsSubtotalPrice", "totalLineItemsPriceSet", "subtotalPriceSet",
  "totalDiscountsSet", "totalShippingPriceSet", "totalTaxSet", "totalPriceSet", "billingAddressMatchesShippingAddress",
];
const line = [
  "name", "title", "quantity", "sku", "variant", "variantTitle", "product", "custom", "customAttributes",
  "requiresShipping", "originalUnitPriceWithCurrency", "originalUnitPriceSet", "originalTotalSet",
  "discountedTotalSet", "totalDiscountSet",
];
const rate = ["handle", "price", "title"];

export const draftOrderFields: Record<string, readonly string[]> = {
  DraftOrder: [
    "id", "legacyResourceId", "name", "status", "createdAt", "updatedAt", "completedAt", "order", "defaultCursor",
    "email", "shippingAddress", "billingAddress", "note2", "tags", "taxExempt", ...totals,
  ],
  DraftOrderLineItem: ["id", ...line],
  DraftOrderAppliedDiscount: ["value", "valueType", "amountSet"],
  CalculatedDraftOrder: [
    ...totals, "amountDueLaterSet", "amountDueNowSet", "availableShippingRates", "warnings",
    "anyVariantPricesOverridden", "allVariantPricesOverridden",
  ],
  CalculatedDraftOrderLineItem: [
    ...line, "originalUnitPrice", "originalTotal", "discountedTotal", "totalDiscount", "priceOverride",
  ],
  DraftOrderWarning: ["errorCode", "field", "message"],
  ShippingRate: rate,
  DraftOrderAvailableDeliveryOptions: ["availableLocalDeliveryRates", "availableLocalPickupOptions", "availableShippingRates", "pageInfo"],
  DraftOrderShippingRate: [...rate, "code", "source"],
  PickupInStoreLocation: ["code", "source", "title", "handle"],
};

export const draftOrderInputs: Record<string, readonly string[]> = {
  DraftOrderInput: [
    "lineItems", "email", "note", "tags", "shippingAddress", "billingAddress", "shippingLine", "appliedDiscount",
    "purchasingEntity", "taxExempt", "presentmentCurrencyCode",
  ],
  DraftOrderLineItemInput: [
    "variantId", "quantity", "title", "originalUnitPriceWithCurrency", "priceOverride", "requiresShipping", "sku", "customAttributes",
  ],
  DraftOrderAppliedDiscountInput: ["value", "valueType", "amountWithCurrency"],
  DraftOrderAvailableDeliveryOptionsInput: ["lineItems", "shippingAddress", "purchasingEntity", "appliedDiscount", "marketRegionCountryCode"],
  EmailInput: ["subject", "customMessage", "to", "from", "bcc", "body"],
  ShippingLineInput: ["title", "priceWithCurrency"],
  PurchasingEntityInput: ["customerId"],
};
