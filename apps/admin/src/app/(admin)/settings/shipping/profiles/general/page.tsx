import type { Metadata } from "next";
import Link from "next/link";
import { LoadError, settingsSession } from "../../../../../../components/settings-gate.tsx";
import { SummaryList, SummaryRow } from "../../../../../../components/settings-patterns.tsx";
import { EmptyNote, SectionCard, SettingsFrame } from "../../../../../../components/settings-screen.tsx";
import { formatMoney } from "../../../../../../lib/format.ts";
import { addressLine } from "../../../locations/location-values.ts";
import { countryNames, loadShipping } from "../../shipping-data.ts";
import { CreateZoneButton, ZoneCard } from "../../zone-cards.tsx";

export const metadata: Metadata = { title: "General profile" };
export const dynamic = "force-dynamic";

export default async function GeneralProfilePage() {
  const gate = await settingsSession("General profile");
  if (gate.denied) return gate.denied;
  const { shipping, currency, locations } = await loadShipping(gate.session);
  const back = { label: "Shipping and delivery", href: "/settings?section=shipping" };
  if (!shipping.ok) return <SettingsFrame title="General profile" back={back}><LoadError what="The shipping profile" /></SettingsFrame>;
  const { zones, fallbackFlatMinor } = shipping.data;
  const names = countryNames(zones.flatMap((z) => z.countries));
  const fulfilling = (locations ?? []).filter((l) => l.active && l.fulfillsOnlineOrders);
  return (
    <SettingsFrame title="General profile" subtitle="All products" back={back}>
      <SectionCard title="Fulfill from" description="Locations that use their inventory to fulfill online orders" actions={<Link href="/settings/locations" className="text-xs font-medium text-fg underline underline-offset-4">Manage locations</Link>}>
        {locations === null ? <LoadError what="The locations" /> : fulfilling.length === 0 ? (
          <EmptyNote title="No location fulfills online orders">Turn on fulfillment for a location on its page.</EmptyNote>
        ) : (
          <SummaryList>
            {fulfilling.map((l) => <SummaryRow key={l.id} label={l.name} value={addressLine(l.address)} href={`/settings/locations/${l.id}`} />)}
          </SummaryList>
        )}
      </SectionCard>
      <SectionCard id="shipping-zones" title="Ship to" description="Zones are the countries you ship to, each with its own rates" actions={<CreateZoneButton existingZones={zones} />}>
        {zones.length === 0 ? (
          <EmptyNote title="No shipping zones">Create a zone to set rates for the countries you ship to.</EmptyNote>
        ) : (
          <div className="space-y-3">{zones.map((zone) => <ZoneCard key={zone.id} zone={zone} currency={currency} names={names} existingZones={zones} />)}</div>
        )}
        {zones.some((z) => z.active) ? null : (
          <p className="text-xs text-muted">While no shipping zone is active, every order is charged a flat rate of {formatMoney(fallbackFlatMinor, currency)}.</p>
        )}
      </SectionCard>
    </SettingsFrame>
  );
}
