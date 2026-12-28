import { refundBalance } from "../../../../../lib/refund-balance.ts";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { OrderDetailResponse } from "../../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { RefundOrder } from "./refund-order.tsx";

export const metadata: Metadata = { title: "Refund" };
export const dynamic = "force-dynamic";

export default async function RefundPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const [res, locationsRes] = await Promise.all([
    engineOrgFetch<OrderDetailResponse>(session, `/orders/${encodeURIComponent(id)}`),
    engineOrgFetch<{ locations: { id: string; name: string; active: boolean }[] }>(session, "/locations"),
  ]);
  if (!res.ok && res.status === 404) notFound();
  if (!res.ok) return <div role="alert" className="banner banner-err">Could not load the order: {res.error}</div>;
  const { order, lines, fence, customer } = res.data;
  // The engine decides (src/orders/fence.ts); on a fenced order the items are not offered and the message says why. A refund of an amount stays.
  const itemsFenced = fence?.unitRefunds ?? null;
  const locations = locationsRes.ok ? locationsRes.data.locations.filter((l) => l.active).map(({ id, name }) => ({ id, name })) : [];
  const { refundableMinor } = refundBalance(res.data);
  return (
    <RefundOrder
      customerName={[customer?.firstName, customer?.lastName].filter(Boolean).join(" ")}
      editBalance={order.amountRefundableByEditMinor ?? "0"}
      orderId={order.id} orderNumber={order.number} currency={order.currency} email={order.email} refundableMinor={refundableMinor}
      locations={locations} itemsFenced={itemsFenced} cancelled={order.status === "cancelled"}
      lines={(itemsFenced ? [] : lines).map((l) => ({
        id: l.id, imageUrl: l.imageUrl ?? null, productTitle: l.productTitle, variantTitle: l.variantTitle, sku: l.sku, quantity: l.quantity,
        fulfilledQuantity: l.fulfilledQuantity ?? 0, refundedQuantity: l.refundedQuantity ?? 0, unitPriceMinor: l.unitPriceMinor, discountMinor: l.discountMinor,
        addedByReturn: l.addedByReturn ?? null,
      }))}
    />
  );
}
