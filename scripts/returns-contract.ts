const lineFields = [
  "id", "createdAt", "quantity", "customerNote", "returnReasonNote", "returnReasonDefinition",
  "processedQuantity", "unprocessedQuantity", "processableQuantity",
];

export const returnFields = {
  QueryRoot: ["return", "returnCalculate", "returnPolicyProfile", "returnPolicyProfiles", "returnReasonDefinitions", "returnableFulfillment", "returnableFulfillments", "reverseFulfillmentOrder"],
  Mutation: ["returnRequest", "returnCreate", "returnApproveRequest", "returnDeclineRequest", "returnCancel", "returnClose", "returnReopen", "returnProcess", "reverseFulfillmentOrderDispose"],
  Order: ["returns"],
  ReturnPolicyProfile: ["id", "name", "default", "createdAt", "updatedAt", "returnRules"],
  ReturnPoliciesReturnRules: ["canAcceptReturns", "returnWindowDays", "extendWindowToBusinessDay"],
  Return: [
    "id", "order", "name", "createdAt", "closedAt", "requestApprovedAt", "status", "totalQuantity",
    "decline", "returnLineItems", "returnShippingFees", "refunds", "transactions", "reverseFulfillmentOrders",
  ],
  ReverseFulfillmentOrder: ["createdAt", "id", "lineItems", "order", "status", "thirdPartyConfirmation"],
  ReverseFulfillmentOrderLineItem: ["createdAt", "dispositions", "fulfillmentLineItem", "id", "totalQuantity"],
  ReverseFulfillmentOrderDisposition: ["createdAt", "id", "location", "quantity", "type"],
  ReturnLineItem: [...lineFields, "fulfillmentLineItem", "restockingFee"],
  ReturnShippingFee: ["id", "amountSet"],
  RestockingFee: ["id", "percentage", "amountSet"],
  CalculatedReturn: ["id", "returnLineItems", "returnShippingFee"],
  CalculatedReturnLineItem: ["id", "fulfillmentLineItem", "quantity", "restockingFee", "subtotalSet", "totalTaxSet"],
  CalculatedReturnShippingFee: ["id", "amountSet", "taxAmountSet"],
  CalculatedRestockingFee: ["id", "amountSet", "percentage"],
  ReturnLineItemType: lineFields,
  ReturnReasonDefinition: ["id", "name", "handle", "deleted"],
  ReturnDecline: ["reason", "note"],
  ReturnableFulfillment: ["id", "createdAt", "fulfillment", "returnableFulfillmentLineItems"],
  ReturnableFulfillmentLineItem: ["quantity", "fulfillmentLineItem"],
} as const;

export const returnInputs: Record<string, readonly string[]> = {
  ReturnProcessInput: [
    "returnId", "returnLineItems", "exchangeLineItems", "refundDuties", "refundShipping",
    "tipLineId", "note", "notifyCustomer", "financialTransfer",
  ],
  ReturnProcessReturnLineItemInput: ["id", "quantity", "dispositions"],
  ReturnProcessExchangeLineItemInput: ["id", "quantity"],
  ReturnProcessFinancialTransferInput: ["issueRefund"],
  ReturnProcessRefundInput: ["allowOverRefunding", "orderTransactions", "refundMethods"],
  ReturnRefundOrderTransactionInput: ["transactionAmount", "parentId"],
  ReverseFulfillmentOrderDisposeInput: ["reverseFulfillmentOrderLineItemId", "quantity", "locationId", "dispositionType"],
  CalculateReturnInput: ["orderId", "returnLineItems", "returnShippingFee"],
  ReturnRequestInput: ["orderId", "returnLineItems", "returnShippingFee"],
  ReturnInput: ["orderId", "returnLineItems", "returnShippingFee", "requestedAt"],
  ReturnRequestLineItemInput: ["fulfillmentLineItemId", "quantity", "customerNote", "returnReasonDefinitionId", "restockingFee"],
  ReturnLineItemInput: ["fulfillmentLineItemId", "quantity", "returnReasonNote", "returnReasonDefinitionId", "restockingFee"],
};
