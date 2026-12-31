import { Disclosure } from "@archwayai/ui/ui";
import Link from "next/link";
import { addressLine } from "../locations/location-values.ts";
import { LoadError } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame, secondaryButton } from "../../../../components/settings-screen.tsx";
import type { SessionData } from "../../../../lib/session.ts";
import { FulfillmentServicesCard } from "./fulfillment-services-card.tsx";
import { loadFulfillmentServices } from "./fulfillment-services-data.ts";
import { ManagedShippingCard } from "./managed-shipping-card.tsx";
import { SavedPackagesCard } from "./saved-packages-card.tsx";
import { ShippingProfilesCard } from "./shipping-profiles-card.tsx";
import { loadSavedPackages, loadShippingProfiles } from "./shipping-profiles-data.ts";
import { loadManagedShipping, loadShipping, locationsSummary } from "./shipping-data.ts";

/** Shipping profiles and pickup options open their own detail pages. */
export async function ShippingAndDelivery({ session, delivery, providers }: { session: SessionData; delivery?: React.ReactNode; providers?: React.ReactNode }) {
  const [{ shipping, locations }, services, managed, profiles, packages] = await Promise.all([
    loadShipping(session), loadFulfillmentServices(session), loadManagedShipping(session), loadShippingProfiles(session), loadSavedPackages(session),
  ]);
  // Settings are a person's screens (settingsSession refuses agents); the engine has the last word on each write.
  const canWrite = session.principal.role === "owner" || session.principal.role === "staff";
  const title = delivery ? "Local delivery" : "Shipping and locations";
  const back = delivery ? { label: "Shipping and locations", href: "/settings?section=shipping" } : undefined;
  if (!shipping.ok) return <SettingsFrame title={title} back={back}><LoadError what="The shipping settings" />{delivery}{providers}</SettingsFrame>;
  const zones = shipping.data.zones;
  const count = locations?.filter(l => l.active && l.fulfillsOnlineOrders).length;
  const locationCount = count === undefined ? "Locations unavailable" : `${count} fulfillment ${count === 1 ? "location" : "locations"}`;
  const pickupOn = shipping.data.pickup.some((rate) => rate.active);
  return (
    <SettingsFrame title={title} back={back}>
      <SectionCard id="shipping" title="Shipping" description="Where you ship and the rates">
        <SummaryList>
          <SummaryRow label="General profile" aside={<span className="rounded bg-surface-strong px-2 py-1 text-xs">Store default</span>} value={`All products. ${zones.length} ${zones.length === 1 ? "zone" : "zones"}, ${locationCount}`} href="/settings/shipping/profiles/general" />
        </SummaryList>
      </SectionCard>
      <SectionCard title="Locations" actions={<Link href="/settings/locations/new" className={secondaryButton}>Add location</Link>}>
        {!locations ? <LoadError what="Locations" /> : <SummaryList>
          {locations.slice(0, 8).map(l => <SummaryRow key={l.id} label={l.name} value={[addressLine({ address1: l.address.address1 ?? null, city: l.address.city ?? null }), !l.active ? "Inactive" : l.fulfillsOnlineOrders ? "Fulfills online orders" : "Stock only"].filter(Boolean).join(". ")} aside={l.isDefault ? <span className="rounded bg-surface-strong px-2 py-1 text-xs">Default</span> : ""} href={`/settings/locations/${l.id}`} />)}
          {locations.length > 8 && <SummaryRow label="All locations" value="Search and filter locations" href="/settings/locations" />}
        </SummaryList>}
      </SectionCard>
      <SectionCard>
        <SummaryList>
          <SummaryRow label="Pickup in store" value="Customers collect from a location" aside={pickupOn ? "On" : "Off"} href="/settings/shipping/pickup" />
          <SummaryRow label="Local delivery" value="You deliver near a location" aside="—" href="/settings/local-delivery#local-delivery" />
          <SummaryRow label="Packing slips" value="What is printed in the parcel" aside="Edit" href="/settings/packing-slips" />
          <SummaryRow label="Carriers and warehouse services" value="Tracking, ShipBob and ShipStation" aside="—" href="/settings/archway/shipping-providers#shipping-providers" />
        </SummaryList>
      </SectionCard>
      {delivery}
      {providers}
      {(!managed || managed.account) && <ManagedShippingCard view={managed} isOwner={session.principal.role === "owner"} />}
      {!profiles.ok && <ShippingProfilesCard profiles={null} canWrite={canWrite} />}
      {!packages.ok && <SavedPackagesCard packages={null} canWrite={canWrite} />}
      {!services.ok && <FulfillmentServicesCard services={null} canWrite={canWrite} />}
      <Disclosure summary="More" openOnError>
        <div className="space-y-5 py-3">
          {managed && !managed.account && <ManagedShippingCard view={managed} isOwner={session.principal.role === "owner"} />}
          {profiles.ok && <ShippingProfilesCard profiles={profiles.data} canWrite={canWrite} />}
          {packages.ok && <SavedPackagesCard packages={packages.data} canWrite={canWrite} />}
          {services.ok && <FulfillmentServicesCard services={services.data} canWrite={canWrite} />}
          <SectionCard title="Routing and markets" description="Control which locations fulfill online orders and which countries are available at checkout.">
            <SummaryList>
              <SummaryRow label="All locations" value={`${locationsSummary(locations)} fulfill online orders`} href="/settings/locations" />
              <SummaryRow label="Markets" value="Manage countries, currencies, and market-level checkout availability" href="/markets" />
            </SummaryList>
          </SectionCard>
        </div>
      </Disclosure>
    </SettingsFrame>
  );
}
