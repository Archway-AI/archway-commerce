export const abandonedFields = {
  QueryRoot: ["abandonedCheckouts", "abandonedCheckoutsCount"],
  AbandonedCheckout: [
    "id", "name", "createdAt", "updatedAt", "completedAt", "customer", "defaultCursor", "discountCodes",
    "note", "customAttributes", "shippingAddress", "lineItems", "taxesIncluded", "subtotalPriceSet",
    "totalLineItemsPriceSet", "totalDiscountSet", "totalPriceSet", "totalTaxSet", "totalDutiesSet",
  ],
  AbandonedCheckoutLineItem: [
    "id", "title", "variantTitle", "sku", "quantity", "customAttributes", "components", "image", "product", "variant",
    "originalUnitPriceSet", "originalTotalPriceSet", "discountedTotalPriceSet", "discountedUnitPriceSet",
    "discountedTotalPriceWithCodeDiscount", "discountedUnitPriceWithCodeDiscount",
  ],
  AbandonedCheckoutLineItemComponent: ["id", "image", "title", "quantity", "variantTitle"],
} as const;
