"use client";

import { DataTable } from "@archwayai/ui/ui";
import { FulfillmentBadge } from "../../components/badges.tsx";
import { StatusBadge, financialTone } from "../../components/ui.tsx";
import type { OrderSummary } from "../../lib/engine-types.ts";
import { formatMoney } from "../../lib/format.ts";

type RecentOrder = Pick<OrderSummary, "number" | "customerName" | "email" | "financialStatus" | "fulfillmentStatus"> & {
  total: string;
  currency: string;
};

export function RecentOrders({ orders }: { orders: RecentOrder[] }) {
  return (
    <div className="[&_th]:font-medium! [&_td]:wrap-anywhere">
    <DataTable
      label="Recent orders"
      rows={orders}
      rowId={order => String(order.number)}
      rowHref={order => `/orders/${order.number}`}
      rowLabel={order => `Order #${order.number}`}
      columns={[
        { id: "order", width: "36%", label: "Recent orders", phone: "primary", cell: order => <strong className="font-semibold">{order.number}</strong> },
        { id: "customer", label: "Customer", phone: "secondary", cell: order => order.customerName || order.email },
        { id: "total", width: "13%", label: "Total", phone: "value", align: "right", cell: order => formatMoney(order.total, order.currency) },
        { id: "payment", width: "15%", label: "Payment", phone: "extra", cell: order => order.financialStatus === "paid" ? "Paid" : <StatusBadge label={order.financialStatus} tone={financialTone(order.financialStatus)} /> },
        { id: "fulfillment", width: "20%", label: "Delivery", phone: "state", cell: order => order.fulfillmentStatus && <FulfillmentBadge status={order.fulfillmentStatus} /> },
      ]}
    />
    </div>
  );
}
