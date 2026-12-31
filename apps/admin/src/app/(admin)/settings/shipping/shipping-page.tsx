import { LoadError } from "../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../components/settings-patterns.tsx";
import { SectionCard, SettingsFrame } from "../../../../components/settings-screen.tsx";
import type { SessionData } from "../../../../lib/session.ts";
import { FulfillmentServicesCard } from "./fulfillment-services-card.tsx";
import { loadFulfillmentServices } from "./fulfillment-services-data.ts";
import { ManagedShippingCard } from "./managed-shipping-card.tsx";
import { SavedPackagesCard } from "./saved-packages-card.tsx";
import { ShippingProfilesCard } from "./shipping-profiles-card.tsx";
import { loadSavedPackages, loadShippingProfiles } from "./shipping-profiles-data.ts";
import { loadManagedShipping, loadShipping, locationsSummary } from "./shipping-data.ts";

/** Shipping profiles and pickup options open their own detail pages. */
export async function ShippingAndDelivery({ session }: { session: SessionData }) {
  const [{ shipping, locations }, services, managed, profiles, packages] = await Promise.all([
    loadShipping(session), loadFulfillmentServices(session), loadManagedShipping(session), loadShippingProfiles(session), loadSavedPackages(session),
  ]);
  // Settings are a person's screens (settingsSession refuses agents); the engine has the last word on each write.
  const canWrite = session.principal.role === "owner" || session.principal.role === "staff";
  if (!shipping.ok) return <SettingsFrame title="Shipping and delivery"><LoadError what="The shipping settings" /></SettingsFrame>;
  const zones = shipping.data.zones.filter((z) => !z.profileId);
  const pickupOn = shipping.data.pickup.some((rate) => rate.active);
  return (
    <SettingsFrame title="Shipping and delivery">
      <SectionCard id="shipping" title="Shipping" description="Manage where you ship and rates for products">
        <div className="space-y-1.5">
          <p className="text-xs font-medium text-muted">Store default</p>
          <SummaryList>
            <SummaryRow label="General profile" value={`All products · ${locationsSummary(locations)} · ${zones.length} ${zones.length === 1 ? "zone" : "zones"}`} href="/settings/shipping/profiles/general" />
          </SummaryList>
        </div>
      </SectionCard>
      <ShippingProfilesCard profiles={profiles.ok ? profiles.data : null} canWrite={canWrite} />
      <SavedPackagesCard packages={packages.ok ? packages.data : null} canWrite={canWrite} />
      <SectionCard title="Additional delivery methods">
        <SummaryList>
          <SummaryRow label="Pickup in store" value="Let customers collect their orders from you" aside={pickupOn ? "On" : "Off"} href="/settings/shipping/pickup" />
          <SummaryRow label="Local delivery" value="Deliver yourself within a list of postcodes or a radius, with a price and a minimum order" href="/settings/local-delivery" />
          <SummaryRow label="Packing slips" value="Edit the template printed for each order, or print slips for several orders" href="/settings/packing-slips" />
        </SummaryList>
      </SectionCard>
      <ManagedShippingCard view={managed} isOwner={session.principal.role === "owner"} />
      {/* Manage provider credentials separately so this page never reads or writes secrets. */}
      <SectionCard title="Carrier tracking and 3PL providers" description="Connect your own ShipEngine, EasyPost, ShipBob or ShipStation account. These credentials are separate from Archway Shipping.">
        <SummaryList>
          <SummaryRow label="Shipping providers" value="Tracking provider, 3PL credentials and their webhook URLs" href="/settings/archway/shipping-providers" />
        </SummaryList>
      </SectionCard>
      <FulfillmentServicesCard services={services.ok ? services.data : null} canWrite={canWrite} />
      <SectionCard title="Routing and markets" description="Control which locations fulfill online orders and which countries are available at checkout.">
        <SummaryList>
          <SummaryRow label="Fulfillment locations" value={`${locationsSummary(locations)} fulfill online orders`} href="/settings/locations" />
          <SummaryRow label="Markets" value="Manage countries, currencies, and market-level checkout availability" href="/markets" />
        </SummaryList>
      </SectionCard>
    </SettingsFrame>
  );
}
