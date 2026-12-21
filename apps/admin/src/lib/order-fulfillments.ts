// Shipment details include outstanding items, one card per shipment (#1001-F1), timeline entries,
// and the locations an order can ship from. The engine's order detail carries the shipments (`fulfillments`) with their lines, tracking and location;
// this reads them and renders nothing itself.

export type FulfillmentLike = {
  id: string;
  status: string;
  shipmentStatus: string | null;
  created: string;
  cancelledAt: string | null;
  /** What was asked for at fulfilment, not what happened: the engine sends the email later, or skips it (no sender set up, address not allowed). */
  notifyCustomer: boolean;
  /** Set only when the engine reports the shipping email was sent. The engine does not report it today, so nothing here says the customer was told. */
  emailSent?: boolean;
  locationId?: string | null;
  tracking: { company: string | null; number: string | null; url: string | null };
  lines?: { orderLineId: string; quantity: number }[];
};

export type OrderLineLike = { id: string; productTitle: string; variantTitle: string; quantity: number; fulfilledQuantity?: number; requiresShipping?: boolean };

/** An inventory location as GET /locations returns it. */
export type LocationLike = { id: string; name: string; active: boolean; isDefault: boolean };

const label = (title: string, variantTitle: string) => (variantTitle && variantTitle !== "Default Title" ? `${title} (${variantTitle})` : title);
const safeUrl = (url: string | null) => (url && /^https?:\/\//i.test(url) ? url : null);

/** The lines that still have units to ship, with how many. */
export function remainingLines(lines: OrderLineLike[]) {
  return lines
    .filter((l) => l.requiresShipping !== false)
    .map((l) => ({ id: l.id, title: l.productTitle, variantTitle: l.variantTitle, remaining: l.quantity - (l.fulfilledQuantity ?? 0) }))
    .filter((l) => l.remaining > 0);
}

/** The places a new shipment can leave from: the active locations, the default first (the engine ships from the default when none is named). */
export function shippingLocations<T extends LocationLike>(locations: readonly T[]): T[] {
  return locations.filter((l) => l.active).sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
}

/** Location id to name, closed locations included: a shipment keeps the name of the place it left from. */
export const locationNames = (locations: readonly LocationLike[]): ReadonlyMap<string, string> => new Map(locations.map((l) => [l.id, l.name]));

/** One card per shipment, oldest first, named #<order>-F<n> by the order the shipments were made in. */
export function fulfillmentCards(orderNumber: number, lines: OrderLineLike[], fulfillments: FulfillmentLike[], locations?: ReadonlyMap<string, string>) {
  const byId = new Map(lines.map((l) => [l.id, l]));
  return [...fulfillments]
    .sort((a, b) => a.created.localeCompare(b.created))
    .map((f, i) => {
      const tracking = f.tracking.number || f.tracking.company || f.tracking.url
        ? { company: f.tracking.company, number: f.tracking.number, url: safeUrl(f.tracking.url) } : null;
      return {
        id: f.id, name: `#${orderNumber}-F${i + 1}`, created: f.created, status: f.status, shipmentStatus: f.shipmentStatus, cancelled: f.cancelledAt !== null || f.status === "cancelled",
        notified: f.emailSent === true, emailRequested: f.notifyCustomer && f.emailSent !== true, tracking, location: (f.locationId ? locations?.get(f.locationId) : undefined) ?? null,
        items: (f.lines ?? []).map((l) => ({ lineId: l.orderLineId, title: byId.get(l.orderLineId)?.productTitle ?? "Item", variantTitle: byId.get(l.orderLineId)?.variantTitle ?? "", quantity: l.quantity })),
      };
    });
}

export type FulfillmentTimelineEntry = { at: string; label: string; detail: string };

/** What the timeline says about shipments: each made, and each cancelled. */
export function fulfillmentTimeline(orderNumber: number, lines: OrderLineLike[], fulfillments: FulfillmentLike[], locations?: ReadonlyMap<string, string>): FulfillmentTimelineEntry[] {
  const out: FulfillmentTimelineEntry[] = [];
  for (const card of fulfillmentCards(orderNumber, lines, fulfillments, locations)) {
    const source = fulfillments.find((f) => f.id === card.id)!;
    const items = card.items.map((i) => `${i.quantity} × ${label(i.title, i.variantTitle)}`).join(", ");
    const carrier = card.tracking ? [card.tracking.company, card.tracking.number].filter(Boolean).join(" ") : "";
    out.push({ at: card.created, label: `Fulfilled ${card.name}`, detail: [items, card.location ? `from ${card.location}` : "", carrier, card.notified ? "customer notified" : ""].filter(Boolean).join(" · ") });
    if (card.cancelled && source.cancelledAt) out.push({ at: source.cancelledAt, label: `Fulfillment ${card.name} cancelled`, detail: items });
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}
