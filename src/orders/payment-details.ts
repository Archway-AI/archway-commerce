export const termsTemplates = [
  { id: 1, name: "Due on receipt", type: "RECEIPT", days: null },
  { id: 9, name: "Due on fulfillment", type: "FULFILLMENT", days: null },
  { id: 2, name: "Net 7", type: "NET", days: 7 },
  { id: 3, name: "Net 15", type: "NET", days: 15 },
  { id: 4, name: "Net 30", type: "NET", days: 30 },
  { id: 8, name: "Net 45", type: "NET", days: 45 },
  { id: 5, name: "Net 60", type: "NET", days: 60 },
  { id: 6, name: "Net 90", type: "NET", days: 90 },
  { id: 7, name: "Fixed", type: "FIXED", days: null },
] as const;

export function paymentGatewayNames(transactions: readonly { kind: string; provider: string }[]) {
  return [...new Set(transactions.filter(t => t.kind !== "refund" && t.kind !== "void" && t.kind !== "dispute").map(t => t.provider))];
}
