import Link from "next/link";
import { FulfillmentBadge, PaymentBadge } from "../../../../components/badges.tsx";

type Row = { id: string; number: number; date: string; count: number; payment: string; fulfillment: string; total: string };

export function CustomerOrders({ rows }: { rows: Row[] }) {
  return (
    <section aria-label="Orders" className="@container min-w-0 max-w-full overflow-x-auto rounded-lg border border-line bg-[var(--ds-card)] px-4">
      <table className="w-full text-left text-sm">
        <thead className="sr-only @[25rem]:not-sr-only">
          <tr className="text-muted">
            {["Orders", "Date", "Payment", "Delivery", "Items", "Total"].map(label =>
              <th key={label} scope="col" className={`py-2 ${label === "Orders" ? "text-[13px]! font-normal!" : "text-xs! font-medium!"} last:text-right ${label === "Items" ? "@[25rem]:hidden" : ""}`}>{label}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map(order => (
            <tr key={order.id} className="grid grid-cols-2 items-center gap-1 border-t border-line py-2 @[25rem]:table-row">
              <th scope="row" className="text-left font-semibold @[25rem]:py-3">
                <Link href={`/orders/${order.number}`} prefetch={false} className="hover:underline">{order.number}</Link>
              </th>
              <td className="text-right text-muted @[25rem]:text-left">{order.date}</td>
              <td>{order.payment === "paid" ? "Paid" : <PaymentBadge status={order.payment} />}</td>
              <td className="text-right @[25rem]:text-left">{order.fulfillment === "fulfilled" ? "Fulfilled" : <FulfillmentBadge status={order.fulfillment} />}</td>
              <td className="@[25rem]:hidden">Items {order.count}</td>
              <td className="text-right tabular-nums">{order.total}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
