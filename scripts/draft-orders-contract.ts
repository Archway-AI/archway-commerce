/** Draft order fields backed by the native draft, its lines and shop-scoped references. */
export const draftOrderFields: Record<string, readonly string[]> = {
  DraftOrder: [
    "id", "legacyResourceId", "name", "status", "createdAt", "updatedAt", "completedAt", "order", "defaultCursor",
    "email", "customer", "shippingAddress", "billingAddress", "shippingLine", "note2", "tags",
    "currencyCode", "presentmentCurrencyCode", "taxExempt", "taxesIncluded", "appliedDiscount", "lineItems",
    "totalQuantityOfLineItems", "lineItemsSubtotalPrice", "totalLineItemsPriceSet", "subtotalPriceSet",
    "totalDiscountsSet", "totalShippingPriceSet", "totalTaxSet", "totalPriceSet",
  ],
  DraftOrderLineItem: [
    "id", "name", "title", "quantity", "sku", "variant", "variantTitle", "product", "custom", "customAttributes",
    "requiresShipping", "originalUnitPriceWithCurrency", "originalUnitPriceSet", "originalTotalSet",
    "discountedTotalSet", "totalDiscountSet",
  ],
  DraftOrderAppliedDiscount: ["value", "valueType", "amountSet"],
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
  ShippingLineInput: ["title", "priceWithCurrency"],
  PurchasingEntityInput: ["customerId"],
};
