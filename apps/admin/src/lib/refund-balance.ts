import type { OrderDetailResponse } from "./engine-types.ts";

// Settled refunds are already in refundedMinor. Pending refunds reserve funds separately.
export function refundBalance({ order, refunds }: Pick<OrderDetailResponse, "order" | "refunds">) {
  const pendingRefundMinor = refunds.filter((r) => r.status === "pending").reduce((sum, r) => sum + Number(r.amountMinor), 0);
  const refundableMinor = Math.max(
    0,
    Number(order.totals.capturedMinor) - Number(order.totals.refundedMinor) - pendingRefundMinor,
  );
  return { pendingRefundMinor, refundableMinor };
}
