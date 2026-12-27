export const bulkCycleFields = {
  Mutation: ["subscriptionBillingCycleBulkCharge"],
  SubscriptionBillingCycleBulkChargePayload: ["job", "userErrors"],
  SubscriptionBillingCycleBulkUserError: ["code", "field", "message"],
} as const;

export const bulkCycleInputs: Record<string, readonly string[]> = {
  SubscriptionBillingCycleBulkFilters: ["billingCycleStatus", "contractStatus", "billingAttemptStatus"],
};
