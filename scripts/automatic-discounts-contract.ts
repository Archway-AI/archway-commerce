export const automaticFields = {
  QueryRoot: ["discountNode", "discountNodes", "discountNodesCount"],
  Mutation: [
    "discountAutomaticBasicCreate", "discountAutomaticBasicUpdate",
    "discountAutomaticActivate", "discountAutomaticDeactivate", "discountAutomaticDelete",
  ],
  DiscountNode: ["id", "discount"],
  DiscountAutomaticNode: ["id", "automaticDiscount"],
  DiscountAutomaticBasic: [
    "title", "startsAt", "endsAt", "status", "asyncUsageCount", "combinesWith",
    "customerGets", "minimumRequirement", "discountClasses",
  ],
  AllDiscountItems: ["allItems"],
  DiscountProducts: ["products"],
  DiscountCollections: ["collections"],
  DiscountMinimumQuantity: ["greaterThanOrEqualToQuantity"],
  DiscountMinimumSubtotal: ["greaterThanOrEqualToSubtotal"],
} as const;

export const automaticInputs: Record<string, readonly string[]> = {
  // Recurring contracts currently redeem codes only.
  DiscountAutomaticBasicInput: ["title", "startsAt", "endsAt", "context", "combinesWith", "customerGets", "minimumRequirement"],
};
