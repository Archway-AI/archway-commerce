import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { FulfillmentOrderView, FulfillmentView, LocationOption, ShipmentEventView } from "../../../../lib/fulfillment-types.ts";
import type { SessionData } from "../../../../lib/session.ts";
import { FulfillmentOrderCards } from "./fulfillment-orders.tsx";

/**
 * The fulfilment cards of an order: one per location that ships part of it, with its holds, shipments and tracking.
 * Reuses fulfillmentOrders, fulfillments, and locations already loaded by OrderDetailPage when passed (saving 3 redundant engine requests).
 */
export async function FulfillmentSection({
  session,
  orderId,
  orderNumber,
  initialFulfillmentOrders,
  initialFulfillments,
  initialLocations,
}: {
  session: SessionData;
  orderId: string;
  orderNumber: number;
  initialFulfillmentOrders?: FulfillmentOrderView[] | undefined;
  initialFulfillments?: FulfillmentView[] | undefined;
  initialLocations?: LocationOption[] | undefined;
}) {
  const [fosRes, fulfillmentsRes, locationsRes, servicesRes] = await Promise.all([
    initialFulfillmentOrders !== undefined
      ? Promise.resolve({ ok: true as const, status: 200, data: { fulfillmentOrders: initialFulfillmentOrders } })
      : engineOrgFetch<{ fulfillmentOrders: FulfillmentOrderView[] }>(session, `/orders/${encodeURIComponent(orderId)}/fulfillment-orders`),
    initialFulfillments !== undefined
      ? Promise.resolve({ ok: true as const, status: 200, data: { fulfillments: initialFulfillments } })
      : engineOrgFetch<{ fulfillments: FulfillmentView[] }>(session, `/orders/${encodeURIComponent(orderId)}/fulfillments`),
    initialLocations !== undefined
      ? Promise.resolve({ ok: true as const, status: 200, data: { locations: initialLocations } })
      : engineOrgFetch<{ locations: LocationOption[] }>(session, "/locations"),
    engineOrgFetch<{ fulfillmentServices: { locationId: string | null }[] }>(session, "/fulfillment-services"),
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
      serviceLocationIds={servicesRes.ok ? servicesRes.data.fulfillmentServices.map((x) => x.locationId).filter((id): id is string => !!id) : []}
      locations={locationsRes.ok ? locationsRes.data.locations.filter((l) => l.active && l.fulfillsOnlineOrders) : []}
    />
  );
}
