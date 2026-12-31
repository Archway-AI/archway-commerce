"use client";

import { DataTable } from "@archwayai/ui/ui";

import { useState } from "react";
import { TitleSlot } from "../../../../components/frame-page.tsx";
import { primaryButton } from "../../../../components/fulfillment-ui.tsx";
import { PaymentBadge, PlainBadge } from "../../../../components/badges.tsx";
import { Card, EmptyState } from "../../../../components/ui.tsx";
import { calendarLabel } from "../../../../lib/calendar-label.ts";

type Row = { customerName?: string | null | undefined; itemCount?: number | undefined; number: number; email: string; created: string; lineCount: number; paymentStatus: string };

export function PrintPicker({ orders, total, hasNextPage, initialSelected = [] }: { orders: Row[]; total?: number | undefined; hasNextPage?: boolean; initialSelected?: readonly number[] | undefined }) {
  const [selection, setPicked] = useState<Set<number>>(() => {
    const valid = new Set(orders.map((o) => o.number));
    return new Set(initialSelected.filter((n) => valid.has(n)));
  });
  const picked = new Set(orders.filter(order => selection.has(order.number)).map(order => order.number));
  if (orders.length === 0) {
    return (
      <Card>
        <EmptyState title="No orders to pack" description="Open orders that still have items to ship appear here." />
      </Card>
    );
  }
  return (
    <>
      <TitleSlot>
        <a
          className={`${primaryButton} text-[13px]! inline-flex items-center gap-1 ${picked.size === 0 ? "pointer-events-none opacity-50" : ""}`}
          aria-disabled={picked.size === 0}
          href={picked.size ? `/api/packing-slips?orders=${[...picked].sort((a, b) => a - b).join(",")}` : undefined}
          target="_blank"
          rel="noreferrer"
        >
          {picked.size ? `Print slips for ${picked.size} ${picked.size === 1 ? "order" : "orders"}` : "Print packing slips"}
        </a>
      </TitleSlot>
      <p className="flex flex-wrap items-baseline gap-2 text-sm">
        <strong className="text-[15px] font-semibold">{hasNextPage ? (total != null && total > orders.length ? `${orders.length} of ${total}` : `First ${orders.length}`) : orders.length} {!hasNextPage && orders.length === 1 ? "order" : "orders"} to pack</strong>
        <span className="sr-only" role="status">{picked.size} selected</span>
        <span className="text-[13px] text-muted">One page opens with a slip for each order and location.</span>
      </p>
      <div className="commerce-list commerce-slips relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
        <DataTable label="Orders to pack" rows={orders} rowId={o => String(o.number)} rowLabel={o => `order #${o.number}`}
          selection={{ ids: [...picked].map(String), onChange: ids => setPicked(new Set(ids.map(Number))) }}
          columns={[
            { id: "order", width: "9%", label: "Order", phone: "primary", cell: o => <strong className="font-medium">{o.number}</strong> },
            { id: "date", width: "9%", label: "Date", cell: o => <span className="whitespace-nowrap">{calendarLabel(o.created)}</span> },
            { id: "customer", label: "Customer", phone: "secondary", cell: o => o.customerName ? <span className="wrap-anywhere">{o.customerName}<span className="block text-[13px] text-muted wrap-anywhere">{o.email}</span></span> : o.email },
            { id: "payment", width: "14%", label: "Payment", phone: "state", cell: o => o.paymentStatus === "paid" ? <PlainBadge tone="success" label="Paid" /> : <PaymentBadge status={o.paymentStatus} /> },
            { id: "items", width: "9%", label: "Items", phone: "value", align: "right", cell: o => o.itemCount == null ? `${o.lineCount} ${o.lineCount === 1 ? "line" : "lines"}` : <>{o.itemCount}<span className="md:hidden">{o.itemCount === 1 ? " item" : " items"}</span></> },
          ]} />
      </div>
    </>
  );
}
