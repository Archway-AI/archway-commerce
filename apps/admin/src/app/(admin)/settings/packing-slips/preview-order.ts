export type PackingSlipPreviewCandidate = Readonly<{
  number: number;
  status?: string | null;
  fulfillmentStatus?: string | null;
  financialStatus?: string | null;
}>;

/**
 * Picks the best recent order to preview a packing slip template.
 * Prefers an open, unfulfilled/partially fulfilled order that is not refunded or voided
 * so clicking "Preview with order #..." renders an actual slip instead of "nothing left to pack".
 */
export function selectPreviewOrderNumber(orders: readonly PackingSlipPreviewCandidate[]): number | null {
  const activePackable = orders.find(
    (order) =>
      order.status !== "cancelled"
      && order.status !== "closed"
      && order.fulfillmentStatus !== "fulfilled"
      && order.financialStatus !== "refunded"
      && order.financialStatus !== "voided",
  );
  if (activePackable) return activePackable.number;

  const nonFulfilled = orders.find(
    (order) => order.status !== "cancelled" && order.fulfillmentStatus !== "fulfilled",
  );
  if (nonFulfilled) return nonFulfilled.number;

  return orders[0]?.number ?? null;
}
