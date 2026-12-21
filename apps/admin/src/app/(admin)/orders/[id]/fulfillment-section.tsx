import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { FulfillmentOrderView, FulfillmentView, LocationOption, ShipmentEventView } from "../../../../lib/fulfillment-types.ts";
import type { SessionData } from "../../../../lib/session.ts";
import { FulfillmentOrderCards } from "./fulfillment-orders.tsx";

/** The fulfilment cards of an order: one per location that ships part of it, with its holds, shipments and tracking. Loads its own data. */
export async function FulfillmentSection({ session, orderId, orderNumber }: { session: SessionData; orderId: string; orderNumber: number }) {
  const [fosRes, fulfillmentsRes, locationsRes] = await Promise.all([
    engineOrgFetch<{ fulfillmentOrders: FulfillmentOrderView[] }>(session, `/orders/${encodeURIComponent(orderId)}/fulfillment-orders`),
    engineOrgFetch<{ fulfillments: FulfillmentView[] }>(session, `/orders/${encodeURIComponent(orderId)}/fulfillments`),
    engineOrgFetch<{ locations: LocationOption[] }>(session, "/locations"),
  ]);
  if (!fosRes.ok) {
    return (
      <div role="alert" className="banner banner-err">
        Could not load fulfilments: {fosRes.error}
      </div>
    );
  }
  const fulfillments = fulfillmentsRes.ok ? fulfillmentsRes.data.fulfillments.filter((f) => f.status !== "cancelled") : [];
  const withEvents = await Promise.all(
    fulfillments.map(async (f) => {
      const res = await engineOrgFetch<{ events: ShipmentEventView[] }>(session, `/fulfillments/${encodeURIComponent(f.id)}/events`);
      return { ...f, events: res.ok ? res.data.events : [] };
    }),
  );
  return (
    <FulfillmentOrderCards
      orderId={orderId}
      orderNumber={orderNumber}
      fulfillmentOrders={fosRes.data.fulfillmentOrders}
      fulfillments={withEvents}
      locations={locationsRes.ok ? locationsRes.data.locations.filter((l) => l.active && l.fulfillsOnlineOrders) : []}
    />
  );
}
