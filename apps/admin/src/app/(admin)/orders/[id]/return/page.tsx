import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Page } from "../../../../../components/page.tsx";
import { engineOrgFetch } from "../../../../../lib/engine.ts";
import type { OrderDetailResponse, ReturnPolicyResponse } from "../../../../../lib/engine-types.ts";
import { requireServerSession } from "../../../../../lib/principal.ts";
import { ReturnOrder, type ExchangeVariant } from "./return-order.tsx";

export const metadata: Metadata = { title: "Return items" };
export const dynamic = "force-dynamic";

export default async function ReturnOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireServerSession();
  const { id } = await params;
  const [orderRes, policyRes] = await Promise.all([
    engineOrgFetch<OrderDetailResponse>(session, `/orders/${encodeURIComponent(id)}`),
    engineOrgFetch<ReturnPolicyResponse>(session, "/return-policy"),
  ]);
  if (!orderRes.ok && orderRes.status === 404) notFound();
  if (!orderRes.ok) return <div role="alert" className="banner banner-err">Could not load the order: {orderRes.error}</div>;

  const { order, lines, fence } = orderRes.data;
  const back = { label: `#${order.number}`, href: `/orders/${order.id}` };
  // The same rule as the order page's menu: a paid order that is not cancelled, and not an imported Shopify one.
  const returnable = (order.financialStatus === "paid" || order.financialStatus === "partially_refunded") && order.status !== "cancelled" && order.source !== "shopify";
  if (!returnable) {
    return (
      <Page title="Return items" breadcrumb={[back]}>
        <div role="alert" className="banner banner-warn">Order #{order.number} cannot be returned. Only paid orders that are not cancelled can have items returned.</div>
      </Page>
    );
  }

  // The engine decides (src/orders/fence.ts): no return on an edited or exchanged order, and no exchange anywhere yet.
  if (fence?.unitRefunds) {
    return (
      <Page title="Return items" breadcrumb={[back]}>
        <div role="status" data-testid="items-fenced" className="banner banner-warn">{fence.unitRefunds}</div>
      </Page>
    );
  }

  // Exchanges are refused everywhere for now (src/orders/fence.ts): no exchange items are offered.
  const variants: ExchangeVariant[] = [];

  return (
    <Page title={`Return and exchange, order ${order.number}`} breadcrumb={[{ label: "Orders", href: "/orders" }]} secondary={[{ label: "Cancel", variant: "outline", action: "return.cancel", href: back.href }]}>
      <ReturnOrder
        orderId={order.id}
        orderNumber={order.number}
        currency={order.currency}
        lines={lines
          .filter((l) => !l.addedByReturn)
          .map((l) => ({ id: l.id, imageUrl: l.imageUrl ?? null, title: l.productTitle, variantTitle: l.variantTitle, sku: l.sku, unitPriceMinor: l.unitPriceMinor, quantity: l.quantity }))}
        variants={variants}
        policy={policyRes.ok ? policyRes.data.returnPolicy : null}
      />
    </Page>
  );
}
