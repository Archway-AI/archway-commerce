import type { OrderShippingLine } from "../../../../lib/engine-types.ts";
import { formatMoney, formatShippingRate } from "../../../../lib/format.ts";

/** An order shipped in more than one shipment lists each one's shipping under the total. With none or one line the order reads as it always has. */
export const hasShipmentBreakdown = (lines: readonly OrderShippingLine[] | undefined): lines is readonly OrderShippingLine[] => (lines?.length ?? 0) > 1;

/** Rows for the payment card's `<dl>`, one per shipment. */
export function ShippingBreakdown({ lines, currency }: { lines: readonly OrderShippingLine[]; currency: string }) {
  return lines.map((line) => (
    <div key={line.id} data-testid="shipping-line" className="flex items-baseline justify-between gap-3 pl-3 text-xs text-muted">
      <dt className="wrap-anywhere">{line.title}</dt>
      <dd>{line.rateId ? formatShippingRate(line.priceMinor, currency) : formatMoney(line.priceMinor, currency)}</dd>
    </div>
  ));
}
