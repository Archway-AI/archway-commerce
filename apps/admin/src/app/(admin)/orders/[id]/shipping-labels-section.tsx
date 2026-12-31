import { loadShippingLabels } from "../../../../lib/shipping-labels-data.ts";
import type { SessionData } from "../../../../lib/session.ts";
import { ShippingLabelsCard } from "./shipping-labels.tsx";

/** The order's Shipping labels card. Loads its own data, so a failed read leaves the rest of the order page as it is. */
export async function ShippingLabelsSection({
  session,
  orderNumber,
  orderId,
  currency,
  timeZone,
  fulfillments,
  canBuy,
}: {
  session: SessionData;
  orderNumber?: number;
  orderId: string;
  currency: string;
  timeZone?: string | undefined;
  fulfillments: readonly { id: string; name: string }[];
  canBuy: boolean;
}) {
  const read = await loadShippingLabels(session, orderId);
  if (!read.ok) {
    return (
      <section aria-label="Shipping labels" className="rounded-[var(--radius-lg)] border border-line bg-[var(--ds-card)] p-3">
        <h2 className="text-[13px] font-semibold text-fg">Shipping labels</h2>
        <p role="alert" className="mt-1 text-xs text-muted">Shipping labels could not be loaded, or your role cannot see them.</p>
      </section>
    );
  }
  return <ShippingLabelsCard orderNumber={orderNumber} orderId={orderId} data={read.data} currency={currency} timeZone={timeZone} fulfillments={fulfillments} canBuy={canBuy} />;
}
