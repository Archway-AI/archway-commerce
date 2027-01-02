import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { ApprovalsListResponse, OrderDetailResponse } from "../../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { filterOrderRefundApprovals } from "../../../../../lib/action-outcome.ts";
import { RefundOrder } from "./refund-order.tsx";

export const metadata: Metadata = { title: "Refund" };
export const dynamic = "force-dynamic";

export default async function RefundPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const [res, locationsRes, approvalsRes] = await Promise.all([
    engineOrgFetch<OrderDetailResponse>(session, `/orders/${encodeURIComponent(id)}`),
    engineOrgFetch<{ locations: { id: string; name: string; active: boolean }[] }>(session, "/locations"),
    engineOrgFetch<ApprovalsListResponse>(
      session,
      `/approvals?status=all&action=cm.payment.refund&orderId=${encodeURIComponent(id)}`,
    ),
  ]);
  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) return <div role="alert" className="banner banner-err">Could not load the order: {res.error}</div>;
  const { order, lines, fence, refunds, paymentTransactions, refundPlans } = res.data;
  // The engine decides (src/orders/fence.ts); on a fenced order the items are not offered and the message says why. A refund of an amount stays.
  const itemsFenced = fence?.unitRefunds ?? null;
  const locations = locationsRes.ok ? locationsRes.data.locations.filter((l) => l.active).map(({ id, name }) => ({ id, name })) : [];
  const pendingRefundMinor = (refunds ?? []).filter((r) => r.status === "pending").reduce((sum, r) => sum + Number(r.amountMinor), 0);
  const refundableMinor = Math.max(0, Number(order.totals.capturedMinor) - Number(order.totals.refundedMinor) - pendingRefundMinor);
  const existingApprovals = approvalsRes.ok
    ? filterOrderRefundApprovals(approvalsRes.data.approvals, order.id, order.number, order.legacyId)
    : [];
  const existingRefundTransactions = (paymentTransactions ?? [])
    .filter((tx) => tx.kind === "refund")
    .map((tx) => ({
      id: tx.id,
      ...(tx.provider ? { provider: tx.provider } : {}),
      kind: tx.kind,
      status: tx.status,
      amountMinor: tx.amountMinor,
      stripeObjectId: tx.stripeObjectId,
      providerEventId: tx.providerEventId,
    }));
  return (
    <RefundOrder
      orderId={order.id} orderNumber={order.number} orderLegacyId={order.legacyId} currency={order.currency} email={order.email} refundableMinor={refundableMinor}
      locations={locations} itemsFenced={itemsFenced} cancelled={order.status === "cancelled"}
      existingRefunds={(refunds ?? []).map((r) => ({
        id: r.id,
        stripeRefundId: r.stripeRefundId,
        providerRefundId: r.providerRefundId ?? null,
        giftTransactionId: r.giftTransactionId ?? null,
        status: r.status,
        amountMinor: r.amountMinor,
        created: r.created,
        ...(r.refundLineItems ? { refundLineItems: r.refundLineItems } : {}),
      }))}
      existingApprovals={existingApprovals}
      existingRefundTransactions={existingRefundTransactions}
      existingRefundPlans={refundPlans ?? []}
      lines={(itemsFenced ? [] : lines).map((l) => ({
        id: l.id, productTitle: l.productTitle, variantTitle: l.variantTitle, sku: l.sku, quantity: l.quantity,
        fulfilledQuantity: l.fulfilledQuantity ?? 0, refundedQuantity: l.refundedQuantity ?? 0,
        ...(l.refundableQuantity !== undefined ? { refundableQuantity: l.refundableQuantity } : {}),
        ...(l.cancellableQuantity !== undefined ? { cancellableQuantity: l.cancellableQuantity } : {}),
        ...(l.returnableQuantity !== undefined ? { returnableQuantity: l.returnableQuantity } : {}),
        unitPriceMinor: l.unitPriceMinor, discountMinor: l.discountMinor,
        addedByEdit: l.addedByEdit ?? null,
        addedByReturn: l.addedByReturn ?? null,
      }))}
    />
  );
}
