import type { FulfillmentLike } from "./order-fulfillments.ts";

export type TimelineEntry = {
  at: string;
  label: string;
  detail: string;
  /** A staff comment (shown in full, with its author), not a system event. */
  comment?: boolean;
};

/** A shipment that has gone out (a merchant's "Mark as fulfilled" is one), as opposed to one a warehouse is still working on or that failed. A cancelled one has shipped and been called back. */
export const isShipped = (f: Pick<FulfillmentLike, "status">) => f.status === "success" || f.status === "cancelled";

/**
 * What the timeline says of a shipment that has not gone out: one still requested of a warehouse, or one that failed. The shipments that went out are
 * `fulfillmentTimeline` in order-fulfillments.ts (their name, items, place, tracking), so no shipment is told twice.
 */
export function fulfillmentEntries(fulfillments: readonly FulfillmentLike[] | undefined): TimelineEntry[] {
  const entries: TimelineEntry[] = [];
  for (const f of fulfillments ?? []) {
    if (isShipped(f)) continue;
    if (f.status === "failure") {
      entries.push({ at: f.created, label: "Fulfillment failed", detail: "The warehouse could not ship these items" });
      continue;
    }
    const { company, number } = f.tracking;
    const tracking = number ? `Tracking number ${number}${company ? ` (${company})` : ""}` : company ? `Carrier ${company}, no tracking number` : "No tracking number";
    entries.push({ at: f.created, label: "Fulfillment requested", detail: `${tracking}${f.notifyCustomer ? " · Shipment email requested" : ""}` });
  }
  return entries;
}
