const lineFields = [
  "id", "createdAt", "quantity", "customerNote", "returnReasonNote", "returnReasonDefinition",
  "processedQuantity", "unprocessedQuantity", "processableQuantity",
];

export const returnFields = {
  QueryRoot: ["return", "returnPolicyProfile", "returnPolicyProfiles", "returnReasonDefinitions", "returnableFulfillment", "returnableFulfillments"],
  Mutation: ["returnRequest", "returnCreate", "returnApproveRequest", "returnDeclineRequest", "returnClose"],
  Order: ["returns"],
  ReturnPolicyProfile: ["id", "name", "default", "createdAt", "updatedAt", "returnRules"],
  ReturnPoliciesReturnRules: ["canAcceptReturns", "returnWindowDays", "extendWindowToBusinessDay"],
  Return: [
    "id", "order", "name", "createdAt", "closedAt", "requestApprovedAt", "status", "totalQuantity",
    "decline", "returnLineItems",
  ],
  ReturnLineItem: lineFields,
  ReturnLineItemType: lineFields,
  ReturnReasonDefinition: ["id", "name", "handle", "deleted"],
  ReturnDecline: ["reason", "note"],
  ReturnableFulfillment: ["id", "createdAt", "fulfillment", "returnableFulfillmentLineItems"],
  ReturnableFulfillmentLineItem: ["quantity", "fulfillmentLineItem"],
} as const;

export const returnInputs: Record<string, readonly string[]> = {
  ReturnRequestInput: ["orderId", "returnLineItems", "returnShippingFee"],
  ReturnInput: ["orderId", "returnLineItems", "returnShippingFee", "requestedAt"],
  ReturnRequestLineItemInput: ["fulfillmentLineItemId", "quantity", "customerNote", "returnReasonDefinitionId", "restockingFee"],
  ReturnLineItemInput: ["fulfillmentLineItemId", "quantity", "returnReasonNote", "returnReasonDefinitionId", "restockingFee"],
};
