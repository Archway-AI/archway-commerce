import type { Metadata } from "next";
import { settingsSession } from "../../../../components/settings-gate.tsx";
import { SettingsFrame } from "../../../../components/settings-screen.tsx";
import { Card, EmptyState } from "../../../../components/ui.tsx";
import { engineOrgFetch } from "../../../../lib/engine.ts";
import type { LocalDeliveryView, LocationOption } from "../../../../lib/fulfillment-types.ts";
import { LocalDeliveryLocation } from "./local-delivery-forms.tsx";

export const metadata: Metadata = { title: "Local delivery" };
export const dynamic = "force-dynamic";

export default async function LocalDeliveryPage() {
  const gate = await settingsSession("Local delivery");
  if (gate.denied) return gate.denied;
  const { session } = gate;
  const back = { label: "Shipping and delivery", href: "/settings?section=shipping" };
  const locationsRes = await engineOrgFetch<{ locations: LocationOption[] }>(session, "/locations");
  const locations = locationsRes.ok ? locationsRes.data.locations.filter((l) => l.active && l.fulfillsOnlineOrders) : [];
  const views = await Promise.all(
    locations.map(async (l) => {
      const res = await engineOrgFetch<LocalDeliveryView>(session, `/locations/${l.id}/local-delivery`);
      return res.ok ? res.data : null;
    }),
  );
  return (
    <SettingsFrame
      title="Local delivery"
      subtitle="Deliver orders yourself. A zone is a list of postcodes or a radius around the location. Customers inside a zone see it as a delivery option at checkout."
      back={back}
    >
      {!locationsRes.ok && (
        <div role="alert" className="banner banner-err">
          Could not load locations: {locationsRes.error}
        </div>
      )}
      {locationsRes.ok && locations.length === 0 && (
        <Card>
          <EmptyState title="No locations fulfill online orders" description="Turn on online fulfillment for a location first." />
        </Card>
      )}
      {views.map((v) => (v ? <LocalDeliveryLocation key={v.locationId} view={v} currency={session.principal.currency} /> : null))}
    </SettingsFrame>
  );
}
