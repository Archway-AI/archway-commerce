export const orderEditFields = {
  QueryRoot: ["orderEditSession"],
  Mutation: [
    "orderEditBegin", "orderEditAddCustomItem", "orderEditAddVariant", "orderEditSetQuantity",
    "orderEditAddLineItemDiscount", "orderEditUpdateDiscount", "orderEditRemoveDiscount",
    "orderEditAddShippingLine", "orderEditUpdateShippingLine", "orderEditRemoveShippingLine", "orderEditCommit",
  ],
  CalculatedOrder: [
    "id", "originalOrder", "lineItems", "addedLineItems", "addedDiscountApplications", "shippingLines",
    "subtotalLineItemsQuantity", "subtotalPriceSet", "totalOutstandingSet", "totalPriceSet",
  ],
  CalculatedLineItem: [
    "id", "title", "sku", "variantTitle", "variant", "quantity", "originalUnitPriceSet",
    "hasStagedLineItemDiscount", "restocking",
  ],
  CalculatedShippingLine: ["id", "title", "price", "stagedStatus"],
  CalculatedManualDiscountApplication: ["id", "description"],
  CalculatedDiscountApplication: ["id", "description"],
  OrderStagedChangeAddLineItemDiscount: ["id", "description"],
  OrderEditSession: ["id"],
} as const;
