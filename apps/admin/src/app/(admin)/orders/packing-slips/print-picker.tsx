"use client";

import { useState } from "react";
import { Printer } from "lucide-react";
import { primaryButton } from "../../../../components/fulfillment-ui.tsx";
import { Card, EmptyState, StatusBadge } from "../../../../components/ui.tsx";
import { formatDateShort } from "../../../../lib/format.ts";

type Row = { number: number; email: string; created: string; lineCount: number; paymentStatus: string };

export function PrintPicker({ orders, initialSelected = [] }: { orders: Row[]; initialSelected?: readonly number[] | undefined }) {
  const [picked, setPicked] = useState<Set<number>>(() => {
    const valid = new Set(orders.map((o) => o.number));
    return new Set(initialSelected.filter((n) => valid.has(n)));
  });
  if (orders.length === 0) {
    return (
      <Card>
        <EmptyState title="No orders to pack" description="Open orders that still have items to ship appear here." />
      </Card>
    );
  }
  const all = picked.size === orders.length;
  const toggle = (n: number) => setPicked((p) => { const next = new Set(p); if (next.has(n)) next.delete(n); else next.add(n); return next; });
  return (
    <Card
      title={`${orders.length} ${orders.length === 1 ? "order" : "orders"} to pack`}
      actions={
        <a
          className={`${primaryButton} inline-flex items-center gap-1 ${picked.size === 0 ? "pointer-events-none opacity-50" : ""}`}
          aria-disabled={picked.size === 0}
          href={picked.size ? `/api/packing-slips?orders=${[...picked].sort((a, b) => a - b).join(",")}` : undefined}
          target="_blank"
          rel="noreferrer"
        >
          <Printer className="size-3.5" aria-hidden="true" /> Print {picked.size || ""} {picked.size === 1 ? "slip" : "slips"}
        </a>
      }
    >
      <div className="relative min-w-0 max-w-full overflow-x-auto [contain:inline-size]">
        <table className="w-full border-collapse text-left text-sm">
          <thead>
            <tr className="border-b border-line text-xs text-muted">
              <th className="w-8 pb-2 pr-2">
                <input
                  type="checkbox"
                  aria-label="Select all orders"
                  checked={all}
                  ref={(el) => { if (el) el.indeterminate = picked.size > 0 && !all; }}
                  onChange={() => setPicked(all ? new Set() : new Set(orders.map((o) => o.number)))}
                />
              </th>
              <th className="pb-2 pr-4">Order</th>
              <th className="pb-2 pr-4">Date</th>
              <th className="pb-2 pr-4">Customer</th>
              <th className="pb-2 pr-4">Payment</th>
              <th className="pb-2 text-right">Items</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {orders.map((o) => (
              <tr key={o.number}>
                <td className="py-2 pr-2">
                  <input type="checkbox" aria-label={`Select order #${o.number}`} checked={picked.has(o.number)} onChange={() => toggle(o.number)} />
                </td>
                <td className="py-2 pr-4 font-medium text-fg">#{o.number}</td>
                <td className="whitespace-nowrap py-2 pr-4 text-muted">{formatDateShort(o.created)}</td>
                <td className="py-2 pr-4 text-muted">{o.email}</td>
                <td className="whitespace-nowrap py-2 pr-4">
                  <StatusBadge label={o.paymentStatus} tone="neutral" />
                </td>
                <td className="py-2 text-right tabular-nums">{o.lineCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
