export const automaticFields = {
  QueryRoot: ["discountTags", "discountNode", "discountNodes", "discountNodesCount"],
  Mutation: [
    "discountAutomaticBulkDelete", "discountCodeBulkActivate", "discountCodeBulkDeactivate", "discountCodeBulkDelete",
    "discountBulkTagsAdd", "discountBulkTagsRemove",
    "discountAutomaticBasicCreate", "discountAutomaticBasicUpdate",
    "discountAutomaticActivate", "discountAutomaticDeactivate", "discountAutomaticDelete",
  ],
  DiscountNode: ["id", "discount", "createdAt"],
  DiscountAutomaticNode: ["id", "automaticDiscount", "createdAt"],
  DiscountAutomaticBasic: [
    "tags", "title", "createdAt", "updatedAt", "startsAt", "endsAt", "status", "asyncUsageCount", "combinesWith",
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
  DiscountAutomaticBasicInput: ["tags", "title", "startsAt", "endsAt", "context", "combinesWith", "customerGets", "minimumRequirement"],
};
